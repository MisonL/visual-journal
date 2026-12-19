import { normalizeHistoryEntries, type HistoryMetadata } from './history-metadata';

/**
 * 历史记录的持久化后端。抽成接口是为了能用假的实现覆盖排序、迁移和裁剪逻辑，
 * 不必依赖真实 IndexedDB。
 */
export interface HistoryStorageBackend {
    readAll(): Promise<HistoryMetadata[]>;
    replaceAll(entries: HistoryMetadata[]): Promise<void>;
    clear(): Promise<void>;
    /**
     * 可选：只删 timestamp <= 时间点 的条目。整库清空用它代替 clear()，
     * 否则清空期间别的标签页刚保存的新条目会被一起抹掉，墓碑也救不回来。
     */
    removeBefore?(timestamp: number): Promise<void>;
    /**
     * 可选：在同一事务里把「本标签页的快照」与「库里当前的行」合并后写回，
     * 返回真正落盘的列表。knownIds 是本标签页上一轮见过的条目 id：
     * 库里有、快照没有、且 knownIds 里也没有的，只能是别的标签页刚写的，
     * 必须保留；在 knownIds 里但快照没有的，是本页主动删掉的，要跟着删。
     */
    mergeWithKnown?(
        entries: HistoryMetadata[],
        knownIds: ReadonlySet<string>,
        tombstones?: HistoryTombstones
    ): Promise<HistoryMetadata[]>;
}

/**
 * 跨标签页删除的墓碑。
 *
 * 只靠 knownIds 只能传播「本页删的」：另一个标签页删了条目 E，本页内存里
 * 还留着 E；本页下一次保存时 merged 会以 local 为主，把 E 又写回去，
 * 等于撤销了别人的删除。墓碑记下被删条目 id（和整库清空的时间点），
 * 合并时把两侧都过一遍。
 */
export type HistoryTombstones = {
    /** 已被删除的条目 id → 删除时间（毫秒）。 */
    ids: Record<string, number>;
    /** 整库清空的时间点：早于它的条目一律视为已删。 */
    clearedAt?: number;
};

export const HISTORY_TOMBSTONE_STORAGE_KEY = 'openaiImageHistoryTombstones';
const HISTORY_TOMBSTONE_KEY_PREFIX = `${HISTORY_TOMBSTONE_STORAGE_KEY}.`;
const HISTORY_TOMBSTONE_MAX_IDS = 500;
// 旧版兼容镜像的字节预算：按 id 条数裁会让多标签页并集里的旧删除记录先被丢掉，
// 所以这里按序列化大小裁，留足远高于单标签页上限的空间。
const HISTORY_TOMBSTONE_MIRROR_MAX_BYTES = 256 * 1024;
// 墓碑只需要覆盖「旧的标签页内存快照」还可能回写的窗口；超过这个年龄的删除
// 记录不再合并，也顺手把对应的 tab key 清掉，避免 localStorage 越积越多。
const HISTORY_TOMBSTONE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// 每个文档实例一个写入身份：sessionStorage 会被 window.open 出来的新上下文原样
// 复制，两个活跃写方共用同一个 key 就又回到读改写丢更新的老问题。
const HISTORY_TOMBSTONE_TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function mergeTombstones(left: HistoryTombstones, right: HistoryTombstones): HistoryTombstones {
    const ids: Record<string, number> = { ...left.ids };
    for (const [id, at] of Object.entries(right.ids)) {
        if (!(id in ids) || at > ids[id]) ids[id] = at;
    }
    const clearedAt =
        left.clearedAt === undefined
            ? right.clearedAt
            : right.clearedAt === undefined
              ? left.clearedAt
              : Math.max(left.clearedAt, right.clearedAt);
    return { ids, ...(clearedAt !== undefined ? { clearedAt } : {}) };
}

function ownTombstoneKey(): string {
    return `${HISTORY_TOMBSTONE_KEY_PREFIX}${HISTORY_TOMBSTONE_TAB_ID}`;
}

function parseTombstoneJson(raw: string | null | undefined): HistoryTombstones {
    if (!raw) return { ids: {} };
    try {
        const parsed = JSON.parse(raw) as { ids?: unknown; clearedAt?: unknown };
        const ids: Record<string, number> = {};
        if (parsed.ids && typeof parsed.ids === 'object' && !Array.isArray(parsed.ids)) {
            for (const [id, at] of Object.entries(parsed.ids as Record<string, unknown>)) {
                if (typeof at === 'number' && Number.isFinite(at)) ids[id] = at;
            }
        }
        const clearedAt =
            typeof parsed.clearedAt === 'number' && Number.isFinite(parsed.clearedAt) ? parsed.clearedAt : undefined;
        return { ids, ...(clearedAt !== undefined ? { clearedAt } : {}) };
    } catch {
        return { ids: {} };
    }
}

function tombstoneStorage():
    (Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'length' | 'key' | 'removeItem'>>) | undefined {
    if (typeof window === 'undefined') return undefined;
    try {
        // 隐私模式/被策略禁用时读 window.localStorage 本身就会抛 SecurityError，
        // 不能让它把历史合并整条链路打挂：没有墓碑就退化为旧行为。
        return window.localStorage ?? undefined;
    } catch {
        return undefined;
    }
}

function listTombstoneKeys(
    storage: Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'length' | 'key' | 'removeItem'>>
): string[] {
    const keys = new Set<string>();
    // 旧版本写的单键，以及本标签页自己的 key。
    keys.add(HISTORY_TOMBSTONE_STORAGE_KEY);
    keys.add(ownTombstoneKey());
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
        for (let index = 0; index < storage.length; index += 1) {
            const key = storage.key(index);
            if (key && key.startsWith(HISTORY_TOMBSTONE_KEY_PREFIX)) keys.add(key);
        }
    }
    return [...keys];
}

export function readHistoryTombstones(storage = tombstoneStorage()): HistoryTombstones {
    if (!storage) return { ids: {} };
    let merged: HistoryTombstones = { ids: {} };
    let latestAt = 0;
    for (const key of listTombstoneKeys(storage)) {
        const parsed = parseTombstoneJson(storage.getItem(key));
        merged = mergeTombstones(merged, parsed);
        for (const at of Object.values(parsed.ids)) latestAt = Math.max(latestAt, at);
        if (parsed.clearedAt !== undefined) latestAt = Math.max(latestAt, parsed.clearedAt);
    }
    const cutoff = Date.now() - HISTORY_TOMBSTONE_MAX_AGE_MS;
    const ids: Record<string, number> = {};
    for (const [id, at] of Object.entries(merged.ids)) {
        if (at >= cutoff) ids[id] = at;
    }
    if (typeof storage.removeItem === 'function' && typeof storage.length === 'number') {
        // 关掉标签页不会有人再来清理它的墓碑：超过保留期就顺手删掉整个 key，
        // 否则每次开标签页都会往 localStorage 里留一份永久残留。
        for (const key of listTombstoneKeys(storage)) {
            if (key === ownTombstoneKey() || !key.startsWith(HISTORY_TOMBSTONE_KEY_PREFIX)) continue;
            const raw = storage.getItem(key);
            const parsed = parseTombstoneJson(raw);
            const newest = Math.max(
                0,
                ...Object.values(parsed.ids),
                parsed.clearedAt === undefined ? 0 : parsed.clearedAt
            );
            if (newest >= cutoff) continue;
            // 比较后再删：读取与删除之间那个写方可能已经补了新墓碑
            // （长期开着的标签页 key 年龄超期、却还在继续写），值变了就不能删。
            if (storage.getItem(key) === raw) storage.removeItem(key);
        }
    }
    return { ids, ...(merged.clearedAt !== undefined ? { clearedAt: merged.clearedAt } : {}) };
}

function writeOwnTombstones(tombstones: HistoryTombstones, storage: Pick<Storage, 'getItem' | 'setItem'>): void {
    const cutoff = Date.now() - HISTORY_TOMBSTONE_MAX_AGE_MS;
    const entries = Object.entries(tombstones.ids).filter(([, at]) => at >= cutoff);
    let ids = Object.fromEntries(entries);
    if (entries.length > HISTORY_TOMBSTONE_MAX_IDS) {
        // 只留最近的若干个，避免 localStorage 被墓碑撑满。
        const kept = entries.sort((left, right) => right[1] - left[1]).slice(0, HISTORY_TOMBSTONE_MAX_IDS);
        ids = Object.fromEntries(kept);
    }
    const next: HistoryTombstones = {
        ids,
        ...(tombstones.clearedAt !== undefined ? { clearedAt: tombstones.clearedAt } : {})
    };
    try {
        // 每个标签页只写自己的 key，读的时候合并所有 key：跨标签页不再有
        // 「两边同时读改写、后写的覆盖先写的」丢更新窗口。
        storage.setItem(ownTombstoneKey(), JSON.stringify(next));
    } catch {
        // 墓碑写不进去只影响跨标签页删除传播，不阻塞历史本身。
    }
    try {
        // 兼容镜像：部署时还开着的旧版标签页只读固定 key，看不到按标签页写的
        // 新墓碑，下一次保存会把已删条目写回来。固定 key 只是镜像，权威数据
        // 始终在按标签页的 key 里，镜像丢更新不影响新版标签页的合并结果。
        const cutoff = Date.now() - HISTORY_TOMBSTONE_MAX_AGE_MS;
        const legacy = parseTombstoneJson(storage.getItem(HISTORY_TOMBSTONE_STORAGE_KEY));
        // 镜像基于未按 500 条裁剪的本次墓碑（仍按保留期过滤）：否则单标签页删
        // 超过 500 条时，旧版标签页在固定 key 里只能看到最新的 500 条。
        const fullNext: HistoryTombstones = {
            ids: Object.fromEntries(entries),
            ...(tombstones.clearedAt !== undefined ? { clearedAt: tombstones.clearedAt } : {})
        };
        const mirrored = mergeTombstones(legacy, fullNext);
        // 镜像要限量：固定 key 存的是所有标签页的并集，不裁剪会一直涨到
        // localStorage 配额，写不进去时墓碑会被静默吞掉。但也不能按本标签页
        // 自己的 500 条上限裁：那样多标签页并集里较旧的删除记录会被丢掉，
        // 旧版标签页下一次保存就会把已删条目写回来。这里按字节预算裁，
        // 保留最新的删除记录，预算远大于单个标签页的上限。
        const mirroredEntries = Object.entries(mirrored.ids)
            .filter(([, at]) => at >= cutoff)
            .sort((left, right) => right[1] - left[1]);
        const mirroredIds: Record<string, number> = {};
        let mirroredBytes = 0;
        for (const [id, at] of mirroredEntries) {
            mirroredBytes += id.length + 24;
            if (mirroredBytes > HISTORY_TOMBSTONE_MIRROR_MAX_BYTES) break;
            mirroredIds[id] = at;
        }
        storage.setItem(
            HISTORY_TOMBSTONE_STORAGE_KEY,
            JSON.stringify({
                ids: mirroredIds,
                ...(mirrored.clearedAt !== undefined ? { clearedAt: mirrored.clearedAt } : {})
            })
        );
    } catch {
        // 镜像写失败只影响旧版标签页。
    }
}

export function recordHistoryDeletedIds(ids: string[], now = Date.now(), storage = tombstoneStorage()): void {
    if (!storage) return;
    const valid = ids.filter((id) => typeof id === 'string' && id.length > 0);
    if (valid.length === 0) return;
    const own = parseTombstoneJson(storage.getItem(ownTombstoneKey()));
    for (const id of valid) own.ids[id] = now;
    writeOwnTombstones(own, storage);
}

export function recordHistoryClearedAt(now = Date.now(), storage = tombstoneStorage()): void {
    if (!storage) return;
    const own = parseTombstoneJson(storage.getItem(ownTombstoneKey()));
    writeOwnTombstones(
        { ids: {}, clearedAt: own.clearedAt === undefined ? now : Math.max(own.clearedAt, now) },
        storage
    );
}

function isTombstoned(entry: HistoryMetadata, tombstones: HistoryTombstones | undefined): boolean {
    if (!tombstones) return false;
    const id = entry.id;
    if (typeof id === 'string' && id && id in tombstones.ids) return true;
    if (tombstones.clearedAt !== undefined && entry.timestamp <= tombstones.clearedAt) return true;
    return false;
}

/** 合并两份历史快照：以 local 为主，保留 stored 里 local 没见过的新条目，丢掉墓碑里的条目。 */
export function mergeHistorySnapshots(
    local: HistoryMetadata[],
    stored: HistoryMetadata[],
    knownIds: ReadonlySet<string>,
    tombstones?: HistoryTombstones
): HistoryMetadata[] {
    const liveLocal = tombstones ? local.filter((entry) => !isTombstoned(entry, tombstones)) : local;
    const liveStored = tombstones ? stored.filter((entry) => !isTombstoned(entry, tombstones)) : stored;
    const localIds = new Set(liveLocal.map((entry) => entry.id).filter((id): id is string => typeof id === 'string'));
    const foreignAdditions = liveStored.filter((entry) => {
        const id = entry.id;
        if (typeof id !== 'string' || !id) return false;
        if (localIds.has(id)) return false;
        // 本页认识它却没再带上 → 是本页删的，不是别的标签页新加的。
        return !knownIds.has(id);
    });
    if (foreignAdditions.length === 0) return liveLocal;
    return sortNewestFirst(normalizeHistoryEntries([...liveLocal, ...foreignAdditions]));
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

export async function clearStoredHistory(backend: HistoryStorageBackend, clearedAt?: number): Promise<void> {
    if (clearedAt !== undefined && backend.removeBefore) {
        await backend.removeBefore(clearedAt);
        return;
    }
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
        where?(index: string): { belowOrEqual(value: number): { delete(): Promise<unknown> } };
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
        mergeWithKnown: (entries, knownIds, tombstones) =>
            runInTransaction(async () => {
                const stored = await table.toArray();
                const merged = mergeHistorySnapshots(
                    normalizeHistoryEntries(entries),
                    stored,
                    knownIds,
                    tombstones ?? readHistoryTombstones()
                );
                await table.clear();
                if (merged.length > 0) await table.bulkPut(merged);
                return merged;
            }),
        clear: () => runInTransaction(() => table.clear()),
        removeBefore: (timestamp) =>
            runInTransaction(async () => {
                if (typeof table.where === 'function') {
                    await table.where('timestamp').belowOrEqual(timestamp).delete();
                    return;
                }
                const stored = await table.toArray();
                const kept = stored.filter(
                    (entry) => typeof entry.timestamp === 'number' && entry.timestamp > timestamp
                );
                await table.clear();
                if (kept.length > 0) await table.bulkPut(kept);
            })
    };
}
