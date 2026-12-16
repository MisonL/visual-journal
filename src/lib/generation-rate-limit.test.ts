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

    it('logs one line per minute when the limiter keeps rejecting requests', async () => {
        const { appLogger } = await import('./app-logger');
        const originalWarn = appLogger.warn.bind(appLogger);
        let warnCalls = 0;
        appLogger.warn = (...args: Parameters<typeof appLogger.warn>) => {
            if (typeof args[0] === 'string' && args[0].includes('生成请求超过按客户端限流')) warnCalls += 1;
            originalWarn(...args);
        };
        try {
            const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
            assert.equal(enforceGenerationRateLimit(request('198.51.100.77'), 'page', env), null);
            for (let index = 0; index < 20; index += 1) {
                assert.ok(enforceGenerationRateLimit(request('198.51.100.77'), 'page', env));
            }
            // 桶满后 20 次拒绝只应写 1 条日志（日志环只有 300 条，不能一请求一条）。
            assert.equal(warnCalls, 1);
        } finally {
            appLogger.warn = originalWarn;
        }
    });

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

    it('does not spend a source slot while the global bucket is full', () => {
        const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        for (let index = 1; index <= 10; index += 1) {
            enforceGenerationRateLimit(request(`198.19.0.${index}`), 'page', env);
        }
        // 全局满：新来源被拒，且不白扣来源额度。
        assert.equal(enforceGenerationRateLimit(request('198.19.0.200'), 'page', env)?.status, 429);
        // 清掉窗口后重新开始，这个来源仍能用满自己的 1 次额度。
        resetGenerationRateLimitForTests();
        assert.equal(enforceGenerationRateLimit(request('198.19.0.200'), 'page', env), null);
        assert.equal(enforceGenerationRateLimit(request('198.19.0.200'), 'page', env)?.status, 429);
    });

    it('does not let one client retrying past its own quota lock out everyone else', () => {
        const env = { VJ_RATE_LIMIT_MAX: '2', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        // 单个客户端打满自己的额度后继续重试：被来源桶拒掉的请求不得再消耗全局槽位。
        for (let index = 0; index < 25; index += 1) {
            enforceGenerationRateLimit(request('203.0.113.60'), 'page', env);
        }
        // 全新来源仍应放行（全局桶只被前 2 次真实放行消耗过）。
        assert.equal(enforceGenerationRateLimit(request('198.51.100.60'), 'page', env), null);
    });

    it('resets the cached global window when rate limiting is disabled', () => {
        const enabled = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        // 用 10 个来源打满全局桶（max × 10 = 10）。
        for (let index = 1; index <= 10; index += 1) {
            enforceGenerationRateLimit(request(`198.18.0.${index}`), 'page', enabled);
        }
        assert.equal(enforceGenerationRateLimit(request('198.18.0.200'), 'page', enabled)?.status, 429);
        // 关闭再打开：不能复用关闭前攒下的全局额度。
        assert.equal(
            enforceGenerationRateLimit(request('198.18.0.200'), 'page', { VJ_RATE_LIMIT_DISABLED: '1' }),
            null
        );
        assert.equal(enforceGenerationRateLimit(request('198.18.0.201'), 'page', enabled), null);
    });

    it('does nothing when rate limiting is disabled', () => {
        const env = { VJ_RATE_LIMIT_DISABLED: '1' };
        for (let index = 0; index < 5; index += 1) {
            assert.equal(enforceGenerationRateLimit(request('203.0.113.9'), 'page', env), null);
        }
    });
});
