import { readAgentLeaseMs, readAgentRequestTtlSeconds } from '@/lib/agent-api-contracts';
import { assertAgentAuthorized } from '@/lib/agent-auth';
import {
    agentBeginResultResponse,
    buildGenerateRequestHash,
    completeAgentExecutionState,
    createArtifactPersistenceError,
    createCompletionPersistenceError,
    deleteUncommittedAgentExecutionFiles,
    errorToAgentErrorBody,
    executeAgentGenerate,
    parseAgentGenerateRequest,
    prepareAgentGenerate,
    readIdempotencyKey,
    resolveExistingAgentRequest,
    saveAgentExecutionArtifacts
} from '@/lib/agent-image-service';
import { isAgentRequestAborted } from '@/lib/agent-request-abort';
import { ensureAgentStateStoreReady } from '@/lib/agent-state-runtime';
import { createRequestId } from '@/lib/agent-state-store';
import {
    AGENT_NO_STORE_CACHE_CONTROL,
    AgentApiError,
    agentErrorResponse,
    normalizeAgentError
} from '@/lib/api-error-response';
import { appLogger } from '@/lib/app-logger';
import { enforceGenerationRateLimit } from '@/lib/generation-rate-limit';
import { NextRequest, NextResponse } from 'next/server';

export async function POST(request: NextRequest) {
    let requestId = createRequestId();
    try {
        assertAgentAuthorized(request);
        // 限流排在幂等重放判定之前，是刻意的取舍：重放那一发不走上游、不计费，但照样要查库、
        // 组装响应，重试风暴打在重放路径上同样是攻击面。代价是拿同一个 Idempotency-Key 反复重试
        // 的客户端会把自己的每来源额度吃掉，撞到 429 后要等窗口过去——文档里按这条口径写。
        const rateLimited = enforceGenerationRateLimit(request, 'agent');
        if (rateLimited) return rateLimited;
        const imageRequest = await parseAgentGenerateRequest(request);
        const idempotencyKey = readIdempotencyKey(request.headers);
        const requestHash = buildGenerateRequestHash(imageRequest);
        const store = await ensureAgentStateStoreReady();
        const existingResult = resolveExistingAgentRequest(
            await store.getRequestByIdempotencyKey(idempotencyKey),
            requestHash
        );
        if (existingResult) {
            return await agentBeginResultResponse(existingResult, store);
        }
        const preparation = prepareAgentGenerate(imageRequest, request.headers);
        const beginResult = await store.beginRequest({
            idempotencyKey,
            requestHash,
            mode: 'generate',
            requestJson: imageRequest,
            leaseMs: readAgentLeaseMs(process.env),
            ttlSeconds: readAgentRequestTtlSeconds(process.env)
        });

        const storedResult = await agentBeginResultResponse(beginResult, store);
        if (storedResult) {
            return storedResult;
        }

        requestId = beginResult.record.requestId;
        // 透传租约持有者：超租被接管后，旧执行不能再释放/改写新持有者的记录。
        const ownerId = beginResult.record.leaseOwner;
        const execution = await executeAgentGenerate({
            request: imageRequest,
            headers: request.headers,
            requestId,
            idempotencyKey,
            cached: false,
            preparation,
            abortSignal: request.signal
        }).catch(async (error) => {
            if (isAgentRequestAborted(error, request.signal)) {
                // 调用方取消：上游从没给出结果，把它记成失败会让同一个
                // idempotency key 的重试直接回放这个失败。释放掉让重试能真打上游。
                await store.releaseRequest({ requestId, ownerId }).catch((releaseError) => {
                    appLogger.warn('释放已取消的 Agent 请求失败。', releaseError);
                });
                throw error;
            }
            const errorBody = errorToAgentErrorBody(error, requestId);
            await store.failRequest({ requestId, error: errorBody, ownerId });
            throw normalizeAgentError(error);
        });
        const headers: Record<string, string> = {
            'X-Request-Id': requestId,
            'Cache-Control': AGENT_NO_STORE_CACHE_CONTROL
        };
        try {
            await saveAgentExecutionArtifacts(store, execution, ownerId);
        } catch (error) {
            appLogger.error('保存 Agent 生成产物元数据失败。', error);
            const persistenceError = createArtifactPersistenceError();
            // 用「未入库产物」清理：它只删没有入库记录引用的文件（删文件本身
            // 失败时会自动排重试），直接全删会把已经入库、可能被恢复结果引用的
            // 文件一起删掉。清理出错不能挡住后面的失败状态写入。
            try {
                await deleteUncommittedAgentExecutionFiles(store, execution);
            } catch (cleanupError) {
                appLogger.error('产物元数据保存失败后清理 Agent 产物文件失败。', cleanupError);
            }
            await store.failRequest({
                requestId,
                error: errorToAgentErrorBody(persistenceError, requestId),
                ownerId
            });
            throw persistenceError;
        }
        let applied = true;
        try {
            applied = await completeAgentExecutionState(store, execution, ownerId);
        } catch (error) {
            appLogger.error('保存 Agent 生成完成状态失败。', error);
            throw createCompletionPersistenceError();
        }
        if (!applied) {
            // 归属围栏拒绝写入说明租约已被回收/接管（回收可能已把带产物的记录
            // 恢复成 succeeded）：本次响应里的产物引用从未入库，直接返回就是
            // 幽灵响应。按冲突让客户端用同一幂等键重试，取回真正落盘的结果。
            // saveArtifacts 走同一道归属围栏时会被静默拒绝，文件留在磁盘上却没有
            // 记录引用；清掉未入库的，已入库的（可能正被恢复出的成功结果引用）保留。
            try {
                await deleteUncommittedAgentExecutionFiles(store, execution);
            } catch (cleanupError) {
                appLogger.error('清理未入库的 Agent 产物文件失败。', cleanupError);
            }
            return agentErrorResponse(
                new AgentApiError({
                    code: 'request_in_progress',
                    message: '该请求已被回收或接管，本次结果未写入；请用同一 Idempotency-Key 重试。',
                    status: 409,
                    retryable: true
                }),
                requestId
            );
        }
        return NextResponse.json(execution.response, { headers });
    } catch (error) {
        const normalized = normalizeAgentError(error);
        return agentErrorResponse(normalized, requestId);
    }
}
