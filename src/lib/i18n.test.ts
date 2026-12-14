import { localeMessageKeys } from './i18n';
import { LOCALE_COOKIE_NAME, isLocale, resolveLocaleFromCookie, translateForLocale } from './i18n-locale';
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

describe('server-side locale resolution', () => {
    it('uses the cookie value so the first paint is not always Chinese', () => {
        assert.equal(resolveLocaleFromCookie('en-US'), 'en-US');
        assert.equal(resolveLocaleFromCookie('zh-CN'), 'zh-CN');
    });

    it('falls back to the default locale for missing or hostile cookie values', () => {
        for (const value of [undefined, null, '', 'fr-FR', 'en', '__proto__', 'zh-CN; DROP']) {
            assert.equal(resolveLocaleFromCookie(value), 'zh-CN');
        }
        assert.equal(isLocale('en-US'), true);
        assert.equal(isLocale('EN-US'), false);
    });

    it('resolves the metadata strings without a React context', () => {
        const zhTitle = translateForLocale('zh-CN', 'meta.title');
        const enTitle = translateForLocale('en-US', 'meta.title');
        assert.notEqual(zhTitle, enTitle);
        assert.match(enTitle, /Visual Journal/);
        assert.match(translateForLocale('en-US', 'meta.description'), /workspace/i);
    });

    it('keeps the cookie name stable so a rename does not silently lose preferences', () => {
        assert.equal(LOCALE_COOKIE_NAME, 'vj_locale');
    });
});
