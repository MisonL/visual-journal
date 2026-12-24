import { POST as getShareContent } from './[token]/content/route';
import { GET as getShare } from './[token]/route';
import { POST } from './route';
import { resetAgentStateStoreForTests } from '@/lib/agent-state-runtime';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { createAccessToken } from '@/lib/server-runtime';
import {
    accessFailureKey,
    accessFailureBucketCountForTests,
    primeAccessFailureForTests,
    resetShareAccessFailuresForTests
} from '@/lib/share-access-limit';
import { resetShareCreationLimitsForTests } from '@/lib/share-creation-limit';
import { createImageShare, resetAccessCodeDerivationLimitsForTests } from '@/lib/share-store';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

const originalAppPassword = process.env.APP_PASSWORD;
const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');
const VALID_PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mP8z8AABQMBgADeT7UAAAAASUVORK5CYII=',
    'base64'
);
let previousCwd = '';
let tempDir = '';

async function withTempCwd() {
    previousCwd = process.cwd();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'share-route-'));
    process.chdir(tempDir);
}

afterEach(async () => {
    await resetAgentStateStoreForTests();
    resetShareCreationLimitsForTests();
    resetShareAccessFailuresForTests();
    resetAccessCodeDerivationLimitsForTests();
    delete process.env.VJ_SHARE_CREATION_MAX;
    if (previousCwd) process.chdir(previousCwd);
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    previousCwd = '';
    tempDir = '';
    if (originalAppPassword === undefined) {
        delete process.env.APP_PASSWORD;
    } else {
        process.env.APP_PASSWORD = originalAppPassword;
    }
});

function createShareRequest(form: FormData, options: { accessToken?: string | null; url?: string } = {}) {
    const headers = new Headers();
    const accessToken =
        options.accessToken === undefined ? createAccessToken(PAGE_PASSWORD_FIXTURE) : options.accessToken;
    if (accessToken) headers.set('Cookie', `gptImageAccess=${accessToken}`);
    return new NextRequest(options.url ?? 'http://localhost/api/shares', { method: 'POST', headers, body: form });
}

function params(token: string) {
    return { params: Promise.resolve({ token }) };
}

describe('POST /api/shares', { concurrency: false }, () => {
    it('creates a share from an uploaded image without returning secrets', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('accessCode', '12345678');
        form.set('expiresInMinutes', '60');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 201);
        const body = await response.json();

        assert.match(body.token, /^[a-f0-9]{24}$/);
        assert.equal(body.accessCodeRequired, true);
        assert.equal(body.url, `/share/${body.token}`);
        assert.equal('accessCodeHash' in body, false);
        assert.equal('accessCodeSalt' in body, false);
    });

    it('rejects an oversized chunked share body without a content-length', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_SHARE_CREATION_MAX = '1';
        const chunk = new Uint8Array(4 * 1024 * 1024).fill(0x61);
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let index = 0; index < 12; index += 1) controller.enqueue(chunk);
                controller.close();
            }
        });
        const response = await POST(
            new NextRequest('http://localhost/api/shares', {
                method: 'POST',
                headers: {
                    cookie: `gptImageAccess=${createAccessToken(PAGE_PASSWORD_FIXTURE)}`,
                    'content-type': 'multipart/form-data; boundary=x'
                },
                body,
                duplex: 'half'
            } as never)
        );
        assert.equal(response.status, 413);
        assert.equal((await response.json()).code, 'request_too_large');

        // 413 不能烧掉创建名额：随后的合法创建仍应 201（否则同 IP 会被自己的垃圾请求 429）。
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));
        const created = await POST(createShareRequest(form));
        assert.equal(created.status, 201);
    });

    it('rejects an oversized share body before parsing the form', async () => {
        const request = new NextRequest('http://localhost/api/shares', {
            method: 'POST',
            headers: {
                'content-type': 'multipart/form-data; boundary=x',
                'content-length': String(200 * 1024 * 1024)
            }
        });
        const response = await POST(request);
        assert.equal(response.status, 413);
        assert.equal((await response.json()).code, 'request_too_large');
    });

    it('does not spend the creation quota on an oversized body', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_SHARE_CREATION_MAX = '1';
        const makeForm = () => {
            const form = new FormData();
            form.set('sourceFilename', 'result.png');
            form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));
            return form;
        };

        const oversized = await POST(
            new NextRequest('http://localhost/api/shares', {
                method: 'POST',
                headers: {
                    // 先过鉴权才会走到体积闸，所以带上有效 cookie。
                    cookie: `gptImageAccess=${createAccessToken(PAGE_PASSWORD_FIXTURE)}`,
                    'content-type': 'multipart/form-data; boundary=x',
                    'content-length': String(200 * 1024 * 1024)
                }
            })
        );
        assert.equal(oversized.status, 413);
        // 413 没有消耗配额：随后的第一次合法创建仍是 201，第二次才是 429。
        assert.equal((await POST(createShareRequest(makeForm()))).status, 201);
        assert.equal((await POST(createShareRequest(makeForm()))).status, 429);
    });

    it('refuses share creation past the per-client quota with 429', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_SHARE_CREATION_MAX = '1';
        const makeForm = () => {
            const form = new FormData();
            form.set('sourceFilename', 'result.png');
            form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));
            return form;
        };

        const first = await POST(createShareRequest(makeForm()));
        assert.equal(first.status, 201);
        const second = await POST(createShareRequest(makeForm()));
        assert.equal(second.status, 429);
        assert.equal((await second.json()).code, 'rate_limited');
    });

    it('returns a same-deployment share path instead of an internal Docker listener origin', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form, { url: 'http://0.0.0.0:4783/api/shares' }));
        assert.equal(response.status, 201);
        const body = await response.json();

        assert.equal(body.url, `/share/${body.token}`);
    });

    it('keeps a deployment path prefix in the returned share path', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(
            createShareRequest(form, { url: 'https://internal.example.test/playground/api/shares' })
        );
        assert.equal(response.status, 201);
        const body = await response.json();

        assert.equal(body.url, `/playground/share/${body.token}`);
    });

    it('rejects unauthenticated share creation when a page access code is configured', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form, { accessToken: null }));
        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.code, PAGE_PASSWORD_AUTH_ERROR_CODES.missing);
    });

    it('rejects share creation with an invalid page access token', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form, { accessToken: 'invalid-access-token' }));
        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.code, PAGE_PASSWORD_AUTH_ERROR_CODES.invalid);
    });

    it('allows share creation when no page access code is configured', async () => {
        await withTempCwd();
        delete process.env.APP_PASSWORD;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form, { accessToken: null }));
        assert.equal(response.status, 201);
    });

    it('allows share creation when APP_PASSWORD is blank', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = '   ';
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form, { accessToken: null }));
        assert.equal(response.status, 201);
    });

    it('treats blank access codes as public shares', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('accessCode', '   ');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 201);
        const body = await response.json();
        assert.equal(body.accessCodeRequired, false);
    });

    it('creates a public share with an expiry', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('expiresInMinutes', '60');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 201);
        const body = await response.json();

        assert.equal(body.accessCodeRequired, false);
        assert.equal(typeof body.expiresAt, 'string');
        assert.ok(Number.isFinite(new Date(body.expiresAt).getTime()));
    });

    it('rejects short access codes', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('accessCode', '1234567');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'invalid_access_code');
    });

    it('rejects missing image uploads', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'image_required');
    });

    it('rejects bytes that are not a real image even when the upload declares image/png', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new File([Buffer.from('not-a-real-png')], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'invalid_image_content');
    });

    it('rejects invalid expiry values', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('expiresInMinutes', '-1');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'invalid_expiry');
    });

    it('rejects unsafe source filenames before storing share metadata', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', '../secret.png');
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'invalid_source_filename');
    });

    it('rejects non-string source filenames before storing share metadata', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', new File([Buffer.from('not-a-name')], 'name.txt', { type: 'text/plain' }));
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'invalid_source_filename');
    });

    it('rejects overlong source filenames before storing share metadata', async () => {
        await withTempCwd();
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const form = new FormData();
        form.set('sourceFilename', `${'a'.repeat(201)}.png`);
        form.set('image', new File([VALID_PNG_BYTES], 'result.png', { type: 'image/png' }));

        const response = await POST(createShareRequest(form));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, 'invalid_source_filename');
    });
});

describe('share metadata and content routes', { concurrency: false }, () => {
    it('returns public metadata without hashes', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('image-bytes'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: '12345678',
            expiresInMinutes: 60
        });

        const response = await getShare(
            new Request(`http://localhost/api/shares/${record.token}`),
            params(record.token)
        );
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.token, record.token);
        assert.equal(body.accessCodeRequired, true);
        assert.equal(body.expired, false);
        assert.equal(body.sourceFilename, 'shared-image');
        assert.equal('accessCodeHash' in body, false);
        assert.equal('accessCodeSalt' in body, false);
    });

    it('marks expired metadata without serving content', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('expired-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: undefined,
            expiresInMinutes: 1,
            now: new Date(Date.now() - 120_000)
        });

        const response = await getShare(
            new Request(`http://localhost/api/shares/${record.token}`),
            params(record.token)
        );
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.expired, true);
    });

    it('serves protected content only with the correct access code', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('protected-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: '12345678',
            expiresInMinutes: null
        });

        const missing = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                body: JSON.stringify({})
            }),
            params(record.token)
        );
        assert.equal(missing.status, 401);

        const wrong = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ accessCode: 'bad' })
            }),
            params(record.token)
        );
        assert.equal(wrong.status, 401);

        const ok = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ accessCode: '12345678' })
            }),
            params(record.token)
        );
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get('content-type'), 'image/png');
        assert.match(ok.headers.get('cache-control') || '', /no-store/);
        assert.equal(ok.headers.get('surrogate-control'), 'no-store');
        assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(ok.headers.get('content-disposition'), 'inline; filename="shared-image.png"');
        assert.equal(await ok.text(), 'protected-image');
    });

    it('answers 410 when the share record survives but its content file is gone', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('vanishing-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: undefined,
            expiresInMinutes: null
        });

        // 清理流程删掉内容文件、但记录还在时，不应该变成 500。
        await fs.rm(path.join(tempDir, 'generated-images', '.shares', record.contentFilename), { force: true });

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({})
            }),
            params(record.token)
        );

        assert.equal(response.status, 410);
        const body = (await response.json()) as { code?: string };
        assert.equal(body.code, 'share_content_missing');
    });

    it('answers 429 for a blocked client without touching the share record', async () => {
        await withTempCwd();
        const token = 'e'.repeat(24);
        const request = new Request(`http://localhost/api/shares/${token}/content`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-forwarded-for': '203.0.113.77'
            },
            body: JSON.stringify({ accessCode: '111111' })
        });
        primeAccessFailureForTests(accessFailureKey(request, token), {
            count: 10,
            firstFailedAt: Date.now() - 1000,
            blockedUntil: Date.now() + 60_000
        });

        const response = await getShareContent(request, params(token));

        // 记录根本不存在：限流判定排在读库前面时，这里应该是 429 而不是 404。
        assert.equal(response.status, 429);
        assert.equal(((await response.json()) as { code?: string }).code, 'share_rate_limited');
    });

    it('keeps answering 429 for a blocked client even with an oversized body', async () => {
        await withTempCwd();
        const token = 'e'.repeat(24);
        const request = new Request(`http://localhost/api/shares/${token}/content`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.89' },
            body: JSON.stringify({ accessCode: '123456', padding: 'x'.repeat(70_000) })
        });
        primeAccessFailureForTests(accessFailureKey(request, token), {
            count: 10,
            firstFailedAt: Date.now() - 1000,
            blockedUntil: Date.now() + 60_000
        });

        const response = await getShareContent(request, params(token));

        assert.equal(response.status, 429);
        assert.equal(((await response.json()) as { code?: string }).code, 'share_rate_limited');
    });

    it('rejects an oversized body before reading the share record at all', async () => {
        await withTempCwd();
        // 造一条已过期的分享：413 一旦排到读库之后，这里就会被 410 抢走。
        const record = await createImageShare({
            imageBuffer: Buffer.from('oversized-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: -1
        });
        const request = new Request(`http://localhost/api/shares/${record.token}/content`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.66' },
            body: JSON.stringify({ accessCode: '123456', padding: 'x'.repeat(70_000) })
        });

        const baseline = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.66' },
                body: JSON.stringify({ accessCode: '123456' })
            }),
            params(record.token)
        );
        // 见证人先验一遍：这条记录确实会被判 410，否则下面的 413 说明不了任何顺序。
        assert.equal(baseline.status, 410);

        const response = await getShareContent(request, params(record.token));

        assert.equal(response.status, 413);
        assert.equal(((await response.json()) as { code?: string }).code, 'request_too_large');
        // 正文还没读完就拒了：不该按「试过一次访问码」计次，更不能被 410 抢走状态码。
        assert.equal(accessFailureBucketCountForTests(), 0, '超大 body 不该进失败计数');
    });

    it('keeps the accurate status for a blocked client that sends no access code', async () => {
        await withTempCwd();
        const token = 'f'.repeat(24);
        const request = new Request(`http://localhost/api/shares/${token}/content`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.88' },
            body: JSON.stringify({})
        });
        primeAccessFailureForTests(accessFailureKey(request, token), {
            count: 10,
            firstFailedAt: Date.now() - 1000,
            blockedUntil: Date.now() + 60_000
        });

        const response = await getShareContent(request, params(token));

        // 没带访问码的请求不走爆破路径：分享不存在就该是 404，而不是 429。
        assert.equal(response.status, 404);
        assert.equal(((await response.json()) as { code?: string }).code, 'share_not_found');
    });

    it('does not lock a protected share out for visitors when nobody submits a code', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('empty-post-share'),
            sourceFilename: 'empty.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.55' };

        for (let attempt = 0; attempt < 10; attempt += 1) {
            const probe = await getShareContent(
                new Request(`http://localhost/api/shares/${record.token}/content`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({})
                }),
                params(record.token)
            );
            assert.equal(probe.status, 401);
        }

        // 空 body 不是「试错访问码」：不能因为有人对着 token 空 POST 就把拿得码的访客锁在门外。
        const withCode = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ accessCode: '123456' })
            }),
            params(record.token)
        );
        assert.equal(withCode.status, 200);
    });

    it('does not count whitespace-only or empty access codes as attempts', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('blank-code-share'),
            sourceFilename: 'blank.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.56' };

        // 纯空白（含全角空格/不换行空格）和空串都不算「试过访问码」，不能把人锁在门外。
        for (const blankCode of ['   \t ', '\u00a0\u3000', '']) {
            for (let attempt = 0; attempt < 10; attempt += 1) {
                const probe = await getShareContent(
                    new Request(`http://localhost/api/shares/${record.token}/content`, {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({ accessCode: blankCode })
                    }),
                    params(record.token)
                );
                assert.equal(probe.status, 401);
            }
        }

        const withCode = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ accessCode: '123456' })
            }),
            params(record.token)
        );
        assert.equal(withCode.status, 200);
    });

    it('does not count non-string access codes as attempts', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('non-string-code-share'),
            sourceFilename: 'non-string.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.57' };

        for (let attempt = 0; attempt < 10; attempt += 1) {
            const probe = await getShareContent(
                new Request(`http://localhost/api/shares/${record.token}/content`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ accessCode: 123456 })
                }),
                params(record.token)
            );
            assert.equal(probe.status, 401);
        }

        const withCode = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ accessCode: '123456' })
            }),
            params(record.token)
        );
        assert.equal(withCode.status, 200);
    });

    it('still answers 429 for a blocked client that hides behind a blank access code', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('blocked-blank-share'),
            sourceFilename: 'blocked-blank.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.58' };
        // 先让真实错码把来源打进封禁，再改用空白码继续打。
        for (let attempt = 0; attempt < 10; attempt += 1) {
            const probe = await getShareContent(
                new Request(`http://localhost/api/shares/${record.token}/content`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ accessCode: 'wrong-code' })
                }),
                params(record.token)
            );
            assert.equal(probe.status, 401);
        }

        const blank = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ accessCode: '  ' })
            }),
            params(record.token)
        );
        assert.equal(blank.status, 429);
        assert.equal(((await blank.json()) as { code?: string }).code, 'share_rate_limited');
    });

    it('accepts a mixed-case JSON content type for access codes', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('mixed-case-json-share'),
            sourceFilename: 'mixed-case.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'Application/JSON', 'x-forwarded-for': '203.0.113.59' },
                body: JSON.stringify({ accessCode: '123456' })
            }),
            params(record.token)
        );
        assert.equal(response.status, 200);
    });

    it('answers 429 when share creation cannot get a derivation slot', async () => {
        await withTempCwd();
        const { setAccessCodeDerivationLimitsForTests } = await import('@/lib/share-store');
        setAccessCodeDerivationLimitsForTests({ concurrency: 0, queue: 0 });

        const response = await POST(
            new NextRequest('http://localhost/api/shares', {
                method: 'POST',
                headers: { origin: 'http://localhost' },
                body: (() => {
                    const form = new FormData();
                    form.set('image', new File([VALID_PNG_BYTES], 'busy.png', { type: 'image/png' }));
                    form.set('accessCode', '12345678');
                    form.set('expiresInMinutes', '60');
                    return form;
                })()
            })
        );

        assert.equal(response.status, 429);
        assert.equal(((await response.json()) as { code?: string }).code, 'share_busy');
    });

    it('answers 429 without counting a failure when access-code derivation is backed up', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('busy-image'),
            sourceFilename: 'busy.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        const { setAccessCodeDerivationLimitsForTests } = await import('@/lib/share-store');
        setAccessCodeDerivationLimitsForTests({ concurrency: 0, queue: 0 });

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ accessCode: 'wrong-code' })
            }),
            params(record.token)
        );

        assert.equal(response.status, 429);
        assert.equal(((await response.json()) as { code?: string }).code, 'share_busy');
        // 「服务忙」不是「码错了」：不能记失败次数，否则合法访客会被别人的洪水锁在门外。
        assert.equal(accessFailureBucketCountForTests(), 0);

        resetAccessCodeDerivationLimitsForTests();
        const retry = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ accessCode: '123456' })
            }),
            params(record.token)
        );
        assert.equal(retry.status, 200);
    });

    it('refuses to stream a non-file that squats the share content name', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('squat-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: undefined,
            expiresInMinutes: null
        });
        const contentPath = path.join(tempDir, 'generated-images', '.shares', record.contentFilename);
        await fs.rm(contentPath, { force: true });
        await fs.mkdir(contentPath, { recursive: true });

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({})
            }),
            params(record.token)
        );

        assert.equal(response.status, 410);
        assert.equal(((await response.json()) as { code?: string }).code, 'share_content_missing');
    });

    it('uses the detected image MIME type for public content filenames', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('public-image'),
            sourceFilename: 'invoice.html',
            mimeType: 'image/png',
            accessCode: undefined,
            expiresInMinutes: null
        });

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({})
            }),
            params(record.token)
        );

        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/png');
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('content-disposition'), 'inline; filename="invoice.png"');
    });

    it('rate limits repeated wrong access codes', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('protected-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: '12345678',
            expiresInMinutes: null
        });

        for (let attempt = 0; attempt < 10; attempt += 1) {
            await getShareContent(
                new Request(`http://localhost/api/shares/${record.token}/content`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ accessCode: 'bad-code' })
                }),
                params(record.token)
            );
        }

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ accessCode: 'bad-code' })
            }),
            params(record.token)
        );
        assert.equal(response.status, 429);
    });

    it('still caps guessed codes per token when a direct client spoofs its IP per request', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('protected-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: '12345678',
            expiresInMinutes: null
        });

        // 直连部署（VJ_TRUSTED_PROXY_HOPS 默认 1 但没有真实反代）：每次请求带
        // 不同的伪造 X-Forwarded-For，来源桶（10 次）永远打不满。token 全局桶
        // 必须在第 100 次失败后兜底，否则在线猜码没有上限。
        const spoofAttempt = (attempt: number) =>
            getShareContent(
                new Request(`http://localhost/api/shares/${record.token}/content`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'x-forwarded-for': `203.0.113.${Math.floor(attempt / 256)}.${attempt % 256}`
                    },
                    body: JSON.stringify({ accessCode: 'bad-code' })
                }),
                params(record.token)
            );

        const midway = await spoofAttempt(50);
        assert.equal(midway.status, 401);

        let sawLimit = false;
        for (let attempt = 1; attempt <= 101; attempt += 1) {
            const response = await spoofAttempt(attempt);
            if (response.status === 429) {
                sawLimit = true;
                assert.ok(attempt >= 100, `token bucket should only trip at 100 failures, tripped at ${attempt}`);
                break;
            }
        }
        assert.ok(sawLimit, 'spoofed requests must still hit the per-token cap');
    });

    it('clears stale access failures when a token is retried after the window', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('protected-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: '12345678',
            expiresInMinutes: null
        });
        const originalNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;

        try {
            for (let attempt = 0; attempt < 10; attempt += 1) {
                await getShareContent(
                    new Request(`http://localhost/api/shares/${record.token}/content`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ accessCode: 'bad-code' })
                    }),
                    params(record.token)
                );
            }

            now += 15 * 60 * 1000 + 1;
            const response = await getShareContent(
                new Request(`http://localhost/api/shares/${record.token}/content`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ accessCode: '12345678' })
                }),
                params(record.token)
            );
            assert.equal(response.status, 200);
        } finally {
            Date.now = originalNow;
        }
    });

    it('does not serve expired content', async () => {
        await withTempCwd();
        const record = await createImageShare({
            imageBuffer: Buffer.from('expired-image'),
            sourceFilename: 'image.png',
            mimeType: 'image/png',
            accessCode: undefined,
            expiresInMinutes: 1,
            now: new Date(Date.now() - 120_000)
        });

        const response = await getShareContent(
            new Request(`http://localhost/api/shares/${record.token}/content`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({})
            }),
            params(record.token)
        );
        assert.equal(response.status, 410);
    });

    it('rejects cross-site share creation', async () => {
        await withTempCwd();
        const form = new FormData();
        form.set('sourceFilename', 'result.png');
        form.set('image', new Blob([VALID_PNG_BYTES], { type: 'image/png' }), 'result.png');

        const headers = new Headers({ Origin: 'https://evil.example', Host: 'localhost' });
        const request = new NextRequest('http://localhost/api/shares', { method: 'POST', headers, body: form });
        const response = await POST(request);

        assert.equal(response.status, 403);
        const body = (await response.json()) as { error?: string };
        assert.equal(body.error, '未授权：不允许跨站来源发起的分享。');
    });
});
