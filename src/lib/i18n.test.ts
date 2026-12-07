import { localeMessageKeys } from './i18n';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('locale dictionaries', () => {
    it('keeps the Chinese and English dictionaries on the same keys', () => {
        const zh = new Set(localeMessageKeys['zh-CN']);
        const en = new Set(localeMessageKeys['en-US']);

        // 少一边就会在界面上直接显示 error.xxx 这样的原始 key。
        assert.deepEqual(
            [...zh].filter((key) => !en.has(key)),
            []
        );
        assert.deepEqual(
            [...en].filter((key) => !zh.has(key)),
            []
        );
        assert.ok(zh.size > 500);
    });
});
