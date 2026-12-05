import { applyKeyboardInset, computeKeyboardInset, KEYBOARD_INSET_THRESHOLD_PX } from './visual-viewport';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('computeKeyboardInset', () => {
    it('reports the keyboard height when the visual viewport shrinks', () => {
        assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 528 }), 316);
    });

    it('subtracts the visual viewport offset so a scrolled page is not double counted', () => {
        assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 554, viewportOffsetTop: 20 }), 270);
    });

    it('treats the address bar collapsing as no keyboard at all', () => {
        // 地址栏收起大约带来 50-60px 的差值，不能让它把底部操作条顶上去。
        assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 790 }), 0);
        assert.equal(
            computeKeyboardInset({ layoutHeight: 844, viewportHeight: 844 - KEYBOARD_INSET_THRESHOLD_PX + 1 }),
            0
        );
    });

    it('never returns a negative inset when the viewport grows past the layout', () => {
        assert.equal(computeKeyboardInset({ layoutHeight: 800, viewportHeight: 900 }), 0);
    });

    it('ignores broken metrics instead of writing NaN into CSS', () => {
        assert.equal(computeKeyboardInset({ layoutHeight: Number.NaN, viewportHeight: 500 }), 0);
    });
});

describe('applyKeyboardInset', () => {
    it('writes the inset as pixels on the root custom property', () => {
        const writes: Array<[string, string]> = [];
        applyKeyboardInset({ style: { setProperty: (name, value) => writes.push([name, value]) } }, 316);
        assert.deepEqual(writes, [['--keyboard-inset', '316px']]);
    });
});
