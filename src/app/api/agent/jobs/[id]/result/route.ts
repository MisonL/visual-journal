import { assertAgentAuthorized } from '@/lib/agent-auth';
import {
    assertReadableJobRecord,
    createOrphanedJobErrorBody,
    readAgentJobState,
    readJobResult
} from '@/lib/agent-job-service';
import { ensureAgentStateStoreReady } from '@/lib/agent-state-runtime';
import { computeRetryAfterSeconds, createRequestId } from '@/lib/agent-state-store';
import {
    AgentApiError,
    agentErrorResponse,
    normalizeAgentError,
    storedAgentErrorResponse,
    AGENT_NO_STORE_CACHE_CONTROL
} from '@/lib/api-error-response';
import { NextRequest, NextResponse } from 'next/server';

type RouteContext = {
    params: Promise<{ id: string }>;
};

export async function GET(request: NextRequest, context: RouteContext) {
    let requestId = createRequestId();
    try {
        assertAgentAuthorized(request);
        const { id } = await context.params;
        const store = await ensureAgentStateStoreReady();
        const record = assertReadableJobRecord(await store.getRequest(id), id);
        requestId = record.requestId;
        const result = await readJobResult(store, record);
        if (result.type === 'response') {
            return NextResponse.json(result.response, {
                headers: { 'X-Request-Id': requestId, 'Cache-Control': AGENT_NO_STORE_CACHE_CONTROL }
            });
        }
        if (result.type === 'orphaned_retry') {
            // 可重试的中断：agentErrorResponse 会带上 retryable:true 与 Retry-After 头。
            // storedAgentErrorResponse 是给终态错误用的，会把 retryable 改写成 false。
            throw new AgentApiError({
                code: 'job_orphaned',
                message: createOrphanedJobErrorBody(requestId).error.message,
                status: 409,
                retryable: true,
                retryAfterSeconds: result.retryAfterSeconds
            });
        }
        if (result.type === 'stored_error') {
            return storedAgentErrorResponse(result.error);
        }
        throw createJobInProgressError(record);
    } catch (error) {
        return agentErrorResponse(normalizeAgentError(error), requestId);
    }
}

function createJobInProgressError(record: Parameters<typeof readAgentJobState>[0]): AgentApiError {
    const retryAfterSeconds = computeRetryAfterSeconds(record.lockedUntil, new Date());
    return new AgentApiError({
        code: 'request_in_progress',
        message: 'Agent job 仍在排队或运行中。',
        status: 409,
        retryable: true,
        retryAfterSeconds
    });
}
