'use client';

import {
    LOCALE_COOKIE_NAME,
    defaultLocale,
    interpolate,
    isLocale,
    localeStorageKey,
    messages,
    type Locale
} from './i18n-locale';
import * as React from 'react';

// 词典、类型和纯解析函数都在 i18n-locale（不带 'use client'），
// 这样服务端的 layout 和 generateMetadata 也能用。这里只保留 React 部分。
export type { Locale } from './i18n-locale';
export { localeMessageKeys } from './i18n-locale';

const localeCookieMaxAgeSeconds = 365 * 24 * 60 * 60;

type I18nContextValue = {
    locale: Locale;
    setLocale: (locale: Locale) => void;
    t: (key: string, values?: Record<string, string | number>) => string;
};

const I18nContext = React.createContext<I18nContextValue | null>(null);
let currentLocale: Locale = defaultLocale;
const localeSubscribers = new Set<() => void>();

function readInitialLocale(): Locale {
    if (typeof window === 'undefined') return defaultLocale;
    const stored = window.localStorage.getItem(localeStorageKey);
    return isLocale(stored) ? stored : defaultLocale;
}

function subscribeToLocaleChanges(onStoreChange: () => void): () => void {
    if (typeof window === 'undefined') return () => {};

    const handleStorage = (event: StorageEvent) => {
        if (event.key === localeStorageKey) {
            syncLocaleFromStorage();
        }
    };

    localeSubscribers.add(onStoreChange);
    window.addEventListener('storage', handleStorage);

    return () => {
        localeSubscribers.delete(onStoreChange);
        window.removeEventListener('storage', handleStorage);
    };
}

function getLocaleSnapshot(): Locale {
    return currentLocale;
}

function emitLocale(nextLocale: Locale): void {
    if (currentLocale === nextLocale) return;
    currentLocale = nextLocale;
    localeSubscribers.forEach((subscriber) => subscriber());
}

function syncLocaleFromStorage(): void {
    emitLocale(readInitialLocale());
}

export function I18nProvider({
    children,
    initialLocale = defaultLocale
}: {
    children: React.ReactNode;
    initialLocale?: Locale;
}) {
    const locale = React.useSyncExternalStore(subscribeToLocaleChanges, getLocaleSnapshot, () => initialLocale);
    const t = React.useCallback(
        (key: string, values?: Record<string, string | number>) => {
            const template = messages[locale][key] ?? messages[defaultLocale][key] ?? key;
            return interpolate(template, values);
        },
        [locale]
    );

    React.useEffect(() => {
        const syncDocumentMetadata = () => {
            document.documentElement.lang = locale;
            const title = t('meta.title');
            if (document.title !== title) {
                document.title = title;
            }
            let description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
            if (!description) {
                description = document.createElement('meta');
                description.name = 'description';
                document.head.appendChild(description);
            }
            const descriptionContent = t('meta.description');
            if (description.content !== descriptionContent) {
                description.content = descriptionContent;
            }
        };

        const metadataMatchesLocale = () =>
            document.title === t('meta.title') &&
            document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content === t('meta.description');

        let animationFrameId: number | undefined;
        const scheduleMetadataSync = () => {
            if (animationFrameId !== undefined || metadataMatchesLocale()) return;
            animationFrameId = window.requestAnimationFrame(() => {
                animationFrameId = undefined;
                syncDocumentMetadata();
            });
        };

        syncDocumentMetadata();
        scheduleMetadataSync();

        const metadataObserver = new MutationObserver(scheduleMetadataSync);
        metadataObserver.observe(document.head, {
            attributes: true,
            attributeFilter: ['content'],
            childList: true,
            characterData: true,
            subtree: true
        });

        return () => {
            metadataObserver.disconnect();
            if (animationFrameId !== undefined) {
                window.cancelAnimationFrame(animationFrameId);
            }
        };
    }, [locale, t]);

    React.useEffect(() => {
        // 服务端按 cookie 渲染了 initialLocale，但模块级 currentLocale 还是默认值，
        // 不先对齐会多一次「先闪回中文再切英文」的重渲染。
        // localStorage 仍是真相源：用户在这里切换比 cookie 更新，读它覆盖即可。
        emitLocale(initialLocale);
        queueMicrotask(syncLocaleFromStorage);
    }, [initialLocale]);

    const setLocale = React.useCallback((nextLocale: Locale) => {
        window.localStorage.setItem(localeStorageKey, nextLocale);
        // 同一份偏好同时落 cookie：服务端读不到 localStorage，没有它首屏永远是中文。
        document.cookie = `${LOCALE_COOKIE_NAME}=${nextLocale}; path=/; max-age=${localeCookieMaxAgeSeconds}; SameSite=Lax`;
        emitLocale(nextLocale);
    }, []);

    const value = React.useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

    return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
    const context = React.useContext(I18nContext);
    if (!context) {
        throw new Error('useI18n must be used within I18nProvider.');
    }
    return context;
}
