import { assertAgentAuthorized } from './agent-auth';
import { AgentApiError } from './api-error-response';
import { resetAuthAttemptLimitForTests } from './auth-attempt-limit';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';

const PAGE_PASSWORD_FIXTURE = ['customer', 'access', 'code'].join('-');

function accessCodeHeaders(passwordHash: string, clientAddress = '203.0.113.9'): Headers {
    return new Headers({
        'X-App-Password-Hash': passwordHash,
        'X-Forwarded-For': clientAddress
    });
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
            assertAgentAuthorized(new Headers({ Authorization: 'Bearer secret-token' }), {
                AGENT_API_TOKEN: 'secret-token'
            })
        );
    });

    it('rejects bearer tokens with the wrong value', () => {
        assert.throws(
            () =>
                assertAgentAuthorized(new Headers({ Authorization: 'Bearer wrong-token' }), {
                    AGENT_API_TOKEN: 'secret-token'
                }),
            (error) => error instanceof AgentApiError && error.code === 'unauthorized'
        );
    });

    it('rejects missing bearer tokens without falling back to access-code auth', () => {
        assert.throws(
            () =>
                assertAgentAuthorized(new Headers(), { AGENT_API_TOKEN: 'secret-token', APP_PASSWORD: 'access-code' }),
            (error) => error instanceof AgentApiError && error.code === 'unauthorized'
        );
    });

    it('trims APP_PASSWORD before verifying access-code hashes', () => {
        const passwordHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        assert.doesNotThrow(() =>
            assertAgentAuthorized(new Headers({ 'X-App-Password-Hash': passwordHash }), {
                APP_PASSWORD: ` ${PAGE_PASSWORD_FIXTURE} `
            })
        );
    });
});

describe('assertAgentAuthorized access-code attempt limiting', () => {
    beforeEach(() => {
        resetAuthAttemptLimitForTests();
    });

    it('rejects the eleventh wrong access code from the same client with 429', () => {
        const headers = () => accessCodeHeaders(wrongHash(), '203.0.113.10');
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
        const wrong = accessCodeHeaders(wrongHash(), '203.0.113.11');
        for (let attempt = 1; attempt <= 9; attempt += 1) {
            assert.throws(() => assertAgentAuthorized(wrong, { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }));
        }
        const correctHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        assert.doesNotThrow(() =>
            assertAgentAuthorized(accessCodeHeaders(correctHash, '203.0.113.11'), {
                APP_PASSWORD: PAGE_PASSWORD_FIXTURE
            })
        );
        // 清零后重新攒 9 次失败也不会被锁——如果没清零，第 9+1 次就会 429。
        for (let attempt = 1; attempt <= 9; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(wrong, { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
    });

    it('does not spend a failure slot when the hash is missing', () => {
        const headers = new Headers({ 'X-Forwarded-For': '203.0.113.12' });
        for (let attempt = 1; attempt <= 12; attempt += 1) {
            assert.throws(
                () => assertAgentAuthorized(headers, { APP_PASSWORD: PAGE_PASSWORD_FIXTURE }),
                (error) => error instanceof AgentApiError && error.code === 'unauthorized'
            );
        }
        // 缺哈希不计次，仍能进入正常校验（这里用正确哈希验证没有被锁）。
        const correctHash = crypto.createHash('sha256').update(PAGE_PASSWORD_FIXTURE).digest('hex');
        assert.doesNotThrow(() =>
            assertAgentAuthorized(accessCodeHeaders(correctHash, '203.0.113.12'), {
                APP_PASSWORD: PAGE_PASSWORD_FIXTURE
            })
        );
    });
});
