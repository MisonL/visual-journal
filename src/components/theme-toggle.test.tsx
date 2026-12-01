import { ThemeToggle } from './theme-toggle';
import { I18nProvider } from '@/lib/i18n';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

describe('ThemeToggle', () => {
    it('renders a named control with an icon', () => {
        // next-themes 的类名切换依赖浏览器 document，这里只固定渲染契约；
        // 真实的「点一下就变深色」用浏览器实测覆盖。
        const html = renderToStaticMarkup(
            <I18nProvider>
                <ThemeToggle />
            </I18nProvider>
        );

        assert.match(html, /data-theme-toggle/);
        assert.match(html, /aria-label="切换到深色模式"/);
        assert.match(html, /<svg/, '按钮应当带图标');
    });

    it('is keyboard reachable as a native button', () => {
        const html = renderToStaticMarkup(
            <I18nProvider>
                <ThemeToggle />
            </I18nProvider>
        );

        assert.match(html, /^<button|<button/);
        assert.doesNotMatch(html, /tabindex="-1"/);
    });
});
