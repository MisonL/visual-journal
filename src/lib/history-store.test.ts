import type { HistoryMetadata } from './history-metadata';
import {
    clearStoredHistory,
    loadStoredHistory,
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
});
