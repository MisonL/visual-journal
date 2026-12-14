import { LanguageSelector } from './language-selector';
import { I18nProvider, useI18n } from '@/lib/i18n';
import { renderInClientDom } from '@/test-utils/react-dom';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function LocaleMetadataProbe() {
    const { setLocale, t } = useI18n();

    return (
        <>
            <button type='button' data-switch-to-english onClick={() => setLocale('en-US')}>
                {t('app.language')}
            </button>
            <button type='button' data-switch-to-chinese onClick={() => setLocale('zh-CN')}>
                {t('meta.title')}
            </button>
            <output data-locale-metadata-title>{t('meta.title')}</output>
        </>
    );
}

function StorageSeedReader() {
    React.useEffect(() => {
        window.localStorage.setItem('gptImagePlaygroundLocale', 'zh-CN');
    }, []);
    return null;
}

describe('LanguageSelector', { concurrency: false }, () => {
    it('renders the localized accessible selector control', () => {
        const html = renderToStaticMarkup(
            <I18nProvider>
                <LanguageSelector />
            </I18nProvider>
        );

        assert.match(html, /data-language-selector/);
        assert.match(html, /aria-label="语言"/);
        assert.match(html, /data-size="sm"/);
    });

    it('delegates supported select values to the locale setter', async () => {
        const source = await readFile(new URL('./language-selector.tsx', import.meta.url), 'utf8');

        assert.match(source, /function isLocale\(value: string\): value is Locale/);
        assert.match(
            source,
            /onValueChange=\{\(nextLocale\) => \{\s*if \(isLocale\(nextLocale\)\) \{\s*setLocale\(nextLocale\);/
        );
        assert.match(source, /<SelectItem value='zh-CN'>\{t\('app\.languageChinese'\)\}<\/SelectItem>/);
        assert.match(source, /<SelectItem value='en-US'>\{t\('app\.languageEnglish'\)\}<\/SelectItem>/);
    });

    it('synchronizes browser metadata after the locale provider changes', async () => {
        const view = await renderInClientDom(
            <I18nProvider>
                <LocaleMetadataProbe />
            </I18nProvider>
        );

        try {
            const englishControl = view.container.querySelector<HTMLButtonElement>('[data-switch-to-english]');
            assert.ok(englishControl, 'missing test locale control');
            assert.equal(englishControl.textContent, '语言');
            await view.click(englishControl);

            assert.equal(window.localStorage.getItem('gptImagePlaygroundLocale'), 'en-US');
            assert.equal(document.documentElement.lang, 'en-US');
            assert.equal(document.title, 'Visual Journal | AI Image Workspace');
            assert.equal(
                document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content,
                'Visual Journal is an AI image workspace for generating, editing, and managing images.'
            );
            assert.equal(
                view.container.querySelector('[data-locale-metadata-title]')?.textContent,
                'Visual Journal | AI Image Workspace'
            );

            const chineseControl = view.container.querySelector<HTMLButtonElement>('[data-switch-to-chinese]');
            assert.ok(chineseControl, 'missing test locale reset control');
            await view.click(chineseControl);
        } finally {
            await view.cleanup();
        }
    });
});

describe('locale convergence on mount', { concurrency: false }, () => {
    it('keeps the cookie-decided language when storage was cleared, and writes it back', async () => {
        // 服务端按 vj_locale=en-US 渲染了英文；storage 被浏览器清空的回访用户
        // 不应该闪回中文，而且最终语言要被写回 storage 和 cookie。
        const view = await renderInClientDom(
            <I18nProvider initialLocale='en-US'>
                <LocaleMetadataProbe />
            </I18nProvider>
        );

        try {
            const title = view.container.querySelector('[data-locale-metadata-title]')?.textContent;
            assert.equal(title, 'Visual Journal | AI Image Workspace');
            assert.equal(document.documentElement.lang, 'en-US');
            assert.equal(window.localStorage.getItem('gptImagePlaygroundLocale'), 'en-US');
            assert.match(document.cookie, /vj_locale=en-US/);
        } finally {
            await view.cleanup();
        }
    });

    it('lets the stored preference win and converges the cookie onto it', async () => {
        // storage 里是用户手动切过的 zh-CN，cookie 还停在 en-US：
        // 最终语言以 storage 为准，cookie 也要被纠正，否则下次 SSR 又渲染英文。
        // 两次 render 必须在同一个 window 里：renderInClientDom 每次调用都建独立
        // window，分开调用的话第一个窗口里写的 storage 到第二个窗口就读不到。
        const view = await renderInClientDom(<StorageSeedReader />);

        try {
            assert.equal(window.localStorage.getItem('gptImagePlaygroundLocale'), 'zh-CN');

            await view.render(
                <I18nProvider initialLocale='en-US'>
                    <LocaleMetadataProbe />
                </I18nProvider>
            );
            const title = view.container.querySelector('[data-locale-metadata-title]')?.textContent;
            assert.equal(title, '图像手记 | AI 图像创作工作台');
            assert.equal(document.documentElement.lang, 'zh-CN');
            assert.match(document.cookie, /vj_locale=zh-CN/);
        } finally {
            await view.cleanup();
        }
    });
});
