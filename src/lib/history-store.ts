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
// 墓碑按字节预算裁剪（而不是按条数）：多标签页并集或单标签页大量删除时，
// 较早的删除记录不能先被丢掉，否则旧快照会把已删历史写回来。
const HISTORY_TOMBSTONE_MAX_BYTES = 128 * 1024;
// 旧版兼容镜像存的是所有标签页的并集，给更大的预算。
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

function limitTombstoneIds(ids: Record<string, number>, maxBytes: number): Record<string, number> {
    const entries = Object.entries(ids).sort((left, right) => right[1] - left[1]);
    const limited: Record<string, number> = {};
    let bytes = 0;
    for (const [id, at] of entries) {
        bytes += id.length + 24;
        if (bytes > maxBytes) break;
        limited[id] = at;
    }
    return limited;
}

function writeOwnTombstones(tombstones: HistoryTombstones, storage: Pick<Storage, 'getItem' | 'setItem'>): void {
    const cutoff = Date.now() - HISTORY_TOMBSTONE_MAX_AGE_MS;
    const entries = Object.entries(tombstones.ids).filter(([, at]) => at >= cutoff);
    // 按字节预算而不是 500 条裁：单标签页 7 天内删超 500 条时，较早的删除
    // 记录不能先被丢掉，否则别的标签页旧快照会把已删历史写回来。
    const ids = limitTombstoneIds(Object.fromEntries(entries), HISTORY_TOMBSTONE_MAX_BYTES);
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
        // 镜像从所有墓碑 key 合并（不只 fixed + 本次）：旧版标签页只读固定 key
        // 且仍按自己的 500 条上限写回，被它裁掉的删除记录要靠各标签页的墓碑
        // 在下次写入时补回来。
        const union = readHistoryTombstones(storage);
        const fullNext: HistoryTombstones = {
            ids: Object.fromEntries(entries),
            ...(tombstones.clearedAt !== undefined ? { clearedAt: tombstones.clearedAt } : {})
        };
        const mirrored = mergeTombstones(union, fullNext);
        const mirroredIds = limitTombstoneIds(
            Object.fromEntries(Object.entries(mirrored.ids).filter(([, at]) => at >= cutoff)),
            HISTORY_TOMBSTONE_MIRROR_MAX_BYTES
        );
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
    const rawLocal = tombstones ? local.filter((entry) => !isTombstoned(entry, tombstones)) : local;
    const liveStored = tombstones ? stored.filter((entry) => !isTombstoned(entry, tombstones)) : stored;
    const storedById = new Map(
        liveStored
            .filter(
                (entry): entry is HistoryMetadata & { id: string } =>
                    typeof entry.id === 'string' && entry.id.length > 0
            )
            .map((entry) => [entry.id, entry])
    );
    // 同 id 的条目：本页可能只删了其中一张图，库里的那一份是另一个标签页删了
    // 另一张之后写下的。整条用本页覆盖会把对方的删除撤销（写回已被删的文件），
    // 所以图片和反馈按字段调和，其它字段以本页为准。
    const liveLocal = rawLocal
        .map((entry) =>
            reconcileSameIdEntry(entry, typeof entry.id === 'string' ? storedById.get(entry.id) : undefined, 'local')
        )
        .filter((entry): entry is HistoryMetadata => entry !== null);
    // 本页认识哪些 id 用调和前的列表算：调和时整个条目被去掉的（两边各删各的，
    // 图片一张不剩），它不是「本页没见过」，不能当成别的标签页新增又加回来。
    const localIds = new Set(rawLocal.map((entry) => entry.id).filter((id): id is string => typeof id === 'string'));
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

/**
 * 合并别的标签页广播过来的库快照。
 *
 * - 同 id 一律以库为准：别的标签页可能刚改了同一条目的反馈，本页的旧版本
 *   写回去会让两个标签页来回覆盖、反复写库。
 * - 本页独有的条目（库里没有、本页也没见过它落盘）要保留：写盘失败后它们
 *   还只在内存里，丢掉就等于用户刚付过费的图片没了历史引用。
 * - 本页内存里有、库里没有的条目保留：库快照可能比本页刚落盘的那次更旧，
 *   按「本页删了」处理会把刚写好的条目连同它的付费图片一起弄丢。
 * - 别的标签页删掉的条目按墓碑去掉。
 */
export function mergeRemoteHistorySnapshot(
    local: HistoryMetadata[],
    stored: HistoryMetadata[],
    knownIds: ReadonlySet<string>,
    tombstones?: HistoryTombstones
): HistoryMetadata[] {
    const storedIds = new Set(
        stored.map((entry) => entry.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
    );
    const localIds = new Set(
        local.map((entry) => entry.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
    );
    const localById = new Map(
        local
            .filter(
                (entry): entry is HistoryMetadata & { id: string } =>
                    typeof entry.id === 'string' && entry.id.length > 0
            )
            .map((entry) => [entry.id, entry])
    );
    const liveStored = stored
        .filter((entry) => {
            const id = entry.id;
            if (tombstones && isTombstoned(entry, tombstones)) return false;
            if (typeof id !== 'string' || !id) return true;
            // 本页见过它、现在本页内存里没有：这是本页删掉的，不复活。
            if (knownIds.has(id) && !localIds.has(id)) return false;
            return true;
        })
        .map((entry) =>
            reconcileSameIdEntry(entry, typeof entry.id === 'string' ? localById.get(entry.id) : undefined, 'stored')
        )
        .filter((entry): entry is HistoryMetadata => entry !== null);
    const localOnly = local.filter((entry) => {
        const id = entry.id;
        if (typeof id !== 'string' || !id) return false;
        if (storedIds.has(id)) return false;
        // 本页内存里还有、库里没有：不因为「以前见过它落盘」就丢掉。库快照
        // 可能比本页刚落盘的那次更旧，这时按「本页删了」处理会把刚写好的
        // 条目连同它的付费图片一起弄丢。别的标签页删掉的条目有墓碑，按墓碑删。
        return tombstones ? !isTombstoned(entry, tombstones) : true;
    });
    if (localOnly.length === 0) return sortNewestFirst(liveStored);
    return sortNewestFirst(normalizeHistoryEntries([...liveStored, ...localOnly]));
}

/**
 * 同一条目的图片列表按「两边都还有」取交集：一边少的那些是那个标签页删掉的
 * （条目图片只在生成后被删除，不会再追加），两边各删各的时，删掉的图两边都要
 * 消失。用任意一边的列表都会把对方删掉的图又显示出来，而那个文件已经不在了。
 */
function preferRemovedImages(
    localEntry: HistoryMetadata,
    storedEntry: HistoryMetadata
): { keep?: HistoryMetadata['images']; drop?: boolean } | undefined {
    const localImages = localEntry.images ?? [];
    const storedImages = storedEntry.images ?? [];
    // 一边没有图片时不猜：本地可能只是还没拿到图片信息，这时以库为准。
    if (localImages.length === 0 || storedImages.length === 0) return undefined;
    const storedFilenames = new Set(storedImages.map((image) => image.filename));
    // 条目图片只在生成后被删除，不会再追加，所以两边的交集就是「两边都还
    // 剩下的」：哪边删过，交集里就没有它，两边各删各的也各自生效。
    const kept = localImages.filter((image) => storedFilenames.has(image.filename));
    if (kept.length === 0) {
        // 两边各删各的，一张都没剩下：条目已经没有可显示的图片，整个条目去掉。
        return { drop: true };
    }
    if (kept.length === localImages.length && kept.length === storedImages.length) {
        // 两边一样：不用改。
        return undefined;
    }
    return { keep: kept };
}

/**
 * 同一个 id 在两边都有时的逐字段调和：基础版本取 preferredSide（另一侧只
 * 提供更新的反馈和更少的图片），这样两个标签页删除同一批不同图片时，删掉的
 * 图在两边都会消失，而不是被对方的旧列表写回来。
 * 返回 null 表示两边各删各的、图片已经不剩，条目整个去掉。
 */
function reconcileSameIdEntry(
    entry: HistoryMetadata,
    counterpart: HistoryMetadata | undefined,
    base: 'local' | 'stored'
): HistoryMetadata | null {
    if (!counterpart) return entry;
    const localEntry = base === 'local' ? entry : counterpart;
    const storedEntry = base === 'local' ? counterpart : entry;
    const feedback =
        feedbackUpdatedAt(localEntry) > feedbackUpdatedAt(storedEntry)
            ? localEntry.resultFeedback
            : storedEntry.resultFeedback;
    const images = preferRemovedImages(localEntry, storedEntry);
    if (images?.drop) return null;
    return {
        ...entry,
        ...(feedback ? { resultFeedback: feedback } : {}),
        ...(images?.keep ? { images: images.keep } : {})
    };
}

/** 条目反馈的更新时间；没有反馈时按 0 处理。 */
function feedbackUpdatedAt(entry: HistoryMetadata): number {
    const value = entry.resultFeedback?.updatedAt;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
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
