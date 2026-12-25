import { POST } from './route';
import { resetWriteRateLimitWindowsForTests } from '@/lib/request-rate-limit';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const TOKEN = 'share-rate-token-0123456789';

function shareRequest(): NextRequest {
    return new NextRequest('http://localhost/api/agent/artifacts/artifact-1/share', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            host: 'localhost',
            authorization: `Bearer ${TOKEN}`,
            'x-forwarded-for': '203.0.113.88'
        },
        body: '{}'
    });
}

describe('POST /api/agent/artifacts/[id]/share 的写速率闸', () => {
    const saved = { token: process.env.AGENT_API_TOKEN, max: process.env.VJ_RATE_LIMIT_MAX };

    beforeEach(() => {
        process.env.AGENT_API_TOKEN = TOKEN;
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
    });
    afterEach(() => {
        if (saved.token === undefined) delete process.env.AGENT_API_TOKEN;
        else process.env.AGENT_API_TOKEN = saved.token;
        if (saved.max === undefined) delete process.env.VJ_RATE_LIMIT_MAX;
        else process.env.VJ_RATE_LIMIT_MAX = saved.max;
        resetWriteRateLimitWindowsForTests();
    });

    it('超过额度的来源被 429 挡下，并保留 Retry-After 与 Agent 错误体', async () => {
        // 这个入口每次调用都会新建分享记录并做一次 16MB scrypt 派生，此前没有任何请求上限；
        // 换成 agentErrorResponse 封装时最容易丢掉的就是退避提示（封装只在给了秒数时才落头）。
        const first = await POST(shareRequest(), { params: Promise.resolve({ id: 'artifact-1' }) });
        assert.notEqual(first.status, 429, `第一次就被挡说明闸挂错了：${first.status}`);

        const blocked = await POST(shareRequest(), { params: Promise.resolve({ id: 'artifact-1' }) });
        assert.equal(blocked.status, 429);
        const retryAfter = Number.parseInt(blocked.headers.get('retry-after') ?? '0', 10);
        assert.ok(retryAfter >= 1, `429 必须给出可退避时间，实际头：${blocked.headers.get('retry-after')}`);
        // 与同路由其它出口同形：带 request id 与 no-store，Agent 客户端按契约解析。
        assert.ok(blocked.headers.get('x-request-id'), '错误体应带 X-Request-Id');
        assert.match(blocked.headers.get('cache-control') ?? '', /no-store/);
        const body = (await blocked.json()) as { error?: { code?: string; retryable?: boolean } };
        assert.equal(body.error?.code, 'rate_limited');
        assert.equal(body.error?.retryable, true);
    });
});
