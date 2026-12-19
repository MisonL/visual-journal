import type { HistoryMetadata } from './history-metadata';
import {
    clearStoredHistory,
    createDexieHistoryBackend,
    HISTORY_TOMBSTONE_STORAGE_KEY,
    loadStoredHistory,
    mergeHistorySnapshots,
    mergeRemoteHistorySnapshot,
    migrateLegacyHistory,
    recordHistoryClearedAt,
    recordHistoryDeletedIds,
    readHistoryTombstones,
    saveStoredHistory,
    type HistoryStorageBackend
} from './history-store';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function createBackend(initial: HistoryMetadata[] = []): HistoryStorageBackend & { rows: HistoryMetadata[] } {
    const backend = {
        rows: [...initial],
        async readAll() {
            return backend.rows.map((row) => ({ ...row }));
        },
        async replaceAll(entries: HistoryMetadata[]) {
            backend.rows = entries.map((entry) => ({ ...entry }));
        },
        async clear() {
            backend.rows = [];
        }
    };
    return backend;
}

function createEntry(id: string, timestamp: number): HistoryMetadata {
    return {
        id,
        timestamp,
        images: [{ filename: `${id}.png` }],
        durationMs: 1200,
        quality: 'auto',
        background: 'auto',
        moderation: 'auto',
        prompt: `prompt-${id}`,
        mode: 'generate',
        costDetails: null
    };
}

function createTombstoneStorage(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));
    return {
        data,
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
            data.set(key, value);
        },
        removeItem: (key: string) => {
            data.delete(key);
        },
        key: (index: number) => [...data.keys()][index] ?? null,
        get length() {
            return data.size;
        }
    };
}

describe('history store cross-tab tombstones', () => {
    it("merges another tab's deleted ids instead of overwriting them", () => {
        // 两个标签页同时删不同条目：各写各的 key，读取时合并；共享一个 key 时
        // 后写的会把先写的覆盖掉，被删条目会被旧快照写回来。
        const storage = createTombstoneStorage();
        recordHistoryDeletedIds(['local-deleted'], Date.now(), storage);
        storage.setItem(
            `${HISTORY_TOMBSTONE_STORAGE_KEY}.other-tab`,
            JSON.stringify({ ids: { 'other-deleted': Date.now() } })
        );

        const merged = readHistoryTombstones(storage);

        assert.deepEqual(Object.keys(merged.ids).sort(), ['local-deleted', 'other-deleted']);
        // 权威数据写在带标签页前缀的 key 上：共享单键只是给旧版标签页的兼容镜像。
        const ownKeys = [...storage.data.keys()].filter(
            (key) =>
                key.startsWith(`${HISTORY_TOMBSTONE_STORAGE_KEY}.`) &&
                key !== `${HISTORY_TOMBSTONE_STORAGE_KEY}.other-tab`
        );
        assert.equal(ownKeys.length, 1);
        assert.deepEqual(Object.keys(JSON.parse(storage.data.get(ownKeys[0]) as string).ids), ['local-deleted']);
        // 兼容镜像：部署时还开着的旧版标签页只读这个固定 key。
        assert.deepEqual(Object.keys(JSON.parse(storage.data.get(HISTORY_TOMBSTONE_STORAGE_KEY) as string).ids), [
            'local-deleted'
        ]);
    });

    it("keeps another tab's clearedAt when this tab deletes afterwards", () => {
        const now = Date.now();
        const storage = createTombstoneStorage({
            [`${HISTORY_TOMBSTONE_STORAGE_KEY}.other-tab`]: JSON.stringify({ ids: {}, clearedAt: now - 1000 })
        });

        recordHistoryDeletedIds(['later'], now, storage);
        const merged = readHistoryTombstones(storage);

        assert.equal(merged.clearedAt, now - 1000);
        assert.deepEqual(Object.keys(merged.ids), ['later']);
        // 合并后的墓碑要还能挡住旧快照里的条目。
        const mergedHistory = mergeHistorySnapshots(
            [{ ...createEntry('old-entry', now - 2000) }],
            [],
            new Set<string>(),
            merged
        );
        assert.deepEqual(
            mergedHistory.map((entry) => entry.id),
            []
        );
    });

    it('caps the legacy mirror so the shared key cannot grow without bound', () => {
        // 固定 key 存的是所有标签页删除记录的并集：不限量的话多个标签页各写满
        // 500 条就会一直涨到 localStorage 配额，写不进去时墓碑被静默吞掉。
        const data = new Map<string, string>();
        const storage = {
            getItem: (name: string) => data.get(name) ?? null,
            setItem: (name: string, value: string) => {
                data.set(name, value);
            },
            removeItem: (name: string) => {
                data.delete(name);
            },
            key: (index: number) => [...data.keys()][index] ?? null,
            get length() {
                return data.size;
            }
        };

        // 另一个标签页已经在固定 key 里留了 500 条；本标签页再写 600 条。
        // 按字节预算裁而不是按 500 条裁：并集里较旧的删除记录不能先被丢掉，
        // 否则旧版标签页下一次保存会把已删历史写回来。
        const otherIds = Object.fromEntries(
            Array.from({ length: 500 }, (_, index) => [`other-${index}`, Date.now() - 1000])
        );
        storage.setItem(HISTORY_TOMBSTONE_STORAGE_KEY, JSON.stringify({ ids: otherIds }));
        const ids = Array.from({ length: 600 }, (_, index) => `deleted-${index}`);
        recordHistoryDeletedIds(ids, Date.now(), storage);

        const mirrored = JSON.parse(data.get(HISTORY_TOMBSTONE_STORAGE_KEY) as string) as {
            ids: Record<string, number>;
        };
        assert.equal(Object.keys(mirrored.ids).length, 1100);

        // 超过字节预算后会裁剪：保留最新的一半左右，总量有上限。
        const hugeIds = Array.from({ length: 20000 }, (_, index) => `huge-deleted-${String(index).padStart(6, '0')}`);
        recordHistoryDeletedIds(hugeIds, Date.now(), storage);
        const trimmed = JSON.parse(data.get(HISTORY_TOMBSTONE_STORAGE_KEY) as string) as {
            ids: Record<string, number>;
        };
        assert.ok(Object.keys(trimmed.ids).length < 20000);
        assert.ok(data.get(HISTORY_TOMBSTONE_STORAGE_KEY)!.length <= 300 * 1024);
    });

    it('rebuilds the legacy mirror from every per-tab tombstone key', () => {
        // 旧版标签页只读固定 key，并且仍会按它自己的 500 条上限回写固定 key；
        // 被它裁掉的删除记录要在下次写入时从各标签页的墓碑 key 补回来。
        const data = new Map<string, string>();
        const storage = {
            getItem: (name: string) => data.get(name) ?? null,
            setItem: (name: string, value: string) => {
                data.set(name, value);
            },
            removeItem: (name: string) => {
                data.delete(name);
            },
            key: (index: number) => [...data.keys()][index] ?? null,
            get length() {
                return data.size;
            }
        };
        const now = Date.now();
        const otherTabIds = Object.fromEntries(
            Array.from({ length: 600 }, (_, index) => [`other-deleted-${index}`, now - 1000])
        );
        data.set(`${HISTORY_TOMBSTONE_STORAGE_KEY}.other-tab`, JSON.stringify({ ids: otherTabIds }));
        // 旧版标签页把固定 key 裁到 500 条。
        const trimmedLegacy = Object.fromEntries(Object.entries(otherTabIds).slice(0, 500));
        data.set(HISTORY_TOMBSTONE_STORAGE_KEY, JSON.stringify({ ids: trimmedLegacy }));

        recordHistoryDeletedIds(['own-deleted'], now, storage);

        const mirrored = JSON.parse(data.get(HISTORY_TOMBSTONE_STORAGE_KEY) as string) as {
            ids: Record<string, number>;
        };
        assert.equal(mirrored.ids['own-deleted'], now);
        assert.equal(Object.keys(mirrored.ids).length, 601);
    });

    it('does not prune a foreign tombstone key that was rewritten while inspecting', () => {
        // 长期开着的标签页，它的墓碑 key 年龄已超保留期：A 读过判定过期、
        // 正要删除时，B 又往同一个 key 写了新墓碑。删除前必须复查原始值。
        const key = `${HISTORY_TOMBSTONE_STORAGE_KEY}.long-lived-tab`;
        const stale = JSON.stringify({ ids: { 'ancient-id': Date.now() - 30 * 24 * 60 * 60 * 1000 } });
        const rewritten = JSON.stringify({ ids: { 'fresh-delete': Date.now() } });
        const data = new Map<string, string>([[key, stale]]);
        let reads = 0;
        const storage = {
            getItem: (name: string) => {
                if (name !== key) return data.get(name) ?? null;
                reads += 1;
                return reads <= 2 ? stale : rewritten;
            },
            setItem: (name: string, value: string) => {
                data.set(name, value);
            },
            removeItem: (name: string) => {
                data.delete(name);
            },
            key: (index: number) => [...data.keys()][index] ?? null,
            get length() {
                return data.size;
            }
        };

        readHistoryTombstones(storage);

        // 复查发现值已被写方更新，删除必须放弃：key 还在，内容也没被本方覆盖。
        assert.equal(data.has(key), true);
        assert.equal(data.get(key), stale);
    });

    it('drops tombstones older than the retention window', () => {
        const storage = createTombstoneStorage({
            [`${HISTORY_TOMBSTONE_STORAGE_KEY}.ancient-tab`]: JSON.stringify({
                ids: { 'ancient-id': Date.now() - 30 * 24 * 60 * 60 * 1000 }
            })
        });

        const merged = readHistoryTombstones(storage);

        assert.deepEqual(Object.keys(merged.ids), []);
    });
});

describe('history store conditional clear', () => {
    it('keeps entries written by another tab after the clear started', async () => {
        const rows = [createEntry('before-clear', 1000), createEntry('during-clear', 3000)];
        const table = {
            toArray: async () => rows.map((row) => ({ ...row })),
            clear: async () => {
                rows.length = 0;
            },
            bulkPut: async (items: HistoryMetadata[]) => {
                rows.push(...items);
            }
        };
        const backend = createDexieHistoryBackend(table, async (body) => body());

        await clearStoredHistory(backend, 2000);

        // 整库 clear() 会把清空期间别的标签页刚保存的条目一起抹掉，墓碑救不回来。
        assert.deepEqual(
            rows.map((row) => row.id),
            ['during-clear']
        );
    });

    it('uses the timestamp index when the table supports it', async () => {
        const deleted: Array<[string, number]> = [];
        const table = {
            toArray: async () => [],
            clear: async () => {},
            bulkPut: async () => {},
            where: (index: string) => ({
                belowOrEqual: (value: number) => ({
                    delete: async () => {
                        deleted.push([index, value]);
                        return 1;
                    }
                })
            })
        };
        const backend = createDexieHistoryBackend(table, async (body) => body());

        await clearStoredHistory(backend, 1234);

        assert.deepEqual(deleted, [['timestamp', 1234]]);
    });
});

describe('history store', () => {
    it('loads entries newest first regardless of insertion order', async () => {
        const backend = createBackend([
            createEntry('middle', 2000),
            createEntry('newest', 3000),
            createEntry('oldest', 1000)
        ]);

        const loaded = await loadStoredHistory(backend);

        assert.deepEqual(
            loaded.map((entry) => entry.id),
            ['newest', 'middle', 'oldest']
        );
    });

    it('returns an empty list instead of throwing when the table has no rows', async () => {
        assert.deepEqual(await loadStoredHistory(createBackend()), []);
    });

    it('replaces the stored rows rather than appending to them', async () => {
        const backend = createBackend([createEntry('old', 1000)]);

        await saveStoredHistory(backend, [createEntry('fresh', 5000)]);

        assert.deepEqual(
            backend.rows.map((entry) => entry.id),
            ['fresh']
        );
    });

    it('assigns ids to entries that were saved without one', async () => {
        const backend = createBackend();
        const missingId: HistoryMetadata = { ...createEntry('ignored', 1000) };
        delete missingId.id;

        await saveStoredHistory(backend, [missingId]);

        assert.equal(backend.rows.length, 1);
        assert.ok(backend.rows[0].id, '没有 id 的条目要补一个，否则 IndexedDB 主键写不进去');
    });

    it('clears every row', async () => {
        const backend = createBackend([createEntry('a', 1000), createEntry('b', 2000)]);

        await clearStoredHistory(backend);

        assert.deepEqual(backend.rows, []);
    });

    it('migrates legacy localStorage entries once and keeps the newest first', async () => {
        const backend = createBackend();

        const migrated = await migrateLegacyHistory(backend, [
            createEntry('legacy-old', 1000),
            createEntry('legacy-new', 2000)
        ]);

        assert.deepEqual(
            migrated?.map((entry) => entry.id),
            ['legacy-new', 'legacy-old']
        );
        assert.deepEqual(
            backend.rows.map((entry) => entry.id),
            ['legacy-new', 'legacy-old']
        );
    });

    it('does nothing when there is no legacy history to migrate', async () => {
        const backend = createBackend([createEntry('current', 1000)]);

        assert.equal(await migrateLegacyHistory(backend, null), null);
        assert.equal(await migrateLegacyHistory(backend, []), null);
        assert.deepEqual(
            backend.rows.map((entry) => entry.id),
            ['current']
        );
    });

    it('merges legacy entries into existing rows without dropping or duplicating', async () => {
        const backend = createBackend([createEntry('current', 3000), createEntry('shared', 2000)]);

        const migrated = await migrateLegacyHistory(backend, [
            createEntry('shared', 2000),
            createEntry('legacy-only', 1000)
        ]);

        assert.deepEqual(
            migrated?.map((entry) => entry.id),
            ['current', 'shared', 'legacy-only']
        );
        assert.equal(backend.rows.length, 3);
    });

    it('skips the merge when every legacy entry is already stored', async () => {
        const backend = createBackend([createEntry('shared', 2000)]);

        assert.equal(await migrateLegacyHistory(backend, [createEntry('shared', 2000)]), null);
        assert.equal(backend.rows.length, 1);
    });

    it('keeps entries beyond the old 2MB budget so nothing is dropped on load', async () => {
        const backend = createBackend();
        const bulky = Array.from({ length: 40 }, (_, index) => ({
            ...createEntry(`bulky-${index}`, 1000 + index),
            prompt: 'x'.repeat(60000)
        }));

        await saveStoredHistory(backend, bulky);
        const loaded = await loadStoredHistory(backend);

        // 40 x 60KB 已经超过原来 localStorage 的 2MB 预算，迁移后必须一条不少。
        assert.equal(loaded.length, 40);
        assert.ok(JSON.stringify(loaded).length > 2_000_000);
    });

    it('lets read failures surface instead of pretending the history is empty', async () => {
        const failing = createBackend([createEntry('keep-me', 1000)]);
        failing.readAll = async () => {
            throw new Error('indexeddb unavailable');
        };

        // 把读失败当成「没有历史」，孤儿回收就会把用户所有的图删掉。
        await assert.rejects(() => loadStoredHistory(failing), /indexeddb unavailable/);
        await assert.rejects(
            () => migrateLegacyHistory(failing, [createEntry('legacy', 1000)]),
            /indexeddb unavailable/
        );
    });

    it('writes every row inside one transaction so a half-done save cannot empty the table', async () => {
        const calls: string[] = [];
        let insideTransaction = false;
        const table = {
            toArray: async () => [],
            clear: async () => {
                calls.push(`clear:${insideTransaction}`);
            },
            bulkPut: async (items: HistoryMetadata[]) => {
                calls.push(`put:${insideTransaction}:${items.length}`);
            }
        };
        const backend = createDexieHistoryBackend(table, async (body) => {
            insideTransaction = true;
            try {
                return await body();
            } finally {
                insideTransaction = false;
            }
        });

        await backend.replaceAll([createEntry('a', 1), createEntry('b', 2)]);
        await backend.clear();

        // clear 和写回必须在同一个事务里，否则配额失败一次历史就全没了。
        assert.deepEqual(calls, ['clear:true', 'put:true:2', 'clear:true']);
    });

    it("keeps another tab's new entry instead of letting a stale snapshot overwrite it", async () => {
        // 两个标签页同时基于同一份旧历史各自新增：后保存的一方不能把对方的记录抹掉，
        // 否则随后的孤儿回收会把对方刚生成的图片一起删掉。
        const tabA = [createEntry('shared', 1000), createEntry('from-a', 3000)];
        const storedInDb = [createEntry('shared', 1000), createEntry('from-b', 2500)];
        const merged = mergeHistorySnapshots(tabA, storedInDb, new Set(['shared']));

        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['from-a', 'from-b', 'shared']
        );
    });

    it('keeps the images another tab deleted when this tab writes back', () => {
        // 本页删了 a，另一个标签页删了 b：写盘时不能把对方删掉的 b 又写回去。
        const localEntry = createEntry('shared', 1000);
        localEntry.images = [{ filename: 'b.png' }, { filename: 'c.png' }];
        const storedEntry = createEntry('shared', 1000);
        storedEntry.images = [{ filename: 'a.png' }, { filename: 'c.png' }];
        const merged = mergeHistorySnapshots([localEntry], [storedEntry], new Set());
        assert.equal(merged.length, 1);
        assert.deepEqual(merged[0].images, [{ filename: 'c.png' }]);
    });

    it('does not bring back a stored entry that reconciliation removed', () => {
        // 两边各删各的图，本地那条被调和去掉了：库里那条不能当成「别的标签页
        // 新增」又加回来，否则已删的文件又出现在历史里。
        const localEntry = createEntry('shared', 1000);
        localEntry.images = [{ filename: 'b.png' }];
        const storedEntry = createEntry('shared', 1000);
        storedEntry.images = [{ filename: 'a.png' }];
        const merged = mergeHistorySnapshots([localEntry], [storedEntry], new Set());
        assert.deepEqual(merged, []);
    });

    it('still honours a local delete for entries the tab already knew', async () => {
        const merged = mergeHistorySnapshots(
            [createEntry('kept', 3000)],
            [createEntry('kept', 3000), createEntry('deleted-locally', 2000), createEntry('added-elsewhere', 1000)],
            new Set(['kept', 'deleted-locally'])
        );

        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['kept', 'added-elsewhere']
        );
    });

    it('keeps another tab fresh entry when merging a remote snapshot', () => {
        // 别的标签页刚写好的 F：不能因为本页的 knownIds 里出现了它就当成
        // 「本页删的」而丢掉，那会让对方的作品从库里消失。
        const merged = mergeRemoteHistorySnapshot(
            [createEntry('local-only', 1000)],
            [createEntry('from-other-tab', 2000)],
            new Set()
        );
        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['from-other-tab', 'local-only']
        );
    });

    it('keeps local entries that never reached the store', () => {
        // 本页写盘失败，只有内存里有：必须保留，否则付费图片失去历史引用。
        const merged = mergeRemoteHistorySnapshot(
            [createEntry('never-persisted', 1000)],
            [createEntry('stored', 2000)],
            new Set()
        );
        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['stored', 'never-persisted']
        );
    });

    it('does not resurrect entries this tab deleted', () => {
        const merged = mergeRemoteHistorySnapshot(
            [],
            [createEntry('deleted-here', 1000), createEntry('other', 2000)],
            new Set(['deleted-here'])
        );
        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['other']
        );
    });

    it('keeps a local entry that a stale store snapshot no longer has', () => {
        // 库快照可能比本页刚落盘的那次更旧：按「本页删了」处理会把刚写好的
        // 条目连同它的付费图片一起弄丢。别的标签页删掉的条目有墓碑，按墓碑删。
        const merged = mergeRemoteHistorySnapshot(
            [createEntry('just-saved-locally', 1000), createEntry('fresh-local', 1500)],
            [],
            new Set(['just-saved-locally'])
        );
        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['fresh-local', 'just-saved-locally']
        );
    });

    it('prefers the stored version when both sides have the same entry', () => {
        const localEntry = createEntry('same', 1000);
        const storedEntry = createEntry('same', 1000);
        storedEntry.prompt = 'stored-prompt';
        const merged = mergeRemoteHistorySnapshot([localEntry], [storedEntry], new Set());
        assert.equal(merged.length, 1);
        assert.equal(merged[0].prompt, 'stored-prompt');
    });

    it('keeps a newer local feedback over an older stored one', () => {
        const localEntry = createEntry('same', 1000);
        localEntry.resultFeedback = { value: 'usable', updatedAt: 5000 };
        const storedEntry = createEntry('same', 1000);
        storedEntry.resultFeedback = { value: 'needs_revision', updatedAt: 1000 };
        const merged = mergeRemoteHistorySnapshot([localEntry], [storedEntry], new Set());
        assert.equal(merged.length, 1);
        assert.equal(merged[0].resultFeedback?.value, 'usable');
    });

    it('drops the entry when two tabs deleted every image between them', () => {
        // 一个标签页删了 a，另一个标签页删了 b：两边合起来一张都不剩，
        // 留着的条目指向的文件都已经不在了。
        const localEntry = createEntry('same', 1000);
        localEntry.images = [{ filename: 'b.png' }];
        const storedEntry = createEntry('same', 1000);
        storedEntry.images = [{ filename: 'a.png' }];
        const merged = mergeRemoteHistorySnapshot([localEntry], [storedEntry], new Set());
        assert.deepEqual(merged, []);
    });

    it('keeps the local image removal when the store still lists the deleted image', () => {
        const localEntry = createEntry('same', 1000);
        localEntry.images = [{ filename: 'kept.png' }];
        const storedEntry = createEntry('same', 1000);
        storedEntry.images = [{ filename: 'kept.png' }, { filename: 'deleted.png' }];
        const merged = mergeRemoteHistorySnapshot([localEntry], [storedEntry], new Set());
        assert.equal(merged.length, 1);
        assert.deepEqual(merged[0].images, [{ filename: 'kept.png' }]);
    });

    it('keeps only the images both sides still have when two tabs delete different ones', () => {
        // 两个标签页各删了一张：库里还留着对方删掉的那张，本地留着本地删掉的
        // 那张。取任意一边都会把已经删掉的文件又显示出来。
        const localEntry = createEntry('same', 1000);
        localEntry.images = [{ filename: 'b.png' }, { filename: 'c.png' }];
        const storedEntry = createEntry('same', 1000);
        storedEntry.images = [{ filename: 'a.png' }, { filename: 'c.png' }];
        const merged = mergeRemoteHistorySnapshot([localEntry], [storedEntry], new Set());
        assert.equal(merged.length, 1);
        assert.deepEqual(merged[0].images, [{ filename: 'c.png' }]);
    });

    it('takes the stored feedback when it is newer', () => {
        const localEntry = createEntry('same', 1000);
        localEntry.resultFeedback = { value: 'usable', updatedAt: 1000 };
        const storedEntry = createEntry('same', 1000);
        storedEntry.resultFeedback = { value: 'needs_revision', updatedAt: 5000 };
        const merged = mergeRemoteHistorySnapshot([localEntry], [storedEntry], new Set());
        assert.equal(merged.length, 1);
        assert.equal(merged[0].resultFeedback?.value, 'needs_revision');
    });

    it('drops tombstoned entries from the remote snapshot', () => {
        const merged = mergeRemoteHistorySnapshot(
            [],
            [createEntry('deleted-elsewhere', 1000), createEntry('kept', 2000)],
            new Set(),
            { ids: { 'deleted-elsewhere': Date.now() } }
        );
        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['kept']
        );
    });

    it('reads default tombstones only after the transaction has started', async () => {
        const storedRows: HistoryMetadata[] = [createEntry('shared', 1000), createEntry('from-b', 2500)];
        const table = {
            toArray: async () => storedRows.map((row) => ({ ...row })),
            clear: async () => {},
            bulkPut: async () => {}
        };
        let releaseTransaction: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
            releaseTransaction = resolve;
        });
        let runStarted = false;
        const backend = createDexieHistoryBackend(table, async (body) => {
            // 事务真正开始前先等一拍：在这期间另一个标签页记下删除。
            await gate;
            runStarted = true;
            return await body();
        });
        assert.ok(backend.mergeWithKnown);

        const previousWindow = (globalThis as { window?: unknown }).window;
        const data = new Map<string, string>();
        const storage = {
            getItem: (key: string) => data.get(key) ?? null,
            setItem: (key: string, value: string) => {
                data.set(key, value);
            },
            removeItem: (key: string) => {
                data.delete(key);
            },
            key: (index: number) => [...data.keys()][index] ?? null,
            get length() {
                return data.size;
            }
        };
        (globalThis as { window?: unknown }).window = { localStorage: storage };
        try {
            const pending = backend.mergeWithKnown(
                [createEntry('shared', 1000), createEntry('from-a', 3000)],
                new Set(['shared'])
            );
            // 事务还没起步：这时另一个标签页删掉了 from-b。
            recordHistoryDeletedIds(['from-b'], Date.now(), storage);
            releaseTransaction?.();
            const merged = await pending;
            assert.equal(runStarted, true);
            // from-b 被另一个标签页在事务启动前删掉：事务内现读的墓碑必须挡住它，
            // 不能按进事务前的旧快照把它写回。
            assert.deepEqual(
                merged.map((entry) => entry.id),
                ['shared', 'from-a']
            );
        } finally {
            (globalThis as { window?: unknown }).window = previousWindow;
        }
    });

    it('reads tombstones at merge time instead of a pre-read snapshot', async () => {
        // page 侧不能先读墓碑再进事务：读到进事务之间别的标签页记下的删除会被旧快照盖回去。
        const rows: HistoryMetadata[] = [createEntry('shared', 1000), createEntry('from-b', 2500)];
        let rowsSnapshot: HistoryMetadata[] = [];
        const table = {
            toArray: async () => {
                rowsSnapshot = rows.map((row) => ({ ...row }));
                return rowsSnapshot;
            },
            clear: async () => {},
            bulkPut: async () => {}
        };
        const backend = createDexieHistoryBackend(table, async (body) => body());
        assert.ok(backend.mergeWithKnown);

        const merged = await backend.mergeWithKnown(
            [createEntry('shared', 1000), createEntry('from-a', 3000)],
            new Set(['shared'])
        );

        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['from-a', 'from-b', 'shared']
        );
        assert.equal(rowsSnapshot.length, 2);
    });

    it('runs the merge inside one transaction and returns the persisted rows', async () => {
        const rows: HistoryMetadata[] = [createEntry('shared', 1000), createEntry('from-b', 2500)];
        const table = {
            toArray: async () => rows.map((row) => ({ ...row })),
            clear: async () => {
                rows.length = 0;
            },
            bulkPut: async (items: HistoryMetadata[]) => {
                rows.push(...items);
            }
        };
        const backend = createDexieHistoryBackend(table, async (body) => body());
        assert.ok(backend.mergeWithKnown);

        const merged = await backend.mergeWithKnown(
            [createEntry('shared', 1000), createEntry('from-a', 3000)],
            new Set(['shared'])
        );

        assert.deepEqual(
            merged.map((entry) => entry.id),
            ['from-a', 'from-b', 'shared']
        );
        assert.deepEqual(
            rows.map((entry) => entry.id),
            ['from-a', 'from-b', 'shared']
        );
    });

    it('surfaces a failed transaction instead of reporting success', async () => {
        const table = {
            toArray: async () => [],
            clear: async () => {},
            bulkPut: async () => {
                throw new Error('quota exceeded');
            }
        };
        const backend = createDexieHistoryBackend(table, async (body) => body());

        await assert.rejects(() => backend.replaceAll([createEntry('a', 1)]), /quota exceeded/);
    });
});
