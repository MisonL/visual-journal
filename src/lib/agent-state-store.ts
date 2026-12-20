import type { AgentImageResponse, AgentImageResponseItem } from './agent-api-contracts';
import type { AgentErrorBody } from './api-error-response';
import crypto from 'crypto';

export type AgentRequestStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'orphaned';

export type AgentRequestRecord = {
    requestId: string;
    idempotencyKey: string;
    requestHash: string;
    mode: 'generate' | 'edit';
    status: AgentRequestStatus;
    requestJson: unknown;
    responseJson?: AgentImageResponse;
    errorJson?: AgentErrorBody;
    lockedUntil?: string;
    /**
     * 当前租约的持有方。同一 idempotency key 被重新接管时会换一个新值，
     * 旧执行方据此判断自己已经出局。
     */
    leaseOwner?: string;
    createdAt: string;
    updatedAt: string;
    expiresAt: string;
};

/**
 * 终态（succeeded/failed）要重置可读窗口：TTL 是「结果能回放多久」，
 * 不是「从创建起算多久」。任务跑得比 TTL 还久时，完成瞬间 expires_at 已经在过去，
 * 状态接口会按 410 报过期、清理扫描接着把用户已付费的结果和产物删掉。
 * 这里用记录自带的窗口长度（expires_at - created_at）从完成时刻重新起算。
 */
/**
 * 窗口长度按 `expires_at - created_at` 推导：重新接管会把 expires_at 重置为
 * 「接管时刻 + TTL」而 created_at 不变，于是这里的窗口可能比配置 TTL 略长
 * （长出的部分就是记录的年龄）。宁可多留一会儿可回放，也不要因为少算
 * 把已经付费的结果判成过期删掉。
 */
export function terminalExpiryIso(input: { now: Date; createdAt: string; expiresAt: string }): string {
    const createdMs = Date.parse(input.createdAt);
    const expiresMs = Date.parse(input.expiresAt);
    const nowMs = input.now.getTime();
    if (!Number.isFinite(expiresMs)) return new Date(nowMs).toISOString();
    const windowMs = Number.isFinite(createdMs) ? Math.max(0, expiresMs - createdMs) : 0;
    return new Date(Math.max(expiresMs, nowMs + windowMs)).toISOString();
}

export type AgentArtifactRecord = {
    id: string;
    requestId: string;
    filename: string;
    filepath: string;
    contentUrl: string;
    metadataUrl: string;
    outputFormat: string;
    mimeType: string;
    sizeBytes: number;
    width: number | null;
    height: number | null;
    model: string;
    promptHash: string;
    createdAt: string;
};

export type BeginAgentRequestResult =
    | { type: 'acquired'; record: AgentRequestRecord }
    | { type: 'replay'; record: AgentRequestRecord; response: AgentImageResponse }
    | { type: 'failed'; record: AgentRequestRecord; error: AgentErrorBody }
    | {
          type: 'conflict';
          record: AgentRequestRecord;
          /** hash_mismatch：同键不同正文；expired：同键记录已过期，需要换新键。 */
          reason?: 'hash_mismatch' | 'expired';
      }
    | { type: 'in_progress'; record: AgentRequestRecord; retryAfterSeconds: number };

export type BeginAgentRequestInput = {
    idempotencyKey: string;
    requestHash: string;
    mode: 'generate' | 'edit';
    requestJson: unknown;
    leaseMs: number;
    ttlSeconds: number;
    now?: Date;
};

export type CompleteAgentRequestInput = {
    requestId: string;
    response: AgentImageResponse;
    artifacts: AgentArtifactRecord[];
    /** 传入后只有租约持有方才能写入，避免被接管后旧执行覆盖结果。 */
    ownerId?: string;
    now?: Date;
};

export type ReleaseAgentRequestInput = {
    requestId: string;
    /** 只有仍处于进行中的记录才会被释放，避免把已完成的结果抹掉。 */
    ownerId?: string;
    now?: Date;
};

export type FailAgentRequestInput = {
    requestId: string;
    error: AgentErrorBody;
    ownerId?: string;
    now?: Date;
    /**
     * 默认不允许把已成功的结果改成失败：执行链路后半段报错时会抹掉一次
     * 真实成功（response_json 被清空，同一个幂等键只能回放失败）。
     * 只有「结果本身已经不存在」这类调用（例如产物被删除）才显式置为 true。
     */
    releaseSucceededResult?: boolean;
};

export type RefreshAgentRequestLeaseInput = {
    requestId: string;
    leaseMs: number;
    /** 只有持有方才能续约；不匹配说明这条 job 已经被别人接管。 */
    ownerId?: string;
    now?: Date;
};

export type AgentStateStore = {
    init(): Promise<void>;
    close?(): Promise<void>;
    recoverExpiredRequests(now?: Date): Promise<number>;
    purgeExpiredRequests(now?: Date): Promise<number>;
    beginRequest(input: BeginAgentRequestInput): Promise<BeginAgentRequestResult>;
    refreshRequestLease(input: RefreshAgentRequestLeaseInput): Promise<boolean>;
    /**
     * 写入产物元数据。传入 ownerId 时先校验当前记录仍归该执行所有：
     * 租约被接管的旧执行不能再往新执行的请求里混写产物行。
     */
    saveArtifacts(artifacts: AgentArtifactRecord[], ownerId?: string): Promise<void>;
    /** 写入成功返回 true；归属围栏/终态围栏拒绝写入返回 false（调用方不能把响应里的产物当已入库）。 */
    completeRequest(input: CompleteAgentRequestInput): Promise<boolean>;
    failRequest(input: FailAgentRequestInput): Promise<void>;
    /**
     * 放弃一条请求记录，让同一个 idempotency key 可以重新发起。
     *
     * 只用于「调用方取消、上游从没给出结果」这种情形：把失败写进记录会让
     * 重试直接回放那个失败，客户端再也拿不到真实结果。
     */
    releaseRequest(input: ReleaseAgentRequestInput): Promise<void>;
    getRequest(requestId: string): Promise<AgentRequestRecord | undefined>;
    getRequestByIdempotencyKey(idempotencyKey: string): Promise<AgentRequestRecord | undefined>;
    getArtifact(id: string): Promise<AgentArtifactRecord | undefined>;
    listArtifactsForRequest(requestId: string): Promise<AgentArtifactRecord[]>;
    listArtifactFilepaths(): Promise<string[]>;
    /**
     * 单个文件路径是否已经入库。删除未入库产物前用一次单文件查询代替
     * 整张清单的读取：待清理记录多的时候不会变成 记录数 x 清单大小。
     * 不提供时调用方退回 listArtifactFilepaths() 全量比对。
     */
    hasArtifactFilepath?(filepath: string): Promise<boolean>;
    deleteArtifact(id: string): Promise<boolean>;
};

export function createRequestId(): string {
    return crypto.randomUUID();
}

export function createLeaseOwnerId(): string {
    return crypto.randomUUID();
}

/**
 * 判断某次执行是否还持有租约。
 *
 * 没有 ownerId 的调用方（旧代码路径）视作放行；记录上没有 leaseOwner 的是
 * 迁移前留下的行，谁拿到谁接管，否则滚动升级期间在跑的 job 会全部被判出局。
 */
export function ownsRequestLease(record: AgentRequestRecord, ownerId?: string): boolean {
    if (!ownerId) return true;
    if (!record.leaseOwner) return true;
    return record.leaseOwner === ownerId;
}

export function createArtifactId(): string {
    return crypto.randomUUID();
}

export function hashAgentPayload(payload: unknown): string {
    return crypto.createHash('sha256').update(stableJsonStringify(payload)).digest('hex');
}

export function hashText(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
}

export function isoDate(value: Date): string {
    return value.toISOString();
}

export function addMilliseconds(value: Date, milliseconds: number): Date {
    return new Date(value.getTime() + milliseconds);
}

export function addSeconds(value: Date, seconds: number): Date {
    return new Date(value.getTime() + seconds * 1000);
}

export function computeRetryAfterSeconds(lockedUntil: string | undefined, now: Date): number {
    if (!lockedUntil) return 5;
    const diffMs = new Date(lockedUntil).getTime() - now.getTime();
    if (!Number.isFinite(diffMs) || diffMs <= 0) return 1;
    return Math.max(1, Math.ceil(diffMs / 1000));
}

export function serializeJson(value: unknown): string {
    return JSON.stringify(value);
}

export function parseJson<T>(value: string | null | undefined): T | undefined {
    if (!value) return undefined;
    return JSON.parse(value) as T;
}

function stableJsonStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(stableJsonStringify).join(',')}]`;
    }
    const objectValue = value as Record<string, unknown>;
    return `{${Object.keys(objectValue)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableJsonStringify(objectValue[key])}`)
        .join(',')}}`;
}

export function artifactRecordToResponseItem(
    record: AgentArtifactRecord,
    includeBase64?: string
): AgentImageResponseItem {
    return {
        id: record.id,
        filename: record.filename,
        content_url: record.contentUrl,
        metadata_url: record.metadataUrl,
        output_format: record.outputFormat,
        mime_type: record.mimeType,
        size_bytes: record.sizeBytes,
        width: record.width,
        height: record.height,
        ...(includeBase64 ? { b64_json: includeBase64 } : {})
    };
}

export function buildRecoveredResponse(
    record: AgentRequestRecord,
    artifacts: AgentArtifactRecord[]
): AgentImageResponse {
    const sortedArtifacts = [...artifacts].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    return {
        request_id: record.requestId,
        idempotency_key: record.idempotencyKey,
        cached: false,
        images: sortedArtifacts.map((artifact) => artifactRecordToResponseItem(artifact)),
        created_at: sortedArtifacts[0]?.createdAt ?? record.updatedAt
    };
}
