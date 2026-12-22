import {
    readAgentRecoveryIntervalMs,
    readAgentStateBackend,
    readAgentSqlitePath,
    type AgentStateBackend
} from './agent-api-contracts';
import { cleanupPendingAgentArtifacts } from './agent-artifact-journal';
import { MemoryAgentStateStore } from './agent-state-memory';
import { PostgresAgentStateStore } from './agent-state-postgres';
import { SqliteAgentStateStore } from './agent-state-sqlite';
import type { AgentStateStore } from './agent-state-store';
import { appLogger } from './app-logger';
import { purgeExpiredImageSharesForStore } from './share-store';
import { readFileSync } from 'fs';
import path from 'path';

type CachedStore = {
    backend: AgentStateBackend;
    key: string;
    store: AgentStateStore;
    initPromise: Promise<void>;
    closePromise?: Promise<void>;
    disposePromise?: Promise<void>;
    disposing?: boolean;
    lastRecoveryAtMs?: number;
    recoveryPromise?: Promise<number>;
    startupRecoveryPromise?: Promise<number>;
    /** 就绪检查等启动恢复超时过：后续请求不再逐个重等一遍。 */
    startupWaitTimedOut?: boolean;
    /** 关闭流程等启动恢复超时放弃：恢复任务要立刻收手，别再碰 store。 */
    startupAbandoned?: boolean;
};

let cachedStore: CachedStore | undefined;
let storeFactoryForTests:
    ((backend: AgentStateBackend, key: string, env: Record<string, string | undefined>) => AgentStateStore) | undefined;

function cacheAgentStateStore(backend: AgentStateBackend, key: string, store: AgentStateStore): CachedStore {
    const cached: CachedStore = { backend, key, store, initPromise: Promise.resolve() };
    cachedStore = cached;
    cached.initPromise = startStoreInitialization(store).catch(async (error) => {
        if (cachedStore === cached) cachedStore = undefined;
        try {
            await closeCachedStore(cached);
        } catch (closeError) {
            throw new AggregateError([error, closeError], 'Agent state store initialization and cleanup failed.');
        }
        throw error;
    });
    return cached;
}

function startStoreInitialization(store: AgentStateStore): Promise<void> {
    try {
        return Promise.resolve(store.init());
    } catch (error) {
        return Promise.reject(error);
    }
}

function closeCachedStore(cached: CachedStore): Promise<void> {
    if (!cached.closePromise) {
        cached.closePromise = Promise.resolve().then(async () => {
            await cached.store.close?.();
        });
    }
    return cached.closePromise;
}

async function disposeCachedStore(cached: CachedStore): Promise<void> {
    if (!cached.disposePromise) {
        cached.disposing = true;
        cached.disposePromise = (async () => {
            try {
                await cached.initPromise;
            } catch {
                // Initialization failure already attempts cleanup before rejecting.
            }
            try {
                await cached.recoveryPromise;
            } catch {
                // Recovery errors are owned by the request that started recovery.
            }
            // 关闭流程也等启动恢复，但要有上限：恢复卡住时不能把关闭/重置
            // 一起挂死，否则进程退不出去、测试 afterEach 也会卡住。
            if (cached.startupRecoveryPromise) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const settled = await Promise.race([
                    cached.startupRecoveryPromise.then(
                        () => true,
                        () => true
                    ),
                    new Promise<boolean>((resolve) => {
                        timer = setTimeout(() => resolve(false), startupRecoveryWaitMs);
                        timer.unref?.();
                    })
                ]);
                if (timer) clearTimeout(timer);
                if (!settled) {
                    // 关闭等不到恢复结束：通知恢复任务停手，避免继续拿已关闭的 store。
                    cached.startupAbandoned = true;
                }
            }
            await closeCachedStore(cached);
        })();
    }
    await cached.disposePromise;
}

function readEnvValue(env: Record<string, string | undefined>, fieldName: string): string | undefined {
    const value = env[fieldName]?.trim();
    return value ? value : undefined;
}

function readEnvSecret(
    env: Record<string, string | undefined>,
    fieldName: string,
    fileFieldName: string
): string | undefined {
    const directValue = readEnvValue(env, fieldName);
    if (directValue) return directValue;
    const filePath = readEnvValue(env, fileFieldName);
    if (!filePath) return undefined;
    return readFileSync(filePath, 'utf8').trim() || undefined;
}

export function readAgentDatabaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
    const configuredUrl = readEnvValue(env, 'AGENT_DATABASE_URL');
    if (configuredUrl) return configuredUrl;

    const password = readEnvSecret(env, 'AGENT_DB_PASSWORD', 'AGENT_DB_PASSWORD_FILE');
    if (!password) return undefined;

    const host = readEnvValue(env, 'AGENT_DB_HOST') || 'localhost';
    const port = readEnvValue(env, 'AGENT_DB_PORT') || '5432';
    const database = readEnvValue(env, 'AGENT_DB_NAME') || 'gpt_image_playground';
    const user = readEnvValue(env, 'AGENT_DB_USER') || 'gpt_image';
    return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

export async function resetAgentStateStoreForTests(): Promise<void> {
    const cached = cachedStore;
    cachedStore = undefined;
    if (cached) await disposeCachedStore(cached);
}

export function setAgentStateStoreFactoryForTests(
    factory:
        | ((backend: AgentStateBackend, key: string, env: Record<string, string | undefined>) => AgentStateStore)
        | undefined
): void {
    storeFactoryForTests = factory;
}

function getCachedAgentStateStore(env: Record<string, string | undefined> = process.env): CachedStore {
    const backend = readAgentStateBackend(env);
    const databaseUrl = backend === 'postgres' ? readAgentDatabaseUrl(env) : undefined;
    const key =
        backend === 'postgres'
            ? databaseUrl || ''
            : backend === 'memory'
              ? 'memory'
              : path.resolve(/* turbopackIgnore: true */ process.cwd(), readAgentSqlitePath(env));
    if (cachedStore) {
        if (cachedStore.backend === backend && cachedStore.key === key) return cachedStore;
        throw new Error(
            'Agent state store configuration cannot change after initialization. Restart the process first.'
        );
    }
    if (storeFactoryForTests) {
        return cacheAgentStateStore(backend, key, storeFactoryForTests(backend, key, env));
    }
    if (backend === 'postgres') {
        if (!databaseUrl) {
            throw new Error('AGENT_STATE_BACKEND=postgres 时必须设置 AGENT_DATABASE_URL 或 AGENT_DB_PASSWORD。');
        }
        return cacheAgentStateStore(backend, key, new PostgresAgentStateStore(databaseUrl));
    }
    if (backend === 'memory') {
        return cacheAgentStateStore(backend, key, new MemoryAgentStateStore());
    }
    return cacheAgentStateStore(backend, key, new SqliteAgentStateStore(key));
}

export function getAgentStateStore(env: Record<string, string | undefined> = process.env): AgentStateStore {
    return getCachedAgentStateStore(env).store;
}

export async function ensureAgentStateStoreReady(
    env: Record<string, string | undefined> = process.env,
    now = new Date()
): Promise<AgentStateStore> {
    const cached = getCachedAgentStateStore(env);
    await cached.initPromise;
    await recoverAgentStateIfDue(cached, env, now);
    return cached.store;
}

export async function recoverAgentStateOnStartup(
    env: Record<string, string | undefined> = process.env
): Promise<number> {
    const cached = getCachedAgentStateStore(env);
    if (!cached.startupRecoveryPromise) {
        cached.startupWaitTimedOut = false;
        cached.startupAbandoned = false;
        cached.startupRecoveryPromise = (async () => {
            await cached.initPromise;
            if (cached.disposing) throw new Error('Agent state store is closing.');
            // 定期恢复可能已经在跑：等它结束再跑启动恢复，避免两轮恢复重叠
            // 同时清理同一批记录和文件。它失败了也继续做启动恢复。
            const ensureNotDisposing = (): void => {
                if (cached.startupAbandoned) throw new Error('Agent state store is closing.');
            };
            if (cached.recoveryPromise) await cached.recoveryPromise.catch(() => undefined);
            ensureNotDisposing();
            const recovered = await cached.store.recoverExpiredRequests();
            ensureNotDisposing();
            await cached.store.purgeExpiredRequests();
            ensureNotDisposing();
            // memory 后端的分享记录不落盘：进程重启后记录全空，孤儿扫描会把
            // .shares/ 里还挂在新进程里的文件当成无主文件清掉。
            await purgeExpiredImageSharesForStore(cached.store, new Date(), {
                purgeOrphanFiles: cached.backend !== 'memory'
            });
            ensureNotDisposing();
            // 落盘后进程退出、产物行还没入库的文件：按状态库比对回收。
            // 用同一个 env：产物目录和记录目录都跟着这个 env 解析。
            await cleanupPendingAgentArtifacts(cached.store, env).catch((error) => {
                appLogger.warn('启动恢复时清理未入库的 Agent 产物文件失败。', error);
            });
            ensureNotDisposing();
            cached.lastRecoveryAtMs = Date.now();
            return recovered;
        })();
    }
    const recoveryPromise = cached.startupRecoveryPromise;
    try {
        return await recoveryPromise;
    } finally {
        if (cached.startupRecoveryPromise === recoveryPromise) cached.startupRecoveryPromise = undefined;
    }
}

const STARTUP_RECOVERY_WAIT_MS = 5_000;
let startupRecoveryWaitMs = STARTUP_RECOVERY_WAIT_MS;

/** 测试用：缩短等待启动恢复的上限，避免用例真的等 5 秒。 */
export function setStartupRecoveryWaitMsForTests(ms: number): void {
    startupRecoveryWaitMs = ms;
}

/** 测试用：恢复默认等待上限。 */
export function resetStartupRecoveryWaitMsForTests(): void {
    startupRecoveryWaitMs = STARTUP_RECOVERY_WAIT_MS;
}

async function recoverAgentStateIfDue(
    cached: CachedStore,
    env: Record<string, string | undefined>,
    now: Date
): Promise<void> {
    if (cached.disposing) {
        throw new Error('Agent state store is closing.');
    }
    const nowMs = now.getTime();
    const intervalMs = readAgentRecoveryIntervalMs(env);
    if (cached.startupRecoveryPromise) {
        // 已经等超时过一次：后面的请求直接放行，不能再逐个重等 5 秒，
        // 否则一个卡住的启动恢复会把每个接口依次拖慢。
        if (cached.startupWaitTimedOut) return;
        // 启动恢复还在进行：等它做完即可，不再另起一轮；它失败就照常
        // 把错误抛给调用方（与定期恢复路径一致），不能静默放行。
        // 但等待要有上限：启动恢复包含全量产物清理，卡住时不能把所有
        // 走 ensure 的接口（含健康检查）一起挂死。
        const startup = cached.startupRecoveryPromise;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
            startup.then(() => false),
            new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(true), startupRecoveryWaitMs);
                timer.unref?.();
            })
        ]);
        if (timer) clearTimeout(timer);
        if (timedOut) {
            cached.startupWaitTimedOut = true;
            appLogger.warn('等待启动恢复超时，先按已就绪继续，恢复仍在后台进行。');
        }
        return;
    }
    if (cached.recoveryPromise) {
        await cached.recoveryPromise;
        return;
    }
    if (cached.lastRecoveryAtMs !== undefined && nowMs - cached.lastRecoveryAtMs < intervalMs) {
        return;
    }
    cached.recoveryPromise = (async () => {
        try {
            await cached.store.recoverExpiredRequests(now);
            await cached.store.purgeExpiredRequests(now);
            // 同上：memory 后端不跑孤儿扫描。
            await purgeExpiredImageSharesForStore(cached.store, now, {
                purgeOrphanFiles: cached.backend !== 'memory'
            });
            // 定期回收：进程中途退出留下的未入库产物文件不会永远等重启。
            await cleanupPendingAgentArtifacts(cached.store, env, now.getTime()).catch((error) => {
                appLogger.warn('定期恢复时清理未入库的 Agent 产物文件失败。', error);
            });
            cached.lastRecoveryAtMs = nowMs;
            return 0;
        } finally {
            cached.recoveryPromise = undefined;
        }
    })();
    await cached.recoveryPromise;
}
