import { PUT } from './route';
import { resetWriteRateLimitWindowsForTests } from '@/lib/request-rate-limit';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

let originalEnv: NodeJS.ProcessEnv;

function putRequest(body: unknown, ip = '203.0.113.50'): NextRequest {
    return new NextRequest('http://localhost/api/feedback', {
        method: 'PUT',
        headers: {
            'content-type': 'application/json',
            host: 'localhost',
            origin: 'http://localhost',
            'x-forwarded-for': ip
        },
        body: JSON.stringify(body)
    });
}

describe('PUT /api/feedback', () => {
    beforeEach(() => {
        originalEnv = { ...process.env };
    });
    afterEach(() => {
        for (const key of ['APP_PASSWORD', 'VJ_RATE_LIMIT_MAX', 'VJ_RATE_LIMIT_WINDOW_MS']) delete process.env[key];
        resetWriteRateLimitWindowsForTests();
        process.env = originalEnv;
    });

    it('同一来源超过额度后按 429 拒绝', async () => {
        // 这个写接口此前没有任何请求速率上限：未配 APP_PASSWORD 时对任意同源请求开放，
        // 一个循环就能把 feedback 表打爆。
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
        const payload = { targets: [{ targetType: 'image', targetId: 'a.png', kind: 'rating' }], value: 'up' };

        const first = await PUT(putRequest(payload));
        assert.notEqual(first.status, 429, `第一次就被挡说明闸挂错了地方：${first.status}`);
        const second = await PUT(putRequest(payload));
        assert.equal(second.status, 429);
        assert.ok(Number.parseInt(second.headers.get('retry-after') ?? '0', 10) >= 1, '429 要给出可退避时间');
    });

    it('不同来源各自计数', async () => {
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
        const payload = { targets: [{ targetType: 'image', targetId: 'a.png', kind: 'rating' }], value: 'up' };
        await PUT(putRequest(payload, '203.0.113.51'));
        const other = await PUT(putRequest(payload, '203.0.113.52'));
        assert.notEqual(other.status, 429, '限流按来源分桶，别人打满不该把我挡在门外');
    });
});
