import {
    discardArtifactFiles,
    isArtifactFilepathAllowed,
    moveArtifactFilesForDeletion,
    restoreArtifactFiles
} from './agent-file-utils';
import {
    addMilliseconds,
    addSeconds,
    buildRecoveredResponse,
    computeRetryAfterSeconds,
    createRequestId,
    isoDate,
    createLeaseOwnerId,
    ownsRequestLease,
    type AgentArtifactRecord,
    type AgentRequestRecord,
    type AgentStateStore,
    type BeginAgentRequestInput,
    type BeginAgentRequestResult,
    type CompleteAgentRequestInput,
    type FailAgentRequestInput,
    type ReleaseAgentRequestInput,
    terminalExpiryIso
} from './agent-state-store';
import type {
    FeedbackDeleteOptions,
    FeedbackRecord,
    FeedbackStateStore,
    FeedbackTarget,
    FeedbackTargetType
} from './feedback-store';
import type { ImageShareRecord, ImageShareStateStore } from './share-store';
import crypto from 'crypto';

type RecoveryEvent = {
    id: string;
    eventType: string;
    details: unknown;
    createdAt: string;
};

export class MemoryAgentStateStore implements AgentStateStore, ImageShareStateStore, FeedbackStateStore {
    private readonly requestsByIdempotencyKey = new Map<string, AgentRequestRecord>();
    private readonly artifactsById = new Map<string, AgentArtifactRecord>();
    private readonly sharesByToken = new Map<string, ImageShareRecord>();
    private readonly feedbackByTarget = new Map<string, FeedbackRecord>();
    private readonly recoveryEvents: RecoveryEvent[] = [];

    async init(): Promise<void> {}

    async recoverExpiredRequests(now = new Date()): Promise<number> {
        const nowIso = isoDate(now);
        const expired = [...this.requestsByIdempotencyKey.values()].filter(
            (record) => record.status === 'running' && record.lockedUntil !== undefined && record.lockedUntil < nowIso
        );
        for (const record of expired) {
            const artifacts = this.listArtifactsForRequestSync(record.requestId);
            // 回收出的终态要从当前时刻重新计算回放窗口（跑赢 TTL 的任务否则一落地
            // 就按过期处理）；同时清掉旧执行的租约归属，避免它回来继续写产物。
            const expiry = terminalExpiryIso({ now, createdAt: record.createdAt, expiresAt: record.expiresAt });
            if (artifacts.length > 0) {
                this.replaceRequest(record.idempotencyKey, {
                    ...record,
                    status: 'succeeded',
                    responseJson: buildRecoveredResponse(record, artifacts),
                    errorJson: undefined,
                    lockedUntil: undefined,
                    leaseOwner: undefined,
                    updatedAt: nowIso,
                    expiresAt: expiry
                });
            } else if (record.errorJson) {
                this.replaceRequest(record.idempotencyKey, {
                    ...record,
                    status: 'failed',
                    lockedUntil: undefined,
                    leaseOwner: undefined,
                    updatedAt: nowIso,
                    expiresAt: expiry
                });
            } else {
                this.replaceRequest(record.idempotencyKey, {
                    ...record,
                    status: 'orphaned',
                    lockedUntil: undefined,
                    leaseOwner: undefined,
                    updatedAt: nowIso
                });
            }
        }
        if (expired.length > 0) {
            this.recoveryEvents.push({
                id: crypto.randomUUID(),
                eventType: 'expired_running_requests',
                details: { count: expired.length },
                createdAt: nowIso
            });
        }
        return expired.length;
    }

    async purgeExpiredRequests(now = new Date()): Promise<number> {
        const nowIso = isoDate(now);
        const expired = [...this.requestsByIdempotencyKey.values()].filter(
            (record) =>
                record.expiresAt < nowIso &&
                (record.status === 'succeeded' || record.status === 'failed' || record.status === 'orphaned')
        );
        const artifactFilepaths = [
            ...new Set(
                expired
                    .flatMap((record) => this.listArtifactsForRequestSync(record.requestId))
                    .map((artifact) => artifact.filepath)
                    .filter((filepath): filepath is string => isArtifactFilepathAllowed(filepath))
            )
        ];
        const movedFiles = await moveArtifactFilesForDeletion(artifactFilepaths);
        try {
            for (const record of expired) {
                for (const artifact of this.listArtifactsForRequestSync(record.requestId)) {
                    this.artifactsById.delete(artifact.id);
                    this.feedbackByTarget.delete(feedbackKey('agent_artifact', artifact.id));
                }
                this.requestsByIdempotencyKey.delete(record.idempotencyKey);
                this.feedbackByTarget.delete(feedbackKey('agent_request', record.requestId));
            }
        } catch (error) {
            await restoreArtifactFiles(movedFiles);
            throw error;
        }
        await discardArtifactFiles(movedFiles);
        // recovery 事件只有写入没有清理，长期运行会单调增长；保留 30 天。
        const recoveryCutoff = isoDate(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000));
        for (let index = this.recoveryEvents.length - 1; index >= 0; index -= 1) {
            if (this.recoveryEvents[index].createdAt < recoveryCutoff) this.recoveryEvents.splice(index, 1);
        }
        return expired.length;
    }

    async beginRequest(input: BeginAgentRequestInput): Promise<BeginAgentRequestResult> {
        const now = input.now ?? new Date();
        const nowIso = isoDate(now);
        const lockedUntil = isoDate(addMilliseconds(now, input.leaseMs));
        const expiresAt = isoDate(addSeconds(now, input.ttlSeconds));
        const existing = this.requestsByIdempotencyKey.get(input.idempotencyKey);
        if (!existing) {
            const record: AgentRequestRecord = {
                requestId: createRequestId(),
                idempotencyKey: input.idempotencyKey,
                requestHash: input.requestHash,
                mode: input.mode,
                status: 'running',
                requestJson: input.requestJson,
                lockedUntil,
                leaseOwner: createLeaseOwnerId(),
                createdAt: nowIso,
                updatedAt: nowIso,
                expiresAt
            };
            this.replaceRequest(input.idempotencyKey, record);
            return { type: 'acquired', record };
        }

        if (existing.requestHash !== input.requestHash) {
            return { type: 'conflict', record: existing, reason: 'hash_mismatch' };
        }
        // 过期记录不能再当 replay（提交路径必须与读路径的过期语义一致）；
        // 只拦终态，running/pending 走下面的租约/接管逻辑。
        const expired = Boolean(existing.expiresAt) && existing.expiresAt <= nowIso;
        if (existing.status === 'succeeded' && existing.responseJson) {
            if (expired) return { type: 'conflict', record: existing, reason: 'expired' };
            return { type: 'replay', record: existing, response: existing.responseJson };
        }
        if (existing.status === 'failed' && existing.errorJson) {
            if (expired) return { type: 'conflict', record: existing, reason: 'expired' };
            return { type: 'failed', record: existing, error: existing.errorJson };
        }
        if (
            (existing.status === 'running' || existing.status === 'pending') &&
            existing.lockedUntil &&
            existing.lockedUntil > nowIso
        ) {
            return {
                type: 'in_progress',
                record: existing,
                retryAfterSeconds: computeRetryAfterSeconds(existing.lockedUntil, now)
            };
        }

        const reacquired = {
            ...existing,
            status: 'running' as const,
            lockedUntil,
            // 新所有者：旧执行方之后的续约会因此失败并自行退出。
            leaseOwner: createLeaseOwnerId(),
            updatedAt: nowIso,
            expiresAt
        };
        this.replaceRequest(input.idempotencyKey, reacquired);
        return { type: 'acquired', record: reacquired };
    }

    async refreshRequestLease(input: {
        requestId: string;
        leaseMs: number;
        ownerId?: string;
        now?: Date;
    }): Promise<boolean> {
        const now = input.now ?? new Date();
        const nowIso = isoDate(now);
        const lockedUntil = isoDate(addMilliseconds(now, input.leaseMs));
        let refreshed = false;
        this.updateRequestById(input.requestId, (record) => {
            if (record.status !== 'running' && record.status !== 'pending') return record;
            if (!ownsRequestLease(record, input.ownerId)) return record;
            refreshed = true;
            return {
                ...record,
                // 迁移前的记录没有 owner，第一次续约就把它归给当前持有方。
                leaseOwner: record.leaseOwner ?? input.ownerId,
                lockedUntil,
                updatedAt: nowIso
            };
        });
        return refreshed;
    }

    async saveArtifacts(artifacts: AgentArtifactRecord[], ownerId?: string): Promise<void> {
        if (artifacts.length === 0) return;
        if (ownerId) {
            // 逐条校验归属：只查第一条的话，跨请求拼进来的其余产物会绕过租约检查。
            for (const artifact of artifacts) {
                const record = [...this.requestsByIdempotencyKey.values()].find(
                    (candidate) => candidate.requestId === artifact.requestId
                );
                // 调用方已经出局或记录已被回收成终态时，不再往里写产物。
                if (record && record.status !== 'running' && record.status !== 'pending') return;
                if (record && record.leaseOwner && record.leaseOwner !== ownerId) return;
            }
        }
        this.insertArtifacts(artifacts);
    }

    async completeRequest(input: CompleteAgentRequestInput): Promise<boolean> {
        const now = input.now ?? new Date();
        const nowIso = isoDate(now);
        // 同步取记录并立刻判断/写入，中间不 await：否则检查与更新之间
        // 其它异步调用（回收、另一执行）可以插入并改掉归属或状态。
        const current = [...this.requestsByIdempotencyKey.values()].find(
            (record) => record.requestId === input.requestId
        );
        // 归属围栏必须是严格相等：回收会清空 lease_owner 并把带产物的记录恢复成
        // succeeded，若这里允许 owner 为空，迟到的旧执行就能把已恢复的结果覆盖掉。
        if (!current) return false;
        if (input.ownerId && current.leaseOwner !== input.ownerId) return false;
        // 终态吸收：failed/orphaned 不能被完成路径改写成 succeeded（与 failRequest 对称）。
        if (current.status !== 'running' && current.status !== 'pending' && current.status !== 'succeeded')
            return false;
        this.insertArtifacts(input.artifacts);
        this.updateRequestById(input.requestId, (record) => ({
            ...record,
            status: 'succeeded',
            responseJson: input.response,
            errorJson: undefined,
            lockedUntil: undefined,
            updatedAt: nowIso,
            // 跑赢 TTL 的长任务：完成时把回放窗口从完成时刻重新起算。
            expiresAt: terminalExpiryIso({ now, createdAt: record.createdAt, expiresAt: record.expiresAt })
        }));
        return true;
    }

    async failRequest(input: FailAgentRequestInput): Promise<void> {
        const now = input.now ?? new Date();
        const nowIso = isoDate(now);
        const current = await this.getRequest(input.requestId);
        if (!current || !ownsRequestLease(current, input.ownerId)) return;
        // 终态围栏：只有仍在执行中的记录能被改写成失败（或显式释放已成功结果）。
        // 回收会清掉 lease_owner，若这里只判「已成功」而不判状态，迟到的旧执行
        // 会把 orphaned / failed 记录再改一遍，覆盖掉别人的状态。
        const allowed = input.releaseSucceededResult
            ? current.status === 'running' || current.status === 'pending' || current.status === 'succeeded'
            : current.status === 'running' || current.status === 'pending';
        if (!allowed) return;
        this.updateRequestById(input.requestId, (record) => ({
            ...record,
            status: 'failed',
            responseJson: undefined,
            errorJson: input.error,
            lockedUntil: undefined,
            updatedAt: nowIso,
            expiresAt: terminalExpiryIso({ now, createdAt: record.createdAt, expiresAt: record.expiresAt })
        }));
    }

    async releaseRequest(input: ReleaseAgentRequestInput): Promise<void> {
        const record = await this.getRequest(input.requestId);
        if (!record) return;
        // 已完成的结果不能释放：那会把一次真实成功抹掉。
        if (record.status === 'succeeded') return;
        // 已经被别人接管的记录不能由旧执行方删掉。
        if (!ownsRequestLease(record, input.ownerId)) return;
        for (const artifact of this.listArtifactsForRequestSync(record.requestId)) {
            this.artifactsById.delete(artifact.id);
            this.feedbackByTarget.delete(feedbackKey('agent_artifact', artifact.id));
        }
        this.requestsByIdempotencyKey.delete(record.idempotencyKey);
        this.feedbackByTarget.delete(feedbackKey('agent_request', record.requestId));
    }

    async getRequest(requestId: string): Promise<AgentRequestRecord | undefined> {
        return [...this.requestsByIdempotencyKey.values()].find((record) => record.requestId === requestId);
    }

    async getRequestByIdempotencyKey(idempotencyKey: string): Promise<AgentRequestRecord | undefined> {
        return this.requestsByIdempotencyKey.get(idempotencyKey);
    }

    async getArtifact(id: string): Promise<AgentArtifactRecord | undefined> {
        return this.artifactsById.get(id);
    }

    async listArtifactsForRequest(requestId: string): Promise<AgentArtifactRecord[]> {
        return this.listArtifactsForRequestSync(requestId);
    }

    async hasArtifactFilepath(filepath: string): Promise<boolean> {
        for (const artifact of this.artifactsById.values()) {
            if (artifact.filepath === filepath) return true;
        }
        return false;
    }

    async listArtifactFilepaths(): Promise<string[]> {
        return [...new Set([...this.artifactsById.values()].map((artifact) => artifact.filepath))].sort();
    }

    async deleteArtifact(id: string): Promise<boolean> {
        const deleted = this.artifactsById.delete(id);
        if (deleted) this.feedbackByTarget.delete(feedbackKey('agent_artifact', id));
        return deleted;
    }

    async upsertFeedback(record: FeedbackRecord): Promise<void> {
        const existing = await this.readFeedback(record.targetType, record.targetId);
        if (existing && existing.updatedAt > record.updatedAt) return;
        this.feedbackByTarget.set(feedbackKey(record.targetType, record.targetId), withoutUndefined(record));
    }

    async upsertFeedbackBatch(records: FeedbackRecord[]): Promise<void> {
        for (const record of records) {
            await this.upsertFeedback(record);
        }
    }

    async readFeedback(targetType: FeedbackTargetType, targetId: string): Promise<FeedbackRecord | undefined> {
        return this.feedbackByTarget.get(feedbackKey(targetType, targetId));
    }

    async listFeedbackByTargets(targets: FeedbackTarget[]): Promise<FeedbackRecord[]> {
        return targets
            .map((target) => this.feedbackByTarget.get(feedbackKey(target.targetType, target.targetId)))
            .filter((record): record is FeedbackRecord => record !== undefined);
    }

    async deleteFeedbackByTargets(targets: FeedbackTarget[], options: FeedbackDeleteOptions = {}): Promise<number> {
        let deleted = 0;
        for (const target of targets) {
            const key = feedbackKey(target.targetType, target.targetId);
            const existing = this.feedbackByTarget.get(key);
            if (!existing || (options.deletedAt && existing.updatedAt > options.deletedAt)) continue;
            if (this.feedbackByTarget.delete(key)) {
                deleted += 1;
            }
        }
        return deleted;
    }

    async createImageShareRecord(record: ImageShareRecord): Promise<void> {
        validateImageShareAccessCodeMetadata(record);
        if (this.sharesByToken.has(record.token)) {
            throw new Error('UNIQUE constraint failed: image_shares.token');
        }
        const filenameOwner = [...this.sharesByToken.values()].find(
            (existing) => existing.contentFilename === record.contentFilename
        );
        if (filenameOwner) {
            throw new Error('UNIQUE constraint failed: image_shares.content_filename');
        }
        this.sharesByToken.set(record.token, withoutUndefined(record));
    }

    async readImageShareRecord(token: string): Promise<ImageShareRecord | undefined> {
        return this.sharesByToken.get(token);
    }

    async deleteExpiredImageShareRecords(nowIso: string): Promise<ImageShareRecord[]> {
        const expired = [...this.sharesByToken.values()].filter(
            (record) => record.expiresAt !== undefined && record.expiresAt < nowIso
        );
        for (const record of expired) {
            this.sharesByToken.delete(record.token);
        }
        return expired;
    }

    async listImageShareRecords(): Promise<ImageShareRecord[]> {
        return [...this.sharesByToken.values()];
    }

    private insertArtifacts(artifacts: AgentArtifactRecord[]): void {
        for (const artifact of artifacts) {
            if (!this.hasRequestId(artifact.requestId)) {
                throw new Error('FOREIGN KEY constraint failed: agent_artifacts.request_id');
            }
            const existing = this.artifactsById.get(artifact.id);
            if (existing && !sameArtifactRecord(existing, artifact)) {
                throw new Error('artifact metadata conflict');
            }
            const filenameOwner = [...this.artifactsById.values()].find(
                (existing) => existing.filename === artifact.filename && existing.id !== artifact.id
            );
            if (filenameOwner) {
                throw new Error(`UNIQUE constraint failed: agent_artifacts.filename`);
            }
        }
        for (const artifact of artifacts) {
            this.artifactsById.set(artifact.id, artifact);
        }
    }

    private listArtifactsForRequestSync(requestId: string): AgentArtifactRecord[] {
        return [...this.artifactsById.values()]
            .filter((artifact) => artifact.requestId === requestId)
            .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    }

    private replaceRequest(idempotencyKey: string, record: AgentRequestRecord): void {
        this.requestsByIdempotencyKey.set(idempotencyKey, withoutUndefined(record));
    }

    private hasRequestId(requestId: string): boolean {
        return [...this.requestsByIdempotencyKey.values()].some((record) => record.requestId === requestId);
    }

    private updateRequestById(requestId: string, update: (record: AgentRequestRecord) => AgentRequestRecord): void {
        const record = [...this.requestsByIdempotencyKey.values()].find((item) => item.requestId === requestId);
        if (!record) return;
        this.replaceRequest(record.idempotencyKey, update(record));
    }
}

function withoutUndefined<T extends object>(record: T): T {
    return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;
}

function sameArtifactRecord(left: AgentArtifactRecord, right: AgentArtifactRecord): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function feedbackKey(targetType: FeedbackTargetType, targetId: string): string {
    return `${targetType}:${targetId}`;
}

function validateImageShareAccessCodeMetadata(record: ImageShareRecord): void {
    const hasAccessCodeSalt = record.accessCodeSalt !== undefined;
    const hasAccessCodeHash = record.accessCodeHash !== undefined;
    const isValid = record.accessCodeRequired
        ? hasAccessCodeSalt && hasAccessCodeHash
        : !hasAccessCodeSalt && !hasAccessCodeHash;
    if (!isValid) {
        throw new Error('CHECK constraint failed: image_shares.access_code_metadata');
    }
}
