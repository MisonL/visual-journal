import { viewport } from './viewport-config';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('root viewport', () => {
    it('opts into the notch safe area so env(safe-area-inset-*) is not zero', () => {
        // 少了 viewport-fit=cover，刘海屏上所有 safe-area 留白都算成 0。
        assert.equal(viewport.viewportFit, 'cover');
        assert.equal(viewport.width, 'device-width');
        assert.equal(viewport.initialScale, 1);
    });

    it('does not block zooming', () => {
        assert.notEqual(viewport.maximumScale, 1);
        assert.notEqual(viewport.userScalable, false);
    });

    it('declares a browser chrome colour for both themes', () => {
        const themeColors = Array.isArray(viewport.themeColor) ? viewport.themeColor : [];
        assert.equal(themeColors.length, 2);
        assert.match(String(themeColors[0].color), /^#[0-9a-f]{6}$/i);
        assert.match(String(themeColors[1].color), /^#[0-9a-f]{6}$/i);
        assert.match(String(themeColors[0].media), /prefers-color-scheme: light/);
        assert.match(String(themeColors[1].media), /prefers-color-scheme: dark/);
    });
});
