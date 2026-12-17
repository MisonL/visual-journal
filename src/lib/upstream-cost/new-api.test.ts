import {
    COST_RESOLUTION_BUDGET_MS,
    NewApiCostResolver,
    buildNewApiLogTokenUrl,
    matchNewApiCostLog,
    quotaToUsdEquivalent
} from './new-api';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const baseInput = {
    model: 'gpt-image-2',
    startedAtMs: 1_778_737_200_000,
    finishedAtMs: 1_778_737_255_000
};

describe('quotaToUsdEquivalent', () => {
    it('converts new-api quota to the default USD-equivalent amount', () => {
        assert.equal(quotaToUsdEquivalent(3750), 0.0075);
        assert.equal(quotaToUsdEquivalent(75000), 0.15);
    });
});

describe('matchNewApiCostLog', () => {
    it('returns a high-confidence actual cost when exactly one log matches', () => {
        const result = matchNewApiCostLog({
            ...baseInput,
            logs: [
                { id: 1, type: 2, model_name: 'gpt-5.5', quota: 10, created_at: 1778737200 },
                { id: 2, type: 2, model_name: 'gpt-image-2', quota: 3750, created_at: 1778737230, request_id: 'req-1' }
            ]
        });

        assert.deepEqual(result, {
            actualAmount: 0.0075,
            actualQuota: 3750,
            currency: 'usd-equivalent',
            source: 'new-api-log-token',
            confidence: 'high',
            upstreamProvider: 'new-api',
            matchedLogId: 2,
            matchedRequestId: 'req-1'
        });
    });

    it('does not hard-match when more than one candidate log is present', () => {
        const result = matchNewApiCostLog({
            ...baseInput,
            logs: [
                { id: 2, type: 2, model_name: 'gpt-image-2', quota: 3750, created_at: 1778737230 },
                { id: 3, type: 2, model_name: 'gpt-image-2', quota: 3750, created_at: 1778737231 }
            ]
        });

        assert.equal(result.source, 'unavailable');
        assert.equal(result.confidence, 'low');
        assert.match(result.reason || '', /2 条候选/);
    });

    it('returns unavailable when no log matches the request window', () => {
        const result = matchNewApiCostLog({
            ...baseInput,
            logs: [{ id: 2, type: 2, model_name: 'gpt-image-2', quota: 3750, created_at: 1778730000 }]
        });

        assert.equal(result.source, 'unavailable');
        assert.equal(result.confidence, 'none');
    });

    it('requires the new-api consume log type', () => {
        const result = matchNewApiCostLog({
            ...baseInput,
            logs: [{ id: 2, model_name: 'gpt-image-2', quota: 3750, created_at: 1778737230 }]
        });

        assert.equal(result.source, 'unavailable');
        assert.equal(result.confidence, 'none');
    });
});

describe('NewApiCostResolver', () => {
    it('returns unavailable when the log endpoint is not present or fails', async () => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;
        try {
            const result = await new NewApiCostResolver().resolve({
                apiBaseUrl: 'https://example.test/v1',
                apiKey: 'sk-test',
                model: 'gpt-image-2',
                startedAtMs: baseInput.startedAtMs,
                finishedAtMs: baseInput.finishedAtMs,
                expectedImageCount: 1
            });

            assert.equal(result.source, 'unavailable');
            assert.equal(result.confidence, 'none');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

describe('NewApiCostResolver budget', () => {
    it('gives up inside the budget instead of stalling the response', async () => {
        const originalFetch = globalThis.fetch;
        // 每次都要 800ms 才回、而且日志一直是空的：
        // 3 轮拉取加两次间隔 = 3.6 秒，没有预算就会全部耗在等日志上。
        globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
            new Promise((resolve, reject) => {
                const timer = setTimeout(
                    () =>
                        resolve(
                            new Response(JSON.stringify({ success: true, data: [] }), {
                                status: 200,
                                headers: { 'content-type': 'application/json' }
                            })
                        ),
                    800
                );
                init?.signal?.addEventListener('abort', () => {
                    clearTimeout(timer);
                    reject(new Error('aborted'));
                });
            })) as typeof fetch;
        try {
            const originalBudget = process.env.VJ_ACTUAL_COST_BUDGET_MS;
            process.env.VJ_ACTUAL_COST_BUDGET_MS = '400';
            const startedAt = Date.now();
            const result = await NewApiCostResolver.prototype.resolve.call(new NewApiCostResolver(), {
                ...baseInput,
                expectedImageCount: 1,
                apiBaseUrl: 'https://newapi.example.com/v1',
                apiKey: 'sk-test'
            });
            const elapsed = Date.now() - startedAt;

            assert.equal(result.source, 'unavailable');
            assert.ok(
                elapsed < COST_RESOLUTION_BUDGET_MS + 1_000,
                `扣费查询耗时 ${elapsed}ms，超出预算 ${COST_RESOLUTION_BUDGET_MS}ms`
            );
            if (originalBudget === undefined) delete process.env.VJ_ACTUAL_COST_BUDGET_MS;
            else process.env.VJ_ACTUAL_COST_BUDGET_MS = originalBudget;
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('does a single short attempt instead of three polling rounds', async () => {
        const originalFetch = globalThis.fetch;
        let calls = 0;
        globalThis.fetch = (async () => {
            calls += 1;
            return new Response(JSON.stringify({ success: true, data: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
        }) as typeof fetch;
        const originalBudget = process.env.VJ_ACTUAL_COST_BUDGET_MS;
        delete process.env.VJ_ACTUAL_COST_BUDGET_MS;
        try {
            const startedAt = Date.now();
            const result = await new NewApiCostResolver().resolve({
                apiBaseUrl: 'https://newapi.example.com/v1',
                apiKey: 'sk-test',
                model: 'gpt-image-2',
                startedAtMs: baseInput.startedAtMs,
                finishedAtMs: baseInput.finishedAtMs,
                expectedImageCount: 1
            });
            const elapsed = Date.now() - startedAt;
            assert.equal(result.source, 'unavailable');
            // 上游不提供扣费日志时只查一次，不能再白等两轮 600ms 轮询。
            assert.equal(calls, 1);
            assert.ok(elapsed < 250, `单次查询应很快返回，实际 ${elapsed}ms`);
        } finally {
            if (originalBudget === undefined) delete process.env.VJ_ACTUAL_COST_BUDGET_MS;
            else process.env.VJ_ACTUAL_COST_BUDGET_MS = originalBudget;
            globalThis.fetch = originalFetch;
        }
    });
});

describe('buildNewApiLogTokenUrl', () => {
    it('keeps the deployment subpath when building the log endpoint', () => {
        // 子路径部署的上游，日志接口在 /newapi/api/log/token，
        // 只取 origin 会打到 /api/log/token 上。
        assert.equal(
            buildNewApiLogTokenUrl('https://example.com/newapi/v1')?.toString(),
            'https://example.com/newapi/api/log/token'
        );
    });

    it('still resolves the root deployment', () => {
        assert.equal(buildNewApiLogTokenUrl('https://example.com/v1')?.toString(), 'https://example.com/api/log/token');
        assert.equal(
            buildNewApiLogTokenUrl('https://example.com/v1/')?.toString(),
            'https://example.com/api/log/token'
        );
    });

    it('returns undefined for an unparsable base url', () => {
        assert.equal(buildNewApiLogTokenUrl('not a url'), undefined);
    });
});
