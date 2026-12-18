import { createLazyLoader } from './lazy-loader';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('createLazyLoader', () => {
    it('shares one promise between concurrent callers', async () => {
        let calls = 0;
        const loader = createLazyLoader(async () => {
            calls += 1;
            return 'value';
        });

        const [first, second] = await Promise.all([loader(), loader()]);
        assert.equal(first, 'value');
        assert.equal(second, 'value');
        assert.equal(calls, 1);
    });

    it('retries after a failed load instead of caching the rejection', async () => {
        // 动态 import 的 chunk 会因为发版/离线临时失败；缓存这个拒绝会让本地库
        // 一直到整页刷新都不可用。
        let calls = 0;
        const loader = createLazyLoader(async () => {
            calls += 1;
            if (calls === 1) throw new Error('chunk load failed');
            return 'recovered';
        });

        await assert.rejects(() => loader(), /chunk load failed/);
        assert.equal(await loader(), 'recovered');
        assert.equal(calls, 2);
    });

    it('recovers through nested loaders when the inner one fails once', async () => {
        // page.tsx 的 getHistoryBackend 套在 loadImageDb 外面：任一层缓存了拒绝，
        // 本地历史都会一直不可用到刷新。两层都必须允许重试。
        let innerCalls = 0;
        const loadImageDb = createLazyLoader(async () => {
            innerCalls += 1;
            if (innerCalls === 1) throw new Error('chunk load failed');
            return { name: `db-${innerCalls}` };
        });
        const getHistoryBackend = createLazyLoader(async () => {
            const db = await loadImageDb();
            return `backend-of-${db.name}`;
        });

        await assert.rejects(() => getHistoryBackend(), /chunk load failed/);
        assert.equal(await getHistoryBackend(), 'backend-of-db-2');
    });

    it('keeps the resolved value for later callers', async () => {
        let calls = 0;
        const loader = createLazyLoader(async () => {
            calls += 1;
            return calls;
        });

        assert.equal(await loader(), 1);
        assert.equal(await loader(), 1);
        assert.equal(calls, 1);
    });
});
