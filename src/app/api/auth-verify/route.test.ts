import { POST } from './route';
import { resetAuthAttemptLimitForTests } from '@/lib/auth-attempt-limit';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const originalAppPassword = process.env.APP_PASSWORD;
const originalMax = process.env.VJ_AUTH_ATTEMPT_MAX;
const originalWindow = process.env.VJ_AUTH_ATTEMPT_WINDOW_MS;
const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');

afterEach(() => {
    if (originalAppPassword === undefined) {
        delete process.env.APP_PASSWORD;
    } else {
        process.env.APP_PASSWORD = originalAppPassword;
    }
    if (originalMax === undefined) delete process.env.VJ_AUTH_ATTEMPT_MAX;
    else process.env.VJ_AUTH_ATTEMPT_MAX = originalMax;
    if (originalWindow === undefined) delete process.env.VJ_AUTH_ATTEMPT_WINDOW_MS;
    else process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = originalWindow;
    resetAuthAttemptLimitForTests();
});

function verifyRequest(body: unknown, clientIp = '198.51.100.10'): NextRequest {
    return new NextRequest('http://localhost/api/auth-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': clientIp },
        body: JSON.stringify(body)
    });
}

describe('POST /api/auth-verify request budget', () => {
    it('rejects a JSON body larger than the endpoint budget before parsing it', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const response = await POST(
            new NextRequest('http://localhost/api/auth-verify', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-forwarded-for': '198.51.100.20',
                    'content-length': '2097152'
                },
                body: JSON.stringify({ passwordHash: 'x'.repeat(2000) })
            })
        );
        assert.equal(response.status, 413);
    });
});

describe('POST /api/auth-verify', () => {
    it('treats blank APP_PASSWORD as disabled', async () => {
        process.env.APP_PASSWORD = '   ';
        const response = await POST(verifyRequest({}));
        const result = (await response.json()) as { authenticated?: boolean; passwordRequired?: boolean };

        assert.equal(response.status, 200);
        assert.deepEqual(result, { authenticated: true, passwordRequired: false });
    });

    it('rejects a null JSON body with 400 instead of throwing', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const response = await POST(
            new NextRequest('http://localhost/api/auth-verify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.30' },
                body: 'null'
            })
        );
        assert.equal(response.status, 400);
    });

    it('returns a page access code error code for invalid access-code hashes', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        const response = await POST(verifyRequest({ passwordHash: '0'.repeat(64) }));
        const result = (await response.json()) as { authenticated?: boolean; code?: string };

        assert.equal(response.status, 401);
        assert.equal(result.authenticated, false);
        assert.equal(result.code, PAGE_PASSWORD_AUTH_ERROR_CODES.invalid);
    });

    it('locks out an IP after too many failed attempts', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '3';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';

        for (let index = 0; index < 3; index += 1) {
            const response = await POST(verifyRequest({ passwordHash: '1'.repeat(64) }));
            assert.equal(response.status, 401);
        }

        const limited = await POST(verifyRequest({ passwordHash: '1'.repeat(64) }));
        assert.equal(limited.status, 429);
        const body = (await limited.json()) as { code?: string; retry_after_seconds?: number };
        assert.equal(body.code, 'auth_rate_limited');
        assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    });

    it('does not lock a different IP out', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '1';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';

        assert.equal((await POST(verifyRequest({ passwordHash: '2'.repeat(64) }, '203.0.113.1'))).status, 401);
        assert.equal((await POST(verifyRequest({ passwordHash: '2'.repeat(64) }, '203.0.113.1'))).status, 429);
        assert.equal((await POST(verifyRequest({ passwordHash: '2'.repeat(64) }, '203.0.113.2'))).status, 401);
    });

    it('clears the counter after a successful login', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '2';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';

        // 客户端传的是 sha256(访问码) 的十六进制，服务端按同样规则比对。
        const { createHash } = await import('node:crypto');
        const correct = createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');

        assert.equal((await POST(verifyRequest({ passwordHash: '3'.repeat(64) }))).status, 401);
        assert.equal((await POST(verifyRequest({ passwordHash: correct }))).status, 200);
        // 成功之后计数归零：额度 2 又能完整用两次，第三次才被封。
        assert.equal((await POST(verifyRequest({ passwordHash: '3'.repeat(64) }))).status, 401);
        assert.equal((await POST(verifyRequest({ passwordHash: '3'.repeat(64) }))).status, 401);
        assert.equal((await POST(verifyRequest({ passwordHash: '3'.repeat(64) }))).status, 429);
    });

    it('keeps the global fallback bucket across a successful login', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '2';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';
        const { createHash } = await import('node:crypto');
        const correct = createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');

        // 全局桶容量 = max × 10 = 20。先用 12 个伪造来源各失败一次（来源桶各 1，全局 12），
        // 然后一个知道正确口令的用户登录成功。成功只清他自己的来源桶：直连部署下攻击者
        // 每次换一个伪造 XFF 就是新来源桶，全局桶是唯一还站得住的防线；若成功把它一起清零，
        // 撞库预算就等于「窗口内每有一次成功登录重新充满」，正常用户的登录节奏会给攻击者续命。
        // 与 src/lib/share-access-limit.ts:143-147 同一口径。
        for (let index = 0; index < 12; index += 1) {
            assert.equal(
                (await POST(verifyRequest({ passwordHash: '5'.repeat(64) }, `203.0.113.${index}`))).status,
                401
            );
        }
        assert.equal((await POST(verifyRequest({ passwordHash: correct }, '203.0.113.250'))).status, 200);
        // 第二波还能再吃 8 次（补满 20），第 9 次起按全局桶拒绝。
        for (let index = 0; index < 8; index += 1) {
            assert.equal(
                (await POST(verifyRequest({ passwordHash: '5'.repeat(64) }, `198.51.100.${index}`))).status,
                401
            );
        }
        assert.equal(
            (await POST(verifyRequest({ passwordHash: '5'.repeat(64) }, '198.51.100.200'))).status,
            429,
            '成功登录把全局兜底桶一起清了，撞库预算被无限续上'
        );
    });

    it('does not lock the client when bodies lack a password hash', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '2';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';
        const { createHash } = await import('node:crypto');
        const correct = createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');

        // 空 body 连发不应消耗失败额度：否则任何人都能用一个空 JSON 锁死所有登录者。
        for (let index = 0; index < 30; index += 1) {
            assert.equal((await POST(verifyRequest({}))).status, 401);
        }
        assert.equal((await POST(verifyRequest({ passwordHash: correct }))).status, 200);
    });

    it('caps spoofed-source guessing through the global fallback bucket', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '2';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';

        // 全局桶容量 = max × 10 = 20：每个请求换一个伪造来源，来源桶各 1 次，
        // 前 20 次仍按未授权拒绝，第 21 次由全局桶兜底 429。
        for (let index = 1; index <= 20; index += 1) {
            const response = await POST(verifyRequest({ passwordHash: '7'.repeat(64) }, `198.51.100.${index}`));
            assert.equal(response.status, 401, `第 ${index} 次应仍按未授权拒绝`);
        }
        const capped = await POST(verifyRequest({ passwordHash: '7'.repeat(64) }, '198.51.100.250'));
        assert.equal(capped.status, 429);
        assert.equal((await capped.json()).code, 'auth_rate_limited');
    });

    it('does not reuse old failures after the limiter is disabled and re-enabled', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '2';
        process.env.VJ_AUTH_ATTEMPT_WINDOW_MS = '60000';

        assert.equal((await POST(verifyRequest({ passwordHash: '6'.repeat(64) }))).status, 401);
        assert.equal((await POST(verifyRequest({ passwordHash: '6'.repeat(64) }))).status, 401);
        assert.equal((await POST(verifyRequest({ passwordHash: '6'.repeat(64) }))).status, 429);

        // 关闭期间应丢弃旧窗口：重新打开后不能沿用关闭前的失败计数。
        process.env.VJ_AUTH_ATTEMPT_MAX = '0';
        assert.equal((await POST(verifyRequest({ passwordHash: '6'.repeat(64) }))).status, 401);
        process.env.VJ_AUTH_ATTEMPT_MAX = '2';
        assert.equal((await POST(verifyRequest({ passwordHash: '6'.repeat(64) }))).status, 401);
    });

    it('turns the limiter off when the limit is zero', async () => {
        process.env.APP_PASSWORD = PAGE_PASSWORD_FIXTURE;
        process.env.VJ_AUTH_ATTEMPT_MAX = '0';

        for (let index = 0; index < 12; index += 1) {
            const response = await POST(verifyRequest({ passwordHash: '4'.repeat(64) }));
            assert.equal(response.status, 401);
        }
    });
});
