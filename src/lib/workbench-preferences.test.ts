import {
    API_SETTINGS_LOCAL_STORAGE_KEY,
    EMPTY_API_SETTINGS,
    INSPIRATIONS_LOCAL_STORAGE_KEY,
    normalizeStoredApiSettings,
    readStoredApiSettings,
    readStoredDeletePreference,
    readStoredInspirations
} from './workbench-preferences';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

// 这些函数读 window.localStorage；node:test 没有浏览器全局量，
// 用 happy-dom 的 Window 顶上，行为与真实浏览器一致。
const originalWindow = globalThis.window;

function installFakeWindow(): void {
    (globalThis as { window?: unknown }).window = new Window({ url: 'http://localhost/' });
}

afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
});

describe('normalizeStoredApiSettings', () => {
    it('marks the empty payload for removal', () => {
        assert.deepEqual(normalizeStoredApiSettings({}), {
            settings: EMPTY_API_SETTINGS,
            shouldPersist: false,
            shouldRemove: true
        });
    });

    it('treats a base URL without an API key as stale override data', () => {
        // API URL 必须与自定义 key 成对使用：只留 base URL 的旧数据直接清掉。
        assert.deepEqual(normalizeStoredApiSettings({ baseUrl: 'https://api.example.test/v1' }), {
            settings: EMPTY_API_SETTINGS,
            shouldPersist: false,
            shouldRemove: true
        });
    });

    it('persists trimmed values and flags the round-trip when trimming changed them', () => {
        const result = normalizeStoredApiSettings({ apiKey: '  sk-test  ', baseUrl: ' https://api.example.test/v1 ' });
        assert.equal(result.settings.apiKey, 'sk-test');
        assert.equal(result.settings.baseUrl, 'https://api.example.test/v1');
        assert.equal(result.shouldPersist, true);
        assert.equal(result.shouldRemove, false);
    });

    it('does not flag persistence when the values are already clean', () => {
        const result = normalizeStoredApiSettings({ apiKey: 'sk-test', baseUrl: 'https://api.example.test/v1' });
        assert.equal(result.shouldPersist, false);
    });
});

describe('readStoredApiSettings', () => {
    it('returns the stored settings and cleans a base-URL-only legacy payload', () => {
        installFakeWindow();
        window.localStorage.setItem(
            API_SETTINGS_LOCAL_STORAGE_KEY,
            JSON.stringify({ apiKey: '', baseUrl: 'https://api.example.test/v1' })
        );
        const result = readStoredApiSettings();
        assert.deepEqual(result.settings, EMPTY_API_SETTINGS);
        assert.equal(result.shouldRemove, true);
        // 移除是调用方的职责（page.tsx 的初始化加载 effect 里做），读取函数不越权写 storage。
        assert.notEqual(window.localStorage.getItem(API_SETTINGS_LOCAL_STORAGE_KEY), null);
    });

    it('returns clean stored settings without asking for a rewrite', () => {
        installFakeWindow();
        window.localStorage.setItem(
            API_SETTINGS_LOCAL_STORAGE_KEY,
            JSON.stringify({ apiKey: 'sk-clean', baseUrl: 'https://api.example.test/v1' })
        );
        const result = readStoredApiSettings();
        assert.deepEqual(result.settings, { apiKey: 'sk-clean', baseUrl: 'https://api.example.test/v1' });
        assert.equal(result.shouldPersist, false);
        assert.equal(result.shouldRemove, false);
    });

    it('drops an unparseable payload and reports defaults', () => {
        installFakeWindow();
        window.localStorage.setItem(API_SETTINGS_LOCAL_STORAGE_KEY, '{not json');
        const result = readStoredApiSettings();
        assert.deepEqual(result.settings, EMPTY_API_SETTINGS);
        assert.equal(window.localStorage.getItem(API_SETTINGS_LOCAL_STORAGE_KEY), null);
    });
});

describe('readStoredInspirations error paths', () => {
    it('marks a non-array payload for removal', () => {
        installFakeWindow();
        window.localStorage.setItem(INSPIRATIONS_LOCAL_STORAGE_KEY, JSON.stringify({ not: 'an array' }));
        const result = readStoredInspirations();
        assert.deepEqual(result.items, []);
        assert.equal(result.shouldRemove, true);
        assert.equal(result.shouldPersist, false);
    });

    it('marks an unparseable payload for removal', () => {
        installFakeWindow();
        window.localStorage.setItem(INSPIRATIONS_LOCAL_STORAGE_KEY, '{broken');
        const result = readStoredInspirations();
        assert.deepEqual(result.items, []);
        assert.equal(result.shouldRemove, true);
    });
});

describe('readStoredDeletePreference', () => {
    it('reads the skip-confirmation flag only when it is exactly "true"', () => {
        installFakeWindow();
        assert.equal(readStoredDeletePreference(), false);
        window.localStorage.setItem('imageGenSkipDeleteConfirm', '1');
        assert.equal(readStoredDeletePreference(), false);
        window.localStorage.setItem('imageGenSkipDeleteConfirm', 'true');
        assert.equal(readStoredDeletePreference(), true);
    });
});

describe('readStoredInspirations', () => {
    it('drops entries that are not shaped like inspirations and flags the migration', () => {
        installFakeWindow();
        window.localStorage.setItem(
            'openaiImageInspirations',
            JSON.stringify([{ id: 1, prompt: 'keep', createdAt: 100 }, { id: 2, wrong: true }, null])
        );
        const result = readStoredInspirations();
        assert.equal(result.items.length, 1);
        assert.equal(result.items[0].prompt, 'keep');
        assert.equal(result.shouldPersist, true);
        assert.equal(result.shouldRemove, false);
    });

    it('removes the legacy negative-id placeholders entirely', () => {
        installFakeWindow();
        window.localStorage.setItem(
            'openaiImageInspirations',
            JSON.stringify([
                { id: -1, prompt: 'legacy placeholder', createdAt: 0 },
                { id: 3, prompt: 'real', createdAt: 200 }
            ])
        );
        const result = readStoredInspirations();
        assert.equal(result.items.length, 1);
        assert.equal(result.items[0].id, 3);
        // 清掉了 1 个占位项：数量变化 = shouldPersist（调用方回写清洗后的列表）。
        assert.equal(result.shouldPersist, true);
        assert.equal(result.shouldRemove, false);
    });
});
