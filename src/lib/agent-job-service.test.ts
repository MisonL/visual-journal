import {
    assertReadableJobRecord,
    buildAgentJobStatusResponse,
    readAgentJobState,
    readJobResult,
    runAgentGenerateJob,
    startAgentJobLeaseHeartbeat
} from './agent-job-service';
import type { AgentStateStore } from './agent-state-store';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function heartbeatStore(refresh: () => Promise<boolean>): { store: AgentStateStore; calls: () => number } {
    let calls = 0;
    const store = {
        refreshRequestLease: async () => {
            calls += 1;
            return refresh();
        }
    } as unknown as AgentStateStore;
    return { store, calls: () => calls };
}

describe('agent job lease heartbeat', () => {
    it('reports a lost lease exactly once', async () => {
        const { store } = heartbeatStore(async () => false);
        let lost = 0;
        const heartbeat = startAgentJobLeaseHeartbeat(store, 'req-1', 200, () => {
            lost += 1;
        });
        try {
            await delay(650);
        } finally {
            heartbeat.stop();
        }
        assert.equal(lost, 1);
    });

    it('stays quiet while the lease keeps refreshing', async () => {
        const { store, calls } = heartbeatStore(async () => true);
        let lost = 0;
        const heartbeat = startAgentJobLeaseHeartbeat(store, 'req-1', 200, () => {
            lost += 1;
        });
        try {
            await delay(450);
        } finally {
            heartbeat.stop();
        }
        assert.equal(lost, 0);
        assert.ok(calls() >= 2, 'heartbeat should have refreshed more than once');
    });

    it('does not treat a storage error as a lost lease', async () => {
        const { store } = heartbeatStore(async () => {
            throw new Error('store unavailable');
        });
        let lost = 0;
        const heartbeat = startAgentJobLeaseHeartbeat(store, 'req-1', 200, () => {
            lost += 1;
        });
        try {
            await delay(450);
        } finally {
            heartbeat.stop();
        }
        // 存储抖一下不等于租约被抢走，否则一次数据库超时就会白白中止一次付费生成。
        assert.equal(lost, 0);
    });

    it('stops refreshing after stop()', async () => {
        const { store, calls } = heartbeatStore(async () => true);
        const heartbeat = startAgentJobLeaseHeartbeat(store, 'req-1', 200);
        await delay(150);
        heartbeat.stop();
        const afterStop = calls();
        await delay(300);
        assert.equal(calls(), afterStop);
    });

    it('rejects a non-positive lease', () => {
        const { store } = heartbeatStore(async () => true);
        assert.throws(() => startAgentJobLeaseHeartbeat(store, 'req-1', 0), /leaseMs/);
    });
});

describe('agent job lease loss', () => {
    it('aborts the upstream call and leaves the record to the new owner', async () => {
        const failed: string[] = [];
        const store = {
            refreshRequestLease: async () => false,
            failRequest: async ({ requestId }: { requestId: string }) => {
                failed.push(requestId);
            }
        } as unknown as AgentStateStore;

        let signalAborted = false;
        const execute = (async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
            // 必须有上限：修复缺失时 abort 永远不会到来，用例不能靠卡死来表达失败。
            await new Promise<void>((resolve) => {
                const deadline = setTimeout(resolve, 3000);
                const timer = setInterval(() => {
                    if (abortSignal?.aborted) {
                        clearInterval(timer);
                        clearTimeout(deadline);
                        signalAborted = true;
                        resolve();
                    }
                }, 20);
            });
            throw new Error('aborted');
        }) as unknown as NonNullable<Parameters<typeof runAgentGenerateJob>[0]['execute']>;

        await runAgentGenerateJob({
            store,
            request: {} as never,
            headers: new Headers(),
            requestId: 'req-lost',
            idempotencyKey: 'idem-lost',
            leaseMs: 200,
            execute
        });

        assert.equal(signalAborted, true, 'the in-flight upstream call must be aborted');
        // 租约已经不在自己手里，写失败状态会覆盖接管方的记录。
        assert.deepEqual(failed, []);
    });

    it('still records a failure when the job fails while holding the lease', async () => {
        const failed: string[] = [];
        const owners: Array<string | undefined> = [];
        const store = {
            refreshRequestLease: async () => true,
            failRequest: async ({ requestId, ownerId }: { requestId: string; ownerId?: string }) => {
                failed.push(requestId);
                owners.push(ownerId);
            }
        } as unknown as AgentStateStore;

        const execute = (async () => {
            throw new Error('upstream exploded');
        }) as unknown as NonNullable<Parameters<typeof runAgentGenerateJob>[0]['execute']>;

        await runAgentGenerateJob({
            store,
            request: {} as never,
            headers: new Headers(),
            requestId: 'req-held',
            idempotencyKey: 'idem-held',
            leaseMs: 200,
            ownerId: 'owner-held',
            execute
        });

        assert.deepEqual(failed, ['req-held']);
        // 失败也带 owner：被接管之后这次写入应该被存储层忽略。
        assert.deepEqual(owners, ['owner-held']);
    });
});

describe('orphaned job mapping', () => {
    // 用真实时钟：assertReadableJobRecord 内部不传 now，会按当前时间判 TTL。
    const now = new Date();
    const record = {
        requestId: 'req-orphan',
        idempotencyKey: 'key-orphan',
        mode: 'generate',
        status: 'orphaned',
        requestHash: 'hash',
        responseJson: null,
        errorJson: null,
        attemptCount: 1,
        leaseOwner: null,
        lockedUntil: null,
        createdAt: '2026-05-14T07:00:00.000Z',
        updatedAt: '2026-05-14T07:30:00.000Z',
        expiresAt: '2030-01-01T00:00:00.000Z'
    };

    it('keeps a running job with an active lease readable even when its TTL passed', () => {
        // 长任务超过 TTL 时，轮询不能收到 410：任务还在跑，完成后结果也要能回放。
        const running = {
            ...record,
            status: 'running',
            lockedUntil: '2026-05-14T08:05:00.000Z',
            expiresAt: '2026-05-14T07:00:00.000Z'
        };
        const now = new Date('2026-05-14T08:00:00.000Z');
        assert.equal(readAgentJobState(running as never, now), 'running');
        // assertReadableJobRecord 用真实当前时间，所以这条夹具按 now 相对真实时间构造。
        const liveNow = Date.now();
        const liveRunning = {
            ...record,
            status: 'running',
            lockedUntil: new Date(liveNow + 5 * 60_000).toISOString(),
            expiresAt: new Date(liveNow - 60_000).toISOString()
        };
        assert.doesNotThrow(() => assertReadableJobRecord(liveRunning as never, 'req-running'));

        const terminal = { ...record, status: 'succeeded', expiresAt: '2026-05-14T07:00:00.000Z' };
        assert.equal(readAgentJobState(terminal as never, now), 'expired');

        // 租约已经丢的 running 不能被 TTL 豁免，否则过期任务会永远停在「运行中」。
        const lostLease = { ...running, lockedUntil: '2026-05-14T07:50:00.000Z' };
        assert.equal(readAgentJobState(lostLease as never, now), 'expired');
        const noLease = { ...running, lockedUntil: null };
        assert.equal(readAgentJobState(noLease as never, now), 'expired');
    });

    it('does not tell the client the job expired when it can be resumed', () => {
        assert.equal(readAgentJobState(record as never, now), 'orphaned');
        assert.doesNotThrow(() => assertReadableJobRecord(record as never, 'req-orphan'));

        const status = buildAgentJobStatusResponse(record as never, { now });
        assert.equal(status.job.state, 'orphaned');
        assert.equal(status.job.error?.code, 'job_orphaned');
        assert.equal(status.job.error?.retryable, true);
    });

    it('serves the result endpoint with a retryable conflict, not a 410', async () => {
        const result = await readJobResult({} as never, record as never);
        // orphaned 走独立的 orphaned_retry 分支：如果被并进 stored_error，
        // 路由层的终态转换会把 retryable 改写成 false，客户端就不敢同键重试了。
        assert.equal(result.type, 'orphaned_retry');
        if (result.type === 'orphaned_retry') {
            assert.equal(typeof result.retryAfterSeconds, 'number');
            assert.ok(result.retryAfterSeconds > 0);
        }
    });
});
