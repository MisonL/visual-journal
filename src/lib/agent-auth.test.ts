import { assertAgentAuthorized } from './agent-auth';
import { AgentApiError } from './api-error-response';
import { resetAuthAttemptLimitForTests } from './auth-attempt-limit';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';

const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');

function accessCodeRequest(passwordHash: string, clientAddress = '203.0.113.9'): NextRequest {
    return new NextRequest('http://localhost/api/agent/images/generate', {
        method: 'POST',
        headers: {
            'X-App-Password-Hash': passwordHash,
            'X-Forwarded-For': clientAddress
        }
    });
}

function headersRequest(headers: Headers): NextRequest {
    return new NextRequest('http://localhost/api/agent/images/generate', { method: 'POST', headers });
}

function wrongHash(): string {
    return crypto.createHash('sha256').update('wrong guessing').digest('hex');
}

describe('assertAgentAuthorized', () => {
    beforeEach(() => {
        resetAuthAttemptLimitForTests();
    });

    it('accepts the configured bearer token', () => {
        assert.doesNotThrow(() =>
            assertAgentAuthorized(headersRequest(new Headers({ Authorization: 'Bearer secret-token' })), {
                AGENT_API_TOKEN: 'secret-token'
            })
        );
    });

    it('rejects bearer tokens with the wrong value', () => {
        assert.throws(
            () =>
                assertAgentAuthorized(headersRequest(new Headers({ Authorization: 'Bearer wrong-token' })), {
                    AGENT_API_TOKEN: 'secret-token'
                }),
            (error) => error instanceof AgentApiError && error.code === 'unauthorized'
        );
    });

    it('rejects missing bearer tokens without falling back to access-code auth', () => {
        assert.throws(
            () =>
                assertAgentAuthorized(headersRequest(new Headers()), {
                    AGENT_API_TOKEN: 'secret-token',
                    APP_PASSWORD: 'access-code'
                }),
            (error) => error instanceof AgentApiError && error.code === 'unauthorized'
        );
    });

    it('trims APP_PASSWORD before verifying access-code hashes', () => {
        const passwordHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        assert.doesNotThrow(() =>
            assertAgentAuthorized(accessCodeRequest(passwordHash), {
                APP_PASSWORD: ` ${PAGE_PASSWORD_FIXTURE} `
            })
        );
    });
});

describe('assertAgentAuthorized bearer limiting and cross-site guard', () => {
    beforeEach(() => {
        resetAuthAttemptLimitForTests();
    });

    it('rate-limits wrong bearer tokens from the same client', () => {
        const request = () =>
            headersRequest(
                new Headers({
                    Authorization: 'Bearer wrong-bearer-token',
                    'X-Forwarded-For': '203.0.113.30'
                })
            );
        for (let attempt = 1; attempt <= 10; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(request(), { AGENT_API_TOKEN: 'secret-token-0123456789' }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
        assert.throws(
            () => assertAgentAuthorized(request(), { AGENT_API_TOKEN: 'secret-token-0123456789' }),
            (error) =>
                error instanceof AgentApiError &&
                error.code === 'rate_limited' &&
                error.status === 429 &&
                typeof error.retryAfterSeconds === 'number'
        );
    });

    it('fills the agent global bucket without locking the page login scope', async () => {
        const { enforceAuthAttemptLimitForHeaders } = await import('./auth-attempt-limit');
        const env = { APP_PASSWORD: PAGE_PASSWORD_FIXTURE };
        // max=10 → 全局 10×10=100：用 100 个伪造来源各失败一次打满 agent 全局桶。
        for (let index = 0; index < 100; index += 1) {
            assert.throws(
                () => assertAgentAuthorized(accessCodeRequest(wrongHash(), `198.51.100.${index}`), env),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
        // agent scope 的全局桶已满……
        assert.notEqual(
            enforceAuthAttemptLimitForHeaders(new Headers({ 'x-forwarded-for': '198.51.100.250' }), env, 'agent'),
            null
        );
        // ……但页面登录 scope 不受影响。
        assert.equal(
            enforceAuthAttemptLimitForHeaders(new Headers({ 'x-forwarded-for': '198.51.100.251' }), env),
            null
        );
    });

    it('rejects cross-site browser requests before checking credentials', () => {
        const crossSite = new NextRequest('http://localhost/api/agent/images/generate', {
            method: 'POST',
            headers: {
                Origin: 'https://evil.example',
                Authorization: 'Bearer secret-token-0123456789'
            }
        });
        assert.throws(
            () => assertAgentAuthorized(crossSite, { AGENT_API_TOKEN: 'secret-token-0123456789' }),
            (error) => error instanceof AgentApiError && error.status === 403
        );
    });

    it('still accepts same-origin and header-less clients', () => {
        assert.doesNotThrow(() =>
            assertAgentAuthorized(headersRequest(new Headers({ Authorization: 'Bearer secret-token-0123456789' })), {
                AGENT_API_TOKEN: 'secret-token-0123456789'
            })
        );
    });
});

describe('assertAgentAuthorized access-code attempt limiting', () => {
    beforeEach(() => {
        resetAuthAttemptLimitForTests();
    });

    it('rejects the eleventh wrong access code from the same client with 429', () => {
        const headers = () => accessCodeRequest(wrongHash(), '203.0.113.10');
        for (let attempt = 1; attempt <= 10; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(headers(), { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized',
                `第 ${attempt} 次应仍按未授权拒绝`
            );
        }
        assert.throws(
            () => assertAgentAuthorized(headers(), { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
            (error) =>
                error instanceof AgentApiError &&
                error.code === 'rate_limited' &&
                error.status === 429 &&
                typeof error.retryAfterSeconds === 'number' &&
                error.retryAfterSeconds > 0
        );
    });

    it('clears the failure counter after a successful access-code check', () => {
        const wrong = () => accessCodeRequest(wrongHash(), '203.0.113.11');
        for (let attempt = 1; attempt <= 9; attempt += 1) {
            assert.throws(() => assertAgentAuthorized(wrong(), { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }));
        }
        const correctHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        assert.doesNotThrow(() =>
            assertAgentAuthorized(accessCodeRequest(correctHash, '203.0.113.11'), {
                APP_PASSWORD: PAGE_PASSWORD_FIXTURE
            })
        );
        // 清零后重新攒 9 次失败也不会被锁——如果没清零，第 9+1 次就会 429。
        for (let attempt = 1; attempt <= 9; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(wrong(), { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
    });

    it('keeps agent failures out of the page login bucket', async () => {
        // Agent 脚本用过期口令重试不该把同 IP 的人类用户锁在登录页之外。
        const agentHeaders = () => accessCodeRequest(wrongHash(), '203.0.113.20');
        for (let attempt = 1; attempt <= 10; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(agentHeaders(), { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
        const correctHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        // 页面登录桶未被 Agent 的 10 次失败污染：同 IP 的页面校验应直接通过。
        const { enforceAuthAttemptLimitForHeaders } = await import('./auth-attempt-limit');
        assert.equal(
            enforceAuthAttemptLimitForHeaders(new Headers({ 'x-forwarded-for': '203.0.113.20' }), {
                APP_PASSWORD: PAGE_PASSWORD_FIXTURE
            }),
            null
        );
        assert.ok(correctHash.length === 64);
    });

    it('does not spend a failure slot when the hash is missing', () => {
        const headers = () => headersRequest(new Headers({ 'X-Forwarded-For': '203.0.113.12' }));
        for (let attempt = 1; attempt <= 12; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(headers(), { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
        // 缺哈希不计次，仍能进入正常校验（这里用正确哈希验证没有被锁）。
        const correctHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        assert.doesNotThrow(() =>
            assertAgentAuthorized(accessCodeRequest(correctHash, '203.0.113.12'), {
                APP_PASSWORD: PAGE_PASSWORD_FIXTURE
            })
        );
    });
});
