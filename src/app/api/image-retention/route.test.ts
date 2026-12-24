import { GET, POST } from './route';
import { resetWriteRateLimitWindowsForTests } from '@/lib/request-rate-limit';
import { createAccessToken } from '@/lib/server-runtime';
import { getWebuiImageRetentionStore, resetWebuiImageRetentionStoresForTests } from '@/lib/webui-image-retention-store';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');
const validFilename = '1781567999000-aaaaaaaaaaaaaaaa-0.png';
const missingFilename = '1781567999001-bbbbbbbbbbbbbbbb-1.webp';
const symlinkFilename = '1781567999002-cccccccccccccccc-2.png';
let originalEnv: NodeJS.ProcessEnv;
let originalCwd = '';
let tempDir = '';

beforeEach(async () => {
    originalEnv = { ...process.env };
    originalCwd = process.cwd();
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'image-retention-route-'));
    process.chdir(tempDir);
    delete process.env.APP_PASSWORD;
    // 这些用例用 process.chdir(tempDir) 决定图片目录；外部若导出了 WORKBENCH_ROOT
    // 或 IMAGE_OUTPUT_DIR（容器部署常见），基准目录就会被改到仓库根，用例互相污染。
    delete process.env.WORKBENCH_ROOT;
    delete process.env.IMAGE_OUTPUT_DIR;
    resetWebuiImageRetentionStoresForTests();
});

afterEach(async () => {
    resetWebuiImageRetentionStoresForTests();
    process.chdir(originalCwd);
    await rm(tempDir, { recursive: true, force: true });
    restoreProcessEnv(originalEnv);
});

describe('GET and POST /api/image-retention', { concurrency: false }, () => {
    it('preserves valid top-level files in one batch and reports invalid files', async () => {
        await writeOutputFile(validFilename);

        const response = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: [validFilename, '../outside.png', missingFilename]
            })
        );
        const body = (await response.json()) as {
            results: Array<{ filename: string; success: boolean; error?: string }>;
        };

        assert.equal(response.status, 207);
        assert.deepEqual(body.results, [
            { filename: validFilename, success: true },
            { filename: '../outside.png', success: false, error: '文件名格式无效。' },
            { filename: missingFilename, success: false, error: '文件不存在。' }
        ]);

        const store = await getWebuiImageRetentionStore();
        assert.deepEqual(await store.listPermanentFilenames(), [validFilename]);

        const listResponse = await GET(new NextRequest('http://localhost/api/image-retention'));
        assert.equal(listResponse.status, 200);
        assert.deepEqual(await listResponse.json(), { filenames: [validFilename] });
    });

    it('rejects preserve requests for symbolic links', async () => {
        const outputDir = await outputDirectory();
        const targetPath = path.join(tempDir, 'outside.png');
        await writeFile(targetPath, 'outside');
        await symlink(targetPath, path.join(outputDir, symlinkFilename));

        const response = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: [symlinkFilename]
            })
        );
        const body = (await response.json()) as {
            results: Array<{ filename: string; success: boolean; error?: string }>;
        };

        assert.equal(response.status, 207);
        assert.deepEqual(body.results, [{ filename: symlinkFilename, success: false, error: '文件必须是常规文件。' }]);
    });

    it('releases stale markers without requiring the source file to exist', async () => {
        const store = await getWebuiImageRetentionStore();
        await store.preserve([missingFilename]);

        const response = await POST(
            jsonRequest({
                action: 'release',
                filenames: [missingFilename]
            })
        );
        const body = (await response.json()) as {
            results: Array<{ filename: string; success: boolean; error?: string }>;
        };

        assert.equal(response.status, 200);
        assert.deepEqual(body.results, [{ filename: missingFilename, success: true }]);
        assert.deepEqual(await store.listPermanentFilenames(), []);
    });

    it('rejects malformed or oversized retention batches before writing state', async () => {
        const malformed = await POST(jsonRequest({ action: 'preserve', filenames: [1] }));
        assert.equal(malformed.status, 400);

        const invalidAction = await POST(jsonRequest({ action: 'delete', filenames: [validFilename] }));
        assert.equal(invalidAction.status, 400);

        const oversized = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: Array.from(
                    { length: 101 },
                    (_, index) => `1781567999${String(index).padStart(3, '0')}-aaaaaaaaaaaaaaaa-0.png`
                )
            })
        );
        assert.equal(oversized.status, 400);

        const store = await getWebuiImageRetentionStore();
        assert.deepEqual(await store.listPermanentFilenames(), []);
    });

    it('deduplicates repeated filenames before preserving them', async () => {
        await writeOutputFile(validFilename);

        const response = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: [validFilename, validFilename]
            })
        );

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            results: [{ filename: validFilename, success: true }]
        });
        assert.deepEqual(await (await getWebuiImageRetentionStore()).listPermanentFilenames(), [validFilename]);
    });

    it('serializes a release behind an in-flight preserve for the same filename', { timeout: 5_000 }, async () => {
        await writeOutputFile(validFilename);
        const store = await getWebuiImageRetentionStore();
        const originalPreserve = store.preserve.bind(store);
        let releasePreserve: (() => void) | undefined;
        const preserveGate = new Promise<void>((resolve) => {
            releasePreserve = resolve;
        });
        let markPreserveEntered: (() => void) | undefined;
        const preserveEntered = new Promise<void>((resolve) => {
            markPreserveEntered = resolve;
        });

        store.preserve = async (filenames, now) => {
            markPreserveEntered?.();
            await preserveGate;
            await originalPreserve(filenames, now);
        };

        try {
            const preserve = POST(jsonRequest({ action: 'preserve', filenames: [validFilename] }));
            await preserveEntered;
            const release = POST(jsonRequest({ action: 'release', filenames: [validFilename] }));
            releasePreserve?.();

            assert.equal((await preserve).status, 200);
            assert.equal((await release).status, 200);
            assert.deepEqual(await store.listPermanentFilenames(), []);
        } finally {
            releasePreserve?.();
            store.preserve = originalPreserve;
        }
    });

    it('requires a valid password hash for POST and an access cookie for GET', async () => {
        await writeOutputFile(validFilename);
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;

        const missingHash = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: [validFilename]
            })
        );
        assert.equal(missingHash.status, 401);

        const invalidHash = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: [validFilename],
                passwordHash: '0'.repeat(64)
            })
        );
        assert.equal(invalidHash.status, 401);

        const authorizedPost = await POST(
            jsonRequest({
                action: 'preserve',
                filenames: [validFilename],
                passwordHash: sha256(PAGE_PASSWORD_FIXTURE)
            })
        );
        assert.equal(authorizedPost.status, 200);

        const missingCookie = await GET(new NextRequest('http://localhost/api/image-retention'));
        assert.equal(missingCookie.status, 401);

        const accessCookie = createAccessToken(PAGE_PASSWORD_FIXTURE);
        const authorizedGet = await GET(
            new NextRequest('http://localhost/api/image-retention', {
                headers: { Cookie: `gptImageAccess=${accessCookie}` }
            })
        );
        assert.equal(authorizedGet.status, 200);
    });
    it('rejects a cross-site retention update even when no access code is configured', async () => {
        const response = await POST(
            new NextRequest('http://localhost/api/image-retention', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    host: 'localhost',
                    origin: 'http://evil.example.com'
                },
                body: JSON.stringify({ action: 'preserve', filenames: [validFilename] })
            })
        );

        assert.equal(response.status, 403);
    });
});

describe('POST /api/image-retention 的写速率闸', { concurrency: false }, () => {
    it('未配 APP_PASSWORD 时同一来源超过额度也要按 429 拒绝', async () => {
        // 没口令时这个写接口对任何能连到端口的人开放，此前的 enforceAuthAttemptLimit
        // 只在配了口令时挂上，而且只记失败次数——成功一次都不计数，等于没有上限。
        delete process.env.APP_PASSWORD;
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();

        const first = await POST(jsonRequest({ filenames: ['1781567999000-aaaaaaaaaaaaaaaa-0.png'], preserve: true }));
        assert.notEqual(first.status, 429, `第一次就被挡说明闸挂错了：${first.status}`);
        const second = await POST(jsonRequest({ filenames: ['1781567999000-aaaaaaaaaaaaaaaa-0.png'], preserve: true }));
        assert.equal(second.status, 429);
        assert.ok(Number.parseInt(second.headers.get('retry-after') ?? '0', 10) >= 1);
    });

    it('跨站请求先被 403 挡下，不消耗调用方的额度', async () => {
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
        const cross = await POST(
            new NextRequest('http://localhost/api/image-retention', {
                method: 'POST',
                // 与下面那条同源请求用同一个来源键，否则两边落在不同桶里，
                // 「跨站请求先扣额度」这件事根本测不出来（上一版就是这么漏掉的）。
                headers: {
                    'Content-Type': 'application/json',
                    host: 'localhost',
                    origin: 'http://evil.example.com'
                },
                body: JSON.stringify({ filenames: ['a.png'], preserve: true })
            })
        );
        assert.equal(cross.status, 403);
        const sameOrigin = await POST(jsonRequest({ filenames: ['a.png'], preserve: true }));
        assert.notEqual(sameOrigin.status, 429, '被同源守卫拒绝的跨站请求不该先扣掉受害者自己的额度');
    });
});

function jsonRequest(body: unknown): NextRequest {
    return new NextRequest('http://localhost/api/image-retention', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

async function outputDirectory(): Promise<string> {
    const directory = path.join(tempDir, 'generated-images');
    await mkdir(directory, { recursive: true });
    return directory;
}

async function writeOutputFile(filename: string): Promise<void> {
    await writeFile(path.join(await outputDirectory(), filename), 'image');
}

function restoreProcessEnv(snapshot: NodeJS.ProcessEnv): void {
    for (const key of Object.keys(process.env)) {
        if (!(key in snapshot)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(snapshot)) {
        process.env[key] = value;
    }
}

function sha256(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
}
