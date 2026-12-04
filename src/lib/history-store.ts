import { normalizeHistoryEntries, type HistoryMetadata } from './history-metadata';

/**
 * 历史记录的持久化后端。抽成接口是为了能用假的实现覆盖排序、迁移和裁剪逻辑，
 * 不必依赖真实 IndexedDB。
 */
export interface HistoryStorageBackend {
    readAll(): Promise<HistoryMetadata[]>;
    replaceAll(entries: HistoryMetadata[]): Promise<void>;
    clear(): Promise<void>;
}

/** 按时间倒序：最新的在最前面，界面和「最近生成」都依赖这个顺序。 */
function sortNewestFirst(entries: HistoryMetadata[]): HistoryMetadata[] {
    return [...entries].sort((left, right) => right.timestamp - left.timestamp);
}

export async function loadStoredHistory(backend: HistoryStorageBackend): Promise<HistoryMetadata[]> {
    const entries = await backend.readAll();
    if (!Array.isArray(entries) || entries.length === 0) return [];
    return sortNewestFirst(normalizeHistoryEntries(entries));
}

export async function saveStoredHistory(backend: HistoryStorageBackend, entries: HistoryMetadata[]): Promise<void> {
    await backend.replaceAll(normalizeHistoryEntries(entries));
}

export async function clearStoredHistory(backend: HistoryStorageBackend): Promise<void> {
    await backend.clear();
}

/**
 * 从 localStorage 迁移历史。返回迁移后的条目；没有可迁移的数据时返回 null。
 * 迁移完把旧 key 删掉，否则下次刷新会拿旧快照把新数据盖回去。
 */
export async function migrateLegacyHistory(
    backend: HistoryStorageBackend,
    legacyEntries: HistoryMetadata[] | null
): Promise<HistoryMetadata[] | null> {
    if (!legacyEntries || legacyEntries.length === 0) return null;
    const existing = await backend.readAll();
    if (Array.isArray(existing) && existing.length > 0) {
        // 已经有 IndexedDB 数据就只补上缺的，不覆盖用户当前看到的顺序。
        const knownIds = new Set(existing.map((entry) => entry.id));
        const incoming = normalizeHistoryEntries(legacyEntries).filter((entry) => !knownIds.has(entry.id));
        if (incoming.length === 0) return null;
        const merged = sortNewestFirst(normalizeHistoryEntries([...existing, ...incoming]));
        await backend.replaceAll(merged);
        return merged;
    }
    const migrated = sortNewestFirst(normalizeHistoryEntries(legacyEntries));
    await backend.replaceAll(migrated);
    return migrated;
}

/**
 * Dexie 实现。替换必须跑在事务里：clear 和 bulkPut 分两次提交的话，
 * 中间配额失败过一次，历史就被清空却写不回去。
 */
export function createDexieHistoryBackend(
    table: {
        toArray(): Promise<HistoryMetadata[]>;
        clear(): Promise<void>;
        bulkPut(items: HistoryMetadata[]): Promise<unknown>;
    },
    runInTransaction: <T>(body: () => Promise<T>) => Promise<T>
): HistoryStorageBackend {
    return {
        readAll: () => table.toArray(),
        replaceAll: (entries) =>
            runInTransaction(async () => {
                await table.clear();
                if (entries.length > 0) await table.bulkPut(entries);
            }),
        clear: () => runInTransaction(() => table.clear())
    };
}
