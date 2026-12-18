import { GET } from './image/[filename]/route';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { createAccessToken } from '@/lib/server-runtime';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const originalAppPassword = process.env.APP_PASSWORD;
let originalCwd = '';
let tempDir = '';

beforeEach(async () => {
    originalCwd = process.cwd();
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'image-route-'));
    process.chdir(tempDir);
    delete process.env.APP_PASSWORD;
    delete process.env.WORKBENCH_ROOT;
    delete process.env.IMAGE_OUTPUT_DIR;
});

afterEach(async () => {
    process.chdir(originalCwd);
    await rm(tempDir, { recursive: true, force: true });
});
const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');
const OTHER_PAGE_PASSWORD_FIXTURE = ['other', 'access', 'code'].join('-');

afterEach(() => {
    if (originalAppPassword === undefined) {
        delete process.env.APP_PASSWORD;
    } else {
        process.env.APP_PASSWORD = originalAppPassword;
    }
});

describe('GET /api/image/[filename]', () => {
    it('returns a missing page access code error when the access cookie is absent', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const request = new NextRequest('http://localhost/api/image/sample.png');

        const response = await GET(request, { params: Promise.resolve({ filename: 'sample.png' }) });
        const result = (await response.json()) as { code?: string };

        assert.equal(response.status, 401);
        assert.equal(result.code, PAGE_PASSWORD_AUTH_ERROR_CODES.missing);
    });

    it('returns an invalid page access code error when the access cookie is wrong', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const request = new NextRequest('http://localhost/api/image/sample.png', {
            headers: {
                Cookie: `gptImageAccess=${createAccessToken(OTHER_PAGE_PASSWORD_FIXTURE)}`
            }
        });

        const response = await GET(request, { params: Promise.resolve({ filename: 'sample.png' }) });
        const result = (await response.json()) as { code?: string };

        assert.equal(response.status, 401);
        assert.equal(result.code, PAGE_PASSWORD_AUTH_ERROR_CODES.invalid);
    });
    it('serves an imported image that was not produced by this service', async () => {
        await mkdir(path.join(tempDir, 'generated-images'), { recursive: true });
        await writeFile(path.join(tempDir, 'generated-images', 'my-imported_photo.png'), Buffer.from('png-bytes'));
        const request = new NextRequest('http://localhost/api/image/my-imported_photo.png');

        const response = await GET(request, { params: Promise.resolve({ filename: 'my-imported_photo.png' }) });

        assert.equal(response.status, 200);
        assert.equal(await response.text(), 'png-bytes');
        // 流式回传要带上长度和缓存头，否则浏览器每次都得重新下载整张图。
        assert.equal(response.headers.get('content-length'), '9');
        assert.match(response.headers.get('etag') ?? '', /^"[0-9a-f]+-[0-9a-f]+"$/);
        assert.match(response.headers.get('cache-control') ?? '', /private, max-age=86400, must-revalidate/);
    });

    it('answers 304 when the client already holds the bytes', async () => {
        await mkdir(path.join(tempDir, 'generated-images'), { recursive: true });
        await writeFile(path.join(tempDir, 'generated-images', 'cached_photo.png'), Buffer.from('png-bytes'));

        const first = await GET(new NextRequest('http://localhost/api/image/cached_photo.png'), {
            params: Promise.resolve({ filename: 'cached_photo.png' })
        });
        const etag = first.headers.get('etag');
        assert.ok(etag);

        const second = await GET(
            new NextRequest('http://localhost/api/image/cached_photo.png', {
                headers: { 'if-none-match': etag }
            }),
            { params: Promise.resolve({ filename: 'cached_photo.png' }) }
        );

        assert.equal(second.status, 304);
        assert.equal(second.headers.get('etag'), etag);
        // 304 必须带同一条缓存策略，否则中间层按默认策略缓存条件请求的元数据。
        assert.match(second.headers.get('cache-control') ?? '', /private, max-age=86400, must-revalidate/);
    });

    it('still rejects names that could escape the image directory', async () => {
        const escaping = ['../secret.png', 'sub/dir.png', 'sub\\dir.png', '.hidden.png', 'tricky.png.exe', ''];

        for (const filename of escaping) {
            const request = new NextRequest('http://localhost/api/image/x.png');
            const response = await GET(request, { params: Promise.resolve({ filename }) });
            assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(filename)}`);
        }
    });
});
