import type { HistoryMetadata } from './history-metadata';
import {
    clearStoredHistory,
    createDexieHistoryBackend,
    loadStoredHistory,
    mergeHistorySnapshots,
    migrateLegacyHistory,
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
