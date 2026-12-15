/**
 * 工作台偏好（API 设置、灵感相册、删除确认开关）的 localStorage 读取与规范化。
 *
 * 从 page.tsx 抽出：这些纯函数不依赖 React，抽出来之后可以用真实的
 * localStorage 语义做单元测试，而不必在 5000 行的页面组件里改源码断言。
 */
export type ApiSettings = {
    apiKey: string;
    baseUrl: string;
};

export const API_SETTINGS_LOCAL_STORAGE_KEY = 'openaiImageApiSettings';
export const INSPIRATIONS_LOCAL_STORAGE_KEY = 'openaiImageInspirations';

// 冻结：这是模块级共享对象，任何调用方原地修改都会污染所有「空设置」读取结果。
export const EMPTY_API_SETTINGS: Readonly<ApiSettings> = Object.freeze({ apiKey: '', baseUrl: '' });

export type StoredApiSettingsReadResult = {
    settings: Readonly<ApiSettings>;
    shouldPersist: boolean;
    shouldRemove: boolean;
};

export type InspirationStorageItem = {
    id: number;
    prompt: string;
    createdAt: number;
};

export type StoredInspirationsReadResult = {
    items: InspirationStorageItem[];
    shouldPersist: boolean;
    shouldRemove: boolean;
};

export function readLocalStorageValue(key: string): string | null {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(key);
}

export function normalizeStoredApiSettings(settings: Partial<ApiSettings>): StoredApiSettingsReadResult {
    const apiKey = typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
    const baseUrl = typeof settings.baseUrl === 'string' ? settings.baseUrl.trim() : '';
    if (!apiKey && !baseUrl) {
        return { settings: EMPTY_API_SETTINGS, shouldPersist: false, shouldRemove: true };
    }
    // 「URL 成对使用」的约束同样适用：只留了一个 base URL 的旧数据是脏数据，直接清掉。
    if (!apiKey && baseUrl) {
        return { settings: EMPTY_API_SETTINGS, shouldPersist: false, shouldRemove: true };
    }
    const normalizedSettings: ApiSettings = { apiKey, baseUrl };
    return {
        settings: normalizedSettings,
        shouldPersist: normalizedSettings.apiKey !== settings.apiKey || normalizedSettings.baseUrl !== settings.baseUrl,
        shouldRemove: false
    };
}

export function readStoredApiSettings(): StoredApiSettingsReadResult {
    const storedApiSettings = readLocalStorageValue(API_SETTINGS_LOCAL_STORAGE_KEY);
    if (!storedApiSettings) {
        return { settings: EMPTY_API_SETTINGS, shouldPersist: false, shouldRemove: false };
    }
    try {
        const parsedSettings = JSON.parse(storedApiSettings) as Partial<ApiSettings>;
        return normalizeStoredApiSettings(parsedSettings);
    } catch (error) {
        console.error('从 localStorage 加载 API 设置失败：', error);
        window.localStorage.removeItem(API_SETTINGS_LOCAL_STORAGE_KEY);
        return { settings: EMPTY_API_SETTINGS, shouldPersist: false, shouldRemove: false };
    }
}

export function readStoredInspirations(): StoredInspirationsReadResult {
    const storedInspirations = readLocalStorageValue(INSPIRATIONS_LOCAL_STORAGE_KEY);
    if (!storedInspirations) {
        return { items: [], shouldPersist: false, shouldRemove: false };
    }
    try {
        const parsedInspirations: unknown = JSON.parse(storedInspirations);
        if (!Array.isArray(parsedInspirations)) {
            return { items: [], shouldPersist: false, shouldRemove: true };
        }
        const validInspirations = parsedInspirations.filter(
            (item): item is InspirationStorageItem =>
                item !== null &&
                typeof item === 'object' &&
                typeof (item as InspirationStorageItem).id === 'number' &&
                typeof (item as InspirationStorageItem).prompt === 'string' &&
                typeof (item as InspirationStorageItem).createdAt === 'number'
        );
        const migratedInspirations = validInspirations.filter((item) => !(item.id < 0 && item.createdAt === 0));
        return {
            items: migratedInspirations,
            shouldPersist: migratedInspirations.length !== parsedInspirations.length,
            shouldRemove: false
        };
    } catch (error) {
        console.error('加载或解析灵感相册失败：', error);
        return { items: [], shouldPersist: false, shouldRemove: true };
    }
}

export function readStoredDeletePreference(): boolean {
    return readLocalStorageValue('imageGenSkipDeleteConfirm') === 'true';
}
