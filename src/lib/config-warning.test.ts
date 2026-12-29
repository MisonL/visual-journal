import { resetConfigWarningsForTests, shown, warnConfigOnce } from './config-warning';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('shown', () => {
    it('未配置给空串，前后空白裁掉', () => {
        assert.equal(shown(undefined), '');
        assert.equal(shown('  abc  '), 'abc');
    });

    it('24 字符内原样保留，超长截断并加省略号', () => {
        const full = 'x'.repeat(24);
        assert.equal(shown(full), full);
        const long = 'y'.repeat(25);
        assert.equal(shown(long), 'y'.repeat(24) + '…');
        assert.equal(shown(long).length, 25);
    });
});

describe('warnConfigOnce', () => {
    it('同键只说一次，reset 后可以再说', () => {
        resetConfigWarningsForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            warnConfigOnce('test:once', '第一次');
            warnConfigOnce('test:once', '第二次不该出现');
            warnConfigOnce('test:other', '另一个键');
        } finally {
            console.warn = original;
        }
        assert.deepEqual(warnings, ['第一次', '另一个键']);
        resetConfigWarningsForTests();
        const second: string[] = [];
        console.warn = (...args: unknown[]) => second.push(args.join(' '));
        try {
            warnConfigOnce('test:once', '重置后又出声');
        } finally {
            console.warn = original;
        }
        assert.deepEqual(second, ['重置后又出声']);
        resetConfigWarningsForTests();
    });
});
