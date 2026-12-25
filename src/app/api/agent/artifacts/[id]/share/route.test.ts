import { POST } from './route';
import { resetAgentStateStoreForTests } from '@/lib/agent-state-runtime';
import { resetWriteRateLimitWindowsForTests } from '@/lib/request-rate-limit';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

let tempRoot = '';

const TOKEN = 'share-rate-token-0123456789';

function shareRequestWithToken(id: string, token: string, ip = '203.0.113.88'): NextRequest {
    return new NextRequest(`http://localhost/api/agent/artifacts/${id}/share`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            host: 'localhost',
            authorization: `Bearer ${token}`,
            'x-forwarded-for': ip
        },
        body: '{}'
    });
}

function shareRequest(id: string): NextRequest {
    return shareRequestWithToken(id, TOKEN);
}

describe('POST /api/agent/artifacts/[id]/share 的写速率闸', () => {
    const saved = {
        workbenchRoot: process.env.WORKBENCH_ROOT,
        token: process.env.AGENT_API_TOKEN,
        max: process.env.VJ_RATE_LIMIT_MAX,
        window: process.env.VJ_RATE_LIMIT_WINDOW_MS,
        backend: process.env.AGENT_STATE_BACKEND
    };

    beforeEach(async () => {
        tempRoot = await mkdtemp(path.join(tmpdir(), 'vj-agent-share-'));
        // 状态后端钉成内存并把工作根指向临时目录：这条路由正常路径会做 16MB scrypt 并落盘，
        // 单元测试不该碰真库真盘（也会因派生闸门只有 2 个槽而在并发套件里抖出假红）。
        process.env.AGENT_STATE_BACKEND = 'memory';
        // 状态 store 是进程内缓存，且 backend 变了会硬抛（agent-state-runtime.ts:164-168）：
        // 不显式重置，就等于把本文件押在「它前面恰好没人建过 sqlite 缓存」上。
        await resetAgentStateStoreForTests();
        process.env.WORKBENCH_ROOT = tempRoot;
        process.env.AGENT_API_TOKEN = TOKEN;
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
    });
    afterEach(async () => {
        // WORKBENCH_ROOT 必须在删临时目录之前还原：留着它，后面任何用例在「已删掉的工作根」上
        // 解析路径，红得看不出原因。
        if (saved.workbenchRoot === undefined) delete process.env.WORKBENCH_ROOT;
        else process.env.WORKBENCH_ROOT = saved.workbenchRoot;
        if (saved.backend === undefined) delete process.env.AGENT_STATE_BACKEND;
        else process.env.AGENT_STATE_BACKEND = saved.backend;
        if (saved.window === undefined) delete process.env.VJ_RATE_LIMIT_WINDOW_MS;
        else process.env.VJ_RATE_LIMIT_WINDOW_MS = saved.window;
        if (saved.token === undefined) delete process.env.AGENT_API_TOKEN;
        else process.env.AGENT_API_TOKEN = saved.token;
        if (saved.max === undefined) delete process.env.VJ_RATE_LIMIT_MAX;
        else process.env.VJ_RATE_LIMIT_MAX = saved.max;
        resetWriteRateLimitWindowsForTests();
        await resetAgentStateStoreForTests();
        if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
        tempRoot = '';
    });

    it('超过额度的来源被 429 挡下，并保留 Retry-After 与 Agent 错误体', async () => {
        // 这个入口每次调用都会新建分享记录并做一次 16MB scrypt 派生，此前没有任何请求上限；
        // 换成 agentErrorResponse 封装时最容易丢掉的就是退避提示（封装只在给了秒数时才落头）。
        // 用一个必然不存在的产物 id：闸排在前面，第一发要么进后续流程（这里应当 404），要么被
        // 闸挡下。只断「不是 429」的话，把整条分享链打成 500 也照样绿，所以钉死返回码集合。
        const missing = 'artifact-does-not-exist-0001';
        const first = await POST(shareRequest(missing), { params: Promise.resolve({ id: missing }) });
        assert.equal(
            first.status,
            404,
            `第一发应当走到「产物不存在」，实际 ${first.status}；429 说明闸挂早了，500 说明链路坏了`
        );

        const blocked = await POST(shareRequest(missing), { params: Promise.resolve({ id: missing }) });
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

    it('鉴权失败的请求不消耗合法来源的额度', async () => {
        // 闸排在 assertAgentAuthorized 之后：挪到之前的话，任何拿到端口的人都能用垃圾 token
        // 把合法 Agent 来源的桶打满（这条用例就是钉这个顺序的）。
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
        for (let index = 0; index < 5; index += 1) {
            const rejected = await POST(shareRequestWithToken('artifact-x', 'wrong-token'), {
                params: Promise.resolve({ id: 'artifact-x' })
            });
            assert.equal(rejected.status, 401, `坏 token 应当 401，实际 ${rejected.status}`);
        }
        const allowed = await POST(shareRequest('artifact-x'), { params: Promise.resolve({ id: 'artifact-x' }) });
        assert.notEqual(allowed.status, 429, '被鉴权拒掉的请求不该扣掉合法来源的写额度');
    });
});
