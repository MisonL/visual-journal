import type { AgentGenerateRequest, AgentJobState, AgentJobStatusResponse } from './agent-api-contracts';
import { AGENT_ENDPOINTS, buildAgentJobResultPath } from './agent-api-paths.mjs';
import {
    completeAgentExecutionState,
    createArtifactPersistenceError,
    createCompletionPersistenceError,
    deleteUncommittedAgentExecutionFiles,
    errorToAgentErrorBody,
    executeAgentGenerate,
    hydrateAgentReplayResponse,
    saveAgentExecutionArtifacts,
    type AgentGeneratePreparation
} from './agent-image-service';
import type { AgentRequestRecord, AgentStateStore } from './agent-state-store';
import { AgentApiError, toTerminalAgentErrorBody, type AgentErrorBody } from './api-error-response';
import { appLogger } from './app-logger';

const DEFAULT_JOB_RETRY_AFTER_SECONDS = 5;
const MAX_JOB_LEASE_REFRESH_INTERVAL_MS = 30_000;

export function buildAgentJobStatusResponse(
    record: AgentRequestRecord,
    options: { now?: Date; retryAfterSeconds?: number } = {}
): AgentJobStatusResponse {
    const state = readAgentJobState(record, options.now);
    return {
        job: {
            id: record.requestId,
            request_id: record.requestId,
            idempotency_key: record.idempotencyKey,
            mode: record.mode,
            state,
            created_at: record.createdAt,
            updated_at: record.updatedAt,
            expires_at: record.expiresAt,
            ...(state !== 'expired' ? { result_url: buildAgentJobResultPath(record.requestId) } : {}),
            ...(state === 'running' || state === 'queued' || state === 'orphaned'
                ? { retry_after_seconds: options.retryAfterSeconds ?? DEFAULT_JOB_RETRY_AFTER_SECONDS }
                : {}),
            ...(state === 'failed' && record.errorJson ? { error: summarizeJobError(record.errorJson) } : {}),
            ...(state === 'orphaned' ? { error: { ...createOrphanedJobErrorBody(record.requestId).error } } : {})
        }
    };
}

export function readAgentJobState(record: AgentRequestRecord, now = new Date()): AgentJobState {
    // TTL 过期不再抹掉还活着的工作：running/pending 只要租约（locked_until）仍在续期
    // 就继续可读，否则 TTL 略短于长任务时，客户端轮询会收到 410、任务完成后也回放不了。
    // 租约已丢或根本没有租约的 running 仍然算过期。
    const lockedUntil = record.lockedUntil;
    const leaseStillHeld = Boolean(lockedUntil) && new Date(lockedUntil as string).getTime() > now.getTime();
    const leaseProtected = leaseStillHeld && (record.status === 'running' || record.status === 'pending');
    // orphaned 不是「已过期」：记录还在、同一个幂等键可以重新执行（见下面注释）。
    // 必须在过期判定之前返回，否则超过 TTL 的 orphaned 会被报成 410，
    // 客户端换新键重试就等于重复扣一次上游费用。
    if (record.status === 'orphaned') return 'orphaned';
    if (isExpiredJobRecord(record, now) && !leaseProtected) {
        return 'expired';
    }
    if (record.status === 'pending') return 'queued';
    if (record.status === 'running') return 'running';
    if (record.status === 'succeeded') return 'succeeded';
    if (record.status === 'failed') return 'failed';
    // 剩余状态只能是 orphaned，上面已提前返回；这里兜底按过期处理。
    return 'expired';
}

export function createOrphanedJobErrorBody(requestId: string): AgentErrorBody {
    return {
        error: {
            code: 'job_orphaned',
            message: '任务执行被中断（进程重启或租约超时）。请用同一个 Idempotency-Key 重新发起。',
            retryable: true,
            request_id: requestId
        }
    };
}

export function assertReadableJobRecord(record: AgentRequestRecord | undefined, id: string): AgentRequestRecord {
    if (!record) {
        throw new AgentApiError({
            code: 'job_not_found',
            message: 'Agent job 不存在。',
            status: 404,
            retryable: false,
            details: { id }
        });
    }
    if (readAgentJobState(record) === 'expired') {
        throw new AgentApiError({
            code: 'job_expired',
            message: 'Agent job 已过期。',
            status: 410,
            retryable: false,
            details: { id }
        });
    }
    return record;
}

export async function readJobResult(store: AgentStateStore, record: AgentRequestRecord): Promise<ResponseReadyResult> {
    if (record.status === 'succeeded' && record.responseJson) {
        return {
            type: 'response',
            response: await hydrateAgentReplayResponse(store, record, record.responseJson, record.responseJson.cached)
        };
    }
    if (record.status === 'failed' && record.errorJson) {
        return { type: 'stored_error', error: toTerminalJobErrorBody(record.errorJson) };
    }
    if (record.status === 'orphaned') {
        // 结果已不存在，但记录可复用：回 409 + retryable，让客户端用同一个键重试。
        // 不能走 stored_error 分支：路由层会把终态错误改写为 retryable:false，
        // 恰好劝退「同键重试」，等于教客户端换键重付一次上游费用。
        return { type: 'orphaned_retry', retryAfterSeconds: DEFAULT_JOB_RETRY_AFTER_SECONDS };
    }
    return { type: 'running' };
}

export function startAgentGenerateJob(options: {
    store: AgentStateStore;
    request: AgentGenerateRequest;
    headers: Headers;
    requestId: string;
    idempotencyKey: string;
    leaseMs: number;
    ownerId?: string;
    preparation?: AgentGeneratePreparation;
    transportEndpoint?: string;
}): void {
    void runAgentGenerateJob(options).catch((error) => {
        appLogger.error('Agent generate job 后台执行失败。', error);
    });
}

type ResponseReadyResult =
    | { type: 'response'; response: unknown }
    | { type: 'stored_error'; error: AgentErrorBody }
    | { type: 'orphaned_retry'; retryAfterSeconds: number }
    | { type: 'running' };

export async function runAgentGenerateJob(options: {
    store: AgentStateStore;
    request: AgentGenerateRequest;
    headers: Headers;
    requestId: string;
    idempotencyKey: string;
    leaseMs: number;
    ownerId?: string;
    preparation?: AgentGeneratePreparation;
    transportEndpoint?: string;
    /** 仅测试使用：替换真正的上游执行器。 */
    execute?: typeof executeAgentGenerate;
}): Promise<void> {
    let heartbeat: { stop: () => void } | undefined;
    const abortController = new AbortController();
    let leaseLost = false;
    try {
        heartbeat = startAgentJobLeaseHeartbeat(
            options.store,
            options.requestId,
            options.leaseMs,
            () => {
                leaseLost = true;
                abortController.abort();
            },
            options.ownerId
        );
        const execute = options.execute ?? executeAgentGenerate;
        const execution = await execute({
            request: options.request,
            headers: options.headers,
            requestId: options.requestId,
            idempotencyKey: options.idempotencyKey,
            cached: false,
            preparation: options.preparation,
            abortSignal: abortController.signal,
            transport: {
                transport: 'agent_job_polling',
                endpoint: options.transportEndpoint ?? AGENT_ENDPOINTS.create_generate_job,
                route_mode: 'job'
            }
        });
        // 本地判定租约失效后上游仍可能正常返回：这里照样尝试写入，由状态存储的
        // 归属/状态围栏决定能不能落盘——能落盘说明没被别人接管，丢掉反而是损失付费结果。
        await persistAgentJobSuccess(options.store, execution, options.requestId, options.ownerId);
    } catch (error) {
        if (leaseLost) {
            // 租约已经不在自己手里：状态归接管方管，这里不能覆盖成失败。
            appLogger.warn('Agent job lease 已失效，放弃本次执行结果。', { requestId: options.requestId });
            return;
        }
        await failAgentJob(options.store, options.requestId, error, options.ownerId);
    } finally {
        heartbeat?.stop();
    }
}

export function startAgentJobLeaseHeartbeat(
    store: AgentStateStore,
    requestId: string,
    leaseMs: number,
    onLeaseLost?: () => void,
    ownerId?: string
): { stop: () => void } {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
        throw new Error('leaseMs must be a positive number.');
    }
    const intervalMs = Math.max(100, Math.min(MAX_JOB_LEASE_REFRESH_INTERVAL_MS, Math.floor(leaseMs / 2)));
    let leaseLost = false;
    // 即使库侧续租一直抛错，也不能在本地假租约的保护下无限跑下去：另一个实例
    // 会把记录标成 orphaned 并重试，同一份生成被上游计费两次。留一个宽限窗口
    // （连续三个租约时长都没续上）避免一次数据库抖动就中止付费生成。
    const startedAtMs = Date.now();
    let lastRefreshOkMs = startedAtMs;
    const leaseGiveUpAfterMs = leaseMs * 3;
    const timer = setInterval(() => {
        if (leaseLost) return;
        const nowMs = Date.now();
        if (nowMs - lastRefreshOkMs >= leaseGiveUpAfterMs) {
            leaseLost = true;
            onLeaseLost?.();
            return;
        }
        void store
            .refreshRequestLease({ requestId, leaseMs, ...(ownerId ? { ownerId } : {}) })
            .then((refreshed) => {
                if (refreshed) lastRefreshOkMs = Date.now();
                // 记录已经不是 running/pending：说明这条 job 被别人接管或已终结。
                // 继续跑只会重复调用上游、重复计费，所以立刻放弃。
                if (refreshed || leaseLost) return;
                leaseLost = true;
                onLeaseLost?.();
            })
            .catch((error) => {
                appLogger.error('刷新 Agent job lease 失败。', error);
                // 失败不计入续租：到达本地截止时间就会放弃，不再信任本地租约。
            });
    }, intervalMs);
    timer.unref?.();
    return {
        stop: () => clearInterval(timer)
    };
}

async function persistAgentJobSuccess(
    store: AgentStateStore,
    execution: Awaited<ReturnType<typeof executeAgentGenerate>>,
    requestId: string,
    ownerId?: string
): Promise<void> {
    try {
        await saveAgentExecutionArtifacts(store, execution, ownerId);
    } catch (error) {
        appLogger.error('保存 Agent job 产物元数据失败。', error);
        await cleanupFailedAgentJob(store, execution, requestId, ownerId);
        return;
    }
    try {
        const applied = await completeAgentExecutionState(store, execution, ownerId);
        if (!applied) {
            // 围栏拒绝写入：记录已经属于接管方或已回收，轮询会读到那份结果。
            appLogger.warn('Agent job 完成状态未写入（归属已失效）。', { requestId });
            // saveArtifacts 走同一道围栏时也被静默拒绝过，清掉没入库的文件。
            try {
                await deleteUncommittedAgentExecutionFiles(store, execution);
            } catch (cleanupError) {
                appLogger.error('清理未入库的 Agent job 产物文件失败。', cleanupError);
            }
        }
    } catch (error) {
        appLogger.error('保存 Agent job 完成状态失败。', error);
        await failAgentJob(store, requestId, createCompletionPersistenceError(), ownerId);
    }
}

async function cleanupFailedAgentJob(
    store: AgentStateStore,
    execution: Awaited<ReturnType<typeof executeAgentGenerate>>,
    requestId: string,
    ownerId?: string
): Promise<void> {
    // 用「未入库产物」清理：只删没有入库记录引用的文件，删文件失败时自动排重试。
    // 清理出错不能挡住后面的失败状态写入。
    try {
        await deleteUncommittedAgentExecutionFiles(store, execution);
    } catch (cleanupError) {
        appLogger.error('Agent job 产物元数据保存失败后清理文件失败。', cleanupError);
    }
    // 必须带 ownerId：租约可能已被新执行接管，无条件 failRequest 会把别人的 running 改成 failed。
    await failAgentJob(store, requestId, createArtifactPersistenceError(), ownerId);
}

async function failAgentJob(
    store: AgentStateStore,
    requestId: string,
    error: unknown,
    ownerId?: string
): Promise<void> {
    try {
        await store.failRequest({
            requestId,
            error: errorToAgentErrorBody(error, requestId),
            ...(ownerId ? { ownerId } : {})
        });
    } catch (storeError) {
        appLogger.error('保存 Agent job 失败状态失败。', storeError);
    }
}

function isExpiredJobRecord(record: AgentRequestRecord, now: Date): boolean {
    return new Date(record.expiresAt).getTime() <= now.getTime();
}

function summarizeJobError(errorBody: AgentErrorBody) {
    const error = toTerminalJobError(errorBody);
    return {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.details ? { details: error.details } : {}),
        ...(error.upstream_status !== undefined ? { upstream_status: error.upstream_status } : {}),
        ...(error.diagnostics ? { diagnostics: error.diagnostics } : {})
    };
}

function toTerminalJobErrorBody(errorBody: AgentErrorBody): AgentErrorBody {
    return toTerminalAgentErrorBody(errorBody);
}

function toTerminalJobError(errorBody: AgentErrorBody): AgentErrorBody['error'] {
    return toTerminalAgentErrorBody(errorBody).error;
}
