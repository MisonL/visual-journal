import { GET } from './[filename]/thumbnail/route';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import sharp from 'sharp';

const OUTPUT_DIR_ENV = 'IMAGE_OUTPUT_DIR';
const WORKBENCH_ROOT_ENV = 'WORKBENCH_ROOT';

describe('GET /api/image/[filename]/thumbnail', () => {
    let tempDir = '';
    let previousOutputDir: string | undefined;

    let previousRoot: string | undefined;

    before(async () => {
        tempDir = await mkdtemp(path.join(os.tmpdir(), 'image-thumbnail-'));
        previousOutputDir = process.env[OUTPUT_DIR_ENV];
        previousRoot = process.env[WORKBENCH_ROOT_ENV];
        // IMAGE_OUTPUT_DIR 只接受安全的相对路径，用 WORKBENCH_ROOT 把落点挪到临时目录。
        process.env[WORKBENCH_ROOT_ENV] = tempDir;
        process.env[OUTPUT_DIR_ENV] = 'output';
        await mkdir(path.join(tempDir, 'output'), { recursive: true });
    });

    after(async () => {
        if (previousOutputDir === undefined) {
            delete process.env[OUTPUT_DIR_ENV];
        } else {
            process.env[OUTPUT_DIR_ENV] = previousOutputDir;
        }
        if (previousRoot === undefined) {
            delete process.env[WORKBENCH_ROOT_ENV];
        } else {
            process.env[WORKBENCH_ROOT_ENV] = previousRoot;
        }
        await rm(tempDir, { recursive: true, force: true });
    });

    beforeEach(async () => {
        const outputDir = path.join(tempDir, 'output');
        for (const entry of await readdir(outputDir, { withFileTypes: true })) {
            if (entry.name.startsWith('.')) continue;
            await rm(path.join(outputDir, entry.name), { force: true });
        }
    });

    async function writeLargeImage(filename: string): Promise<void> {
        const buffer = await sharp({
            create: { width: 1536, height: 1024, channels: 3, background: { r: 10, g: 120, b: 200 } }
        })
            .png()
            .toBuffer();
        await writeFile(path.join(tempDir, 'output', filename), buffer);
    }

    function callRoute(filename: string, headers: Record<string, string> = {}) {
        const request = new NextRequest(`http://localhost/api/image/${filename}/thumbnail`, { headers });
        return GET(request, { params: Promise.resolve({ filename }) });
    }

    it('returns a 320px webp instead of the full-size original', async () => {
        const filename = '1700000000000-abcdef0123456789-0.png';
        await writeLargeImage(filename);

        const response = await callRoute(filename);

        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/webp');
        const body = Buffer.from(await response.arrayBuffer());
        const metadata = await sharp(body).metadata();
        assert.equal(metadata.format, 'webp');
        assert.equal(metadata.width, 320);
        assert.equal(metadata.height, 213);
    });

    it('reuses the cached thumbnail instead of regenerating it', async () => {
        const filename = '1700000000001-abcdef0123456789-0.png';
        await writeLargeImage(filename);
        await callRoute(filename);
        const cachedPath = path.join(tempDir, 'output', '.thumbnails', `${filename}.webp`);
        const first = await stat(cachedPath);

        await callRoute(filename);

        const second = await stat(cachedPath);
        assert.equal(second.mtimeMs, first.mtimeMs, '第二次请求不应该重新生成缩略图');
    });

    it('answers 304 when the client already has the thumbnail', async () => {
        const filename = '1700000000002-abcdef0123456789-0.png';
        await writeLargeImage(filename);
        const first = await callRoute(filename);
        const etag = first.headers.get('etag');
        assert.ok(etag);

        const second = await callRoute(filename, { 'if-none-match': etag });

        assert.equal(second.status, 304);
    });

    it('serves every image when many thumbnails are requested concurrently', async () => {
        // 并发闸（同时最多 2 个 sharp 编码）：8 张图并发请求，全部要拿到合法
        // webp——闸的释放逻辑如果写错（排队后不唤醒），这组请求会挂死超时。
        const names = ['t1.png', 't2.png', 't3.png', 't4.png', 't5.png', 't6.png', 't7.png', 't8.png'];
        for (const name of names) await writeLargeImage(name);

        const responses = await Promise.all(names.map((name) => callRoute(name)));
        for (const response of responses) {
            assert.equal(response.status, 200);
            const metadata = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
            assert.equal(metadata.format, 'webp');
        }
    });

    it('creates the generation gate at module scope so requests share it', async () => {
        // 回归守卫：705c1a4 把闸写在 GET 函数体里，每请求一份计数器，闸形同虚设。
        const source = await readFile(new URL('./[filename]/thumbnail/route.ts', import.meta.url), 'utf8');
        const gateIndex = source.indexOf('const thumbnailGenerationGate = createConcurrencyGate(2)');
        const getIndex = source.indexOf('export async function GET');
        assert.ok(gateIndex >= 0, '未找到模块级闸的创建');
        assert.ok(getIndex >= 0, '未找到 GET 处理函数');
        assert.ok(gateIndex < getIndex, '闸必须在 GET 之外创建，否则每请求一份计数器');
        assert.doesNotMatch(source, /let activeThumbnailGenerations/, '不应再有请求内的并发计数器');
    });

    it('answers 404 for a missing image and 400 for a bad filename', async () => {
        const missing = await callRoute('1700000000003-abcdef0123456789-0.png');
        assert.equal(missing.status, 404);

        const invalid = await callRoute('../../etc/passwd');
        assert.equal(invalid.status, 400);
    });
});
