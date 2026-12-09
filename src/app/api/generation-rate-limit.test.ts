import { POST as postAgentGenerate } from '@/app/api/agent/images/generate/route';
import { POST as postPageImages } from '@/app/api/images/route';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const ORIGINAL_ENV = {
    VJ_RATE_LIMIT_MAX: process.env.VJ_RATE_LIMIT_MAX,
    VJ_RATE_LIMIT_WINDOW_MS: process.env.VJ_RATE_LIMIT_WINDOW_MS,
    VJ_RATE_LIMIT_DISABLED: process.env.VJ_RATE_LIMIT_DISABLED
};

function restoreEnv() {
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

function pageRequest(clientIp: string): NextRequest {
    // 故意不构造合法表单：限流闸门必须在解析正文之前生效，所以这里拿到的应该是 429。
    return new NextRequest('http://localhost/api/images', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-forwarded-for': clientIp }
    });
}

function agentRequest(clientIp: string): NextRequest {
    return new NextRequest('http://localhost/api/agent/images/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': clientIp }
    });
}

describe('生成接口按客户端限流', () => {
    beforeEach(() => {
        process.env.VJ_RATE_LIMIT_MAX = '2';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        delete process.env.VJ_RATE_LIMIT_DISABLED;
    });

    afterEach(restoreEnv);

    it('页面接口超过额度后返回 429，并带 Retry-After', async () => {
        assert.equal((await postPageImages(pageRequest('203.0.113.10'))).status, 400);
        assert.equal((await postPageImages(pageRequest('203.0.113.10'))).status, 400);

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

    it('Agent 接口同样受限，且闸门在解析正文之前生效', async () => {
        // 未配置凭据时该接口不会先鉴权，空正文会返回 422；前两次放行，第三次被限流拦下。
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30'))).status, 422);
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30'))).status, 422);
        assert.equal((await postAgentGenerate(agentRequest('198.51.100.30'))).status, 429);
    });

    it('VJ_RATE_LIMIT_DISABLED=1 时恢复不限流', async () => {
        process.env.VJ_RATE_LIMIT_DISABLED = '1';
        for (let index = 0; index < 5; index += 1) {
            assert.equal((await postPageImages(pageRequest('203.0.113.40'))).status, 400);
        }
    });
});
