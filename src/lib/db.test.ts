import { ImageDB } from './db';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('ImageDB schema', () => {
    it('keeps full images and thumbnails in separate stores', () => {
        const imageDb = new ImageDB();

        assert.ok(imageDb.images);
        assert.ok(imageDb.thumbnails);
        assert.equal(imageDb.verno, 3);
    });

    it('stores history metadata in its own store instead of localStorage', () => {
        const imageDb = new ImageDB();

        // 历史原来挤在 localStorage 的 2MB 里，超了就连记录带图片一起丢。
        assert.ok(imageDb.history);
        const historySchema = imageDb.table('history').schema;
        assert.equal(historySchema.primKey.keyPath, 'id');
        assert.ok(
            historySchema.indexes.some((index) => index.keyPath === 'timestamp'),
            '时间戳要有索引，否则按时间排序要整表读出来'
        );
    });
});
