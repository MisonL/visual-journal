import { enforceGenerationRateLimit, resetGenerationRateLimitForTests } from './generation-rate-limit';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

function request(clientIp: string): NextRequest {
    return new NextRequest('http://localhost/api/images', {
        method: 'POST',
        headers: { 'x-forwarded-for': clientIp }
    });
}

describe('enforceGenerationRateLimit', () => {
    beforeEach(() => resetGenerationRateLimitForTests());

    it('allows the configured quota per client and then answers 429', () => {
        const env = { VJ_RATE_LIMIT_MAX: '3', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        assert.equal(enforceGenerationRateLimit(request('198.51.100.1'), 'page', env), null);
        assert.equal(enforceGenerationRateLimit(request('198.51.100.1'), 'page', env), null);
        assert.equal(enforceGenerationRateLimit(request('198.51.100.1'), 'page', env), null);
        const limited = enforceGenerationRateLimit(request('198.51.100.1'), 'page', env);
        assert.ok(limited);
        assert.equal(limited.status, 429);
    });

    it('caps spoofed sources through the global fallback bucket', () => {
        const env = { VJ_RATE_LIMIT_MAX: '2', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        // 全局桶 = max × 10 = 20 次；每次换一个伪造来源，前 20 次放行，第 21 次兜底拒绝。
        for (let index = 1; index <= 20; index += 1) {
            assert.equal(
                enforceGenerationRateLimit(request(`203.0.113.${index}`), 'page', env),
                null,
                `第 ${index} 个来源应放行`
            );
        }
        const capped = enforceGenerationRateLimit(request('203.0.113.250'), 'page', env);
        assert.ok(capped);
        assert.equal(capped.status, 429);
    });

    it('keeps the agent error contract for the global bucket', async () => {
        const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        // 全局桶 = 10 次；用 10 个来源正好用完额度，第 11 个来源的 agent 请求应 429。
        for (let index = 1; index <= 10; index += 1) {
            assert.equal(
                enforceGenerationRateLimit(request(`192.0.2.${index}`), 'agent', env),
                null,
                `第 ${index} 个来源应放行`
            );
        }
        const last = enforceGenerationRateLimit(request('192.0.2.250'), 'agent', env);
        assert.ok(last);
        const body = await last.json();
        assert.equal(body.error.code, 'rate_limited');
        assert.equal(body.error.retryable, true);
    });

    it('does nothing when rate limiting is disabled', () => {
        const env = { VJ_RATE_LIMIT_DISABLED: '1' };
        for (let index = 0; index < 5; index += 1) {
            assert.equal(enforceGenerationRateLimit(request('203.0.113.9'), 'page', env), null);
        }
    });
});
