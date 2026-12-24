import { GET } from './route';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';

const originalAppPassword = process.env.APP_PASSWORD;
const originalAppLogLevel = process.env.APP_LOG_LEVEL;
const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');

afterEach(() => {
    if (originalAppPassword === undefined) {
        delete process.env.APP_PASSWORD;
    } else {
        process.env.APP_PASSWORD = originalAppPassword;
    }
    if (originalAppLogLevel === undefined) {
        delete process.env.APP_LOG_LEVEL;
    } else {
        process.env.APP_LOG_LEVEL = originalAppLogLevel;
    }
});

function sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

describe('GET /api/logs', () => {
    it('rejects log streaming when APP_PASSWORD is not configured', async () => {
        delete process.env.APP_PASSWORD;
        const request = new NextRequest('http://localhost/api/logs');

        const response = await GET(request);

        assert.equal(response.status, 403);
    });

    it('marks the log stream as private and non-storable', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const request = new NextRequest('http://localhost/api/logs', {
            headers: { authorization: `Bearer ${sha256(PAGE_PASSWORD_FIXTURE)}` }
        });
        const response = await GET(request);
        assert.equal(response.status, 200);
        // 与同文件 401/403 的口径一致：整段应用日志不该被共享代理或 CDN 缓存复用。
        const cache = response.headers.get('cache-control') ?? '';
        assert.match(cache, /no-store/, `日志流应当禁止缓存，实际：${cache}`);
        assert.match(cache, /private/, `日志流应当只面向当前用户，实际：${cache}`);
    });

    it('rejects access-code hashes sent in the query string', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const request = new NextRequest(`http://localhost/api/logs?passwordHash=${sha256(PAGE_PASSWORD_FIXTURE)}`);

        const response = await GET(request);

        assert.equal(response.status, 401);
    });

    it('accepts access-code hashes sent as a bearer token', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.APP_LOG_LEVEL = 'warn';
        const request = new NextRequest('http://localhost/api/logs', {
            headers: {
                Authorization: `Bearer ${sha256(PAGE_PASSWORD_FIXTURE)}`
            }
        });

        const response = await GET(request);
        assert.ok(response.body);
        const reader = response.body.getReader();
        const chunk = await reader.read();
        await reader.cancel();

        assert.equal(response.status, 200);
        assert.ok(chunk.value);
        assert.match(new TextDecoder().decode(chunk.value), /^: connected/);
    });
});
