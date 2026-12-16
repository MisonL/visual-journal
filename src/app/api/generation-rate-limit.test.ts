import { POST as postAgentImageRequests } from '@/app/api/agent/image-requests/route';
import { POST as postAgentEdit } from '@/app/api/agent/images/edit/route';
import { POST as postAgentGenerate } from '@/app/api/agent/images/generate/route';
import { POST as postAgentGenerateJob } from '@/app/api/agent/jobs/images/generate/route';
import { POST as postPageImages } from '@/app/api/images/route';
import { resetGenerationRateLimitForTests } from '@/lib/generation-rate-limit';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const ORIGINAL_ENV = {
    VJ_RATE_LIMIT_MAX: process.env.VJ_RATE_LIMIT_MAX,
    VJ_RATE_LIMIT_WINDOW_MS: process.env.VJ_RATE_LIMIT_WINDOW_MS,
    VJ_RATE_LIMIT_DISABLED: process.env.VJ_RATE_LIMIT_DISABLED,
    VJ_TRUSTED_PROXY_HOPS: process.env.VJ_TRUSTED_PROXY_HOPS,
    AGENT_API_TOKEN: process.env.AGENT_API_TOKEN,
    APP_PASSWORD: process.env.APP_PASSWORD,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_CHANNEL_1_API_KEYS: process.env.OPENAI_CHANNEL_1_API_KEYS
};

function restoreEnv() {
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

/** 通过访问码校验（未设 APP_PASSWORD）且正文合法的页面请求，才会进入计数。 */
function pageRequest(clientIp: string): NextRequest {
    const formData = new FormData();
    formData.set('prompt', '限流测试');
    formData.set('mode', 'generate');
    formData.set('model', 'gpt-image-2');
    return new NextRequest('http://localhost/api/images', {
        method: 'POST',
        body: formData,
        headers: { 'x-forwarded-for': clientIp }
    });
}

function agentRequest(clientIp: string, authorization?: string): NextRequest {
    return new NextRequest('http://localhost/api/agent/images/generate', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-forwarded-for': clientIp,
            ...(authorization ? { authorization } : {})
        }
    });
}

describe('生成接口按客户端限流', () => {
    beforeEach(() => {
        resetGenerationRateLimitForTests();
        process.env.VJ_RATE_LIMIT_MAX = '2';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        process.env.VJ_TRUSTED_PROXY_HOPS = '1';
        delete process.env.VJ_RATE_LIMIT_DISABLED;
        delete process.env.AGENT_API_TOKEN;
        delete process.env.APP_PASSWORD;
        delete process.env.OPENAI_API_KEY;
    });

    afterEach(restoreEnv);

    it('页面接口超过额度后返回 429，并带 Retry-After', async () => {
        const first = await postPageImages(pageRequest('203.0.113.10'));
        assert.notEqual(first.status, 429);
        assert.notEqual((await postPageImages(pageRequest('203.0.113.10'))).status, 429);

        const limited = await postPageImages(pageRequest('203.0.113.10'));
        assert.equal(limited.status, 429);
        const body = (await limited.json()) as { code?: string; retry_after_seconds?: number };
        assert.equal(body.code, 'rate_limited');
        assert.ok((body.retry_after_seconds ?? 0) >= 1);
        assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    });

    it('换一个客户端来源不受前一个的额度影响', async () => {
        await postPageImages(pageRequest('203.0.113.20'));
        await postPageImages(pageRequest('203.0.113.20'));
        assert.equal((await postPageImages(pageRequest('203.0.113.20'))).status, 429);
        assert.notEqual((await postPageImages(pageRequest('203.0.113.21'))).status, 429);
    });

    it('未授权请求不消耗额度（401 不进计费桶）', async () => {
        process.env.AGENT_API_TOKEN = 'limit-token';
        // 两次无凭据请求应停在 401，而且不能占用额度。
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30'))).status, 401);
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30'))).status, 401);

        // 带上令牌后才开始计数：两次 422（正文非法）仍然放行。
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30', 'Bearer limit-token'))).status, 422);
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30', 'Bearer limit-token'))).status, 422);
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30', 'Bearer limit-token'))).status, 429);
    });

    it('Agent 的 429 遵守自身错误契约（嵌套 error、retryable、request_id、X-Request-Id）', async () => {
        process.env.AGENT_API_TOKEN = 'limit-token';
        const authorization = 'Bearer limit-token';
        await postAgentGenerate(agentRequest('198.51.100.40', authorization));
        await postAgentGenerate(agentRequest('198.51.100.40', authorization));

        const limited = await postAgentGenerate(agentRequest('198.51.100.40', authorization));
        assert.equal(limited.status, 429);
        const body = (await limited.json()) as {
            error: { code?: string; message?: string; retryable?: boolean; request_id?: string };
        };
        assert.equal(typeof body.error, 'object');
        assert.equal(body.error.code, 'rate_limited');
        assert.equal(body.error.retryable, true);
        assert.ok(body.error.request_id);
        assert.equal(limited.headers.get('x-request-id'), body.error.request_id);
        assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    });

    it('所有计费入口共用同一份额度', async () => {
        // 打满页面接口额度后，Agent 生成接口必须一起被拒，否则等于按端点数量放大上限。
        await postPageImages(pageRequest('192.0.2.50'));
        await postPageImages(pageRequest('192.0.2.50'));
        assert.equal((await postAgentGenerate(agentRequest('192.0.2.50'))).status, 429);
        assert.equal((await postPageImages(pageRequest('192.0.2.50'))).status, 429);
    });

    it('服务端编排入口与任务入口同样受限', async () => {
        const requestImage = () =>
            new NextRequest('http://localhost/api/agent/image-requests', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.60' }
            });
        const requestJob = () =>
            new NextRequest('http://localhost/api/agent/jobs/images/generate', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.60' }
            });

        assert.notEqual((await postAgentImageRequests(requestImage())).status, 429);
        assert.notEqual((await postAgentGenerateJob(requestJob())).status, 429);
        assert.equal((await postAgentImageRequests(requestImage())).status, 429);
        assert.equal((await postAgentGenerateJob(requestJob())).status, 429);
    });

    it('Agent 编辑入口受限', async () => {
        const requestEdit = () =>
            new NextRequest('http://localhost/api/agent/images/edit', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.70' }
            });

        assert.notEqual((await postAgentEdit(requestEdit())).status, 429);
        assert.notEqual((await postAgentEdit(requestEdit())).status, 429);
        assert.equal((await postAgentEdit(requestEdit())).status, 429);
    });

    it('伪造最左 X-Forwarded-For 不能换新桶', async () => {
        // 可信 1 跳：真实来源是最右值，最左值由客户端控制。
        const spoof = (fake: string) =>
            new NextRequest('http://localhost/api/agent/images/generate', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-forwarded-for': `${fake}, 192.0.2.80`
                }
            });

        assert.notEqual((await postAgentGenerate(spoof('10.0.0.1'))).status, 429);
        assert.notEqual((await postAgentGenerate(spoof('10.0.0.2'))).status, 429);
        assert.equal((await postAgentGenerate(spoof('10.0.0.3'))).status, 429);
    });

    it('VJ_RATE_LIMIT_DISABLED=1 时恢复不限流', async () => {
        process.env.VJ_RATE_LIMIT_DISABLED = '1';
        for (let index = 0; index < 5; index += 1) {
            assert.notEqual((await postPageImages(pageRequest('203.0.113.40'))).status, 429);
        }
    });
});
