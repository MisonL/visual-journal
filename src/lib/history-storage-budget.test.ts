import { HISTORY_STORAGE_MAX_BYTES, buildHistoryStoragePayload, trimHistoryForStorage } from './history-metadata';
import type { HistoryMetadata } from './history-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function entry(index: number, promptLength = 100): HistoryMetadata {
    return {
        id: `entry-${index}`,
        timestamp: 1_700_000_000_000 + index,
        images: [{ filename: `img-${index}.png`, path: `/api/image/img-${index}.png` }],
        durationMs: 1000,
        quality: 'auto',
        background: 'auto',
        moderation: 'auto',
        prompt: 'p'.repeat(promptLength),
        mode: 'generate',
        costDetails: null
    } as unknown as HistoryMetadata;
}

describe('history storage budget', () => {
    it('keeps everything when it fits', () => {
        const history = [entry(0), entry(1)];
        const result = buildHistoryStoragePayload(history);

        assert.equal(result.droppedCount, 0);
        assert.equal(result.keptCount, 2);
        assert.deepEqual(JSON.parse(result.payload).length, 2);
    });

    it('drops the oldest entries once the budget is exceeded', () => {
        // 每条约 32000 字符，攒够 100 条就 3MB+，远超 localStorage 的 5MB 上限。
        const history = Array.from({ length: 100 }, (_, index) => entry(index, 32_000));
        const result = buildHistoryStoragePayload(history);

        assert.equal(result.payload.length <= HISTORY_STORAGE_MAX_BYTES, true, '超出预算仍在写');
        assert.equal(result.droppedCount > 0, true, '应当丢弃了一些旧记录');
        assert.equal(result.keptCount + result.droppedCount, history.length);

        const kept = JSON.parse(result.payload) as HistoryMetadata[];
        // 保留的必须是最新的那批（列表本身新的在前）。
        assert.equal(kept[0].id, 'entry-0');
    });

    it('always keeps the newest entry even when it alone is oversized', () => {
        const huge = entry(0, HISTORY_STORAGE_MAX_BYTES + 1000);
        const result = buildHistoryStoragePayload([huge, entry(1)]);

        const kept = JSON.parse(result.payload) as HistoryMetadata[];
        assert.equal(kept.length, 1);
        assert.equal(kept[0].id, 'entry-0');
    });

    it('trims in-memory history with the same budget as storage', () => {
        // 每条 100KB，40 条远超 2MB 预算。
        const history = Array.from({ length: 40 }, (_, index) => entry(index, 100_000));

        const trimmed = trimHistoryForStorage(history);

        // 内存里留下的必须和真正写得进去的一致，否则界面会显示打不开的旧条目。
        assert.deepEqual(trimmed, JSON.parse(buildHistoryStoragePayload(history).payload));
        assert.equal(trimmed.length < history.length, true);
        assert.equal(trimmed[0]?.id, 'entry-0');
    });
});
