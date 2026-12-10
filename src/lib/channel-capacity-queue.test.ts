import { ChannelCapacityQueueError, createChannelCapacityQueue } from './channel-capacity-queue';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * 队列的超时计时器是 unref 过的（排队中的等待不该拖住进程退出）。
 * 于是 await 超时结果时，除了那个计时器没有别的 handle，Node 22 会判定
 * 「事件循环已排空但 Promise 还挂着」并取消用例；这里自己挂一个短计时器
 * 把循环撑住，用例结束立刻清掉。
 */
async function withEventLoopHold<T>(promise: Promise<T>, holdMs = 50): Promise<T> {
    const hold = setTimeout(() => {}, holdMs);
    try {
        return await promise;
    } finally {
        clearTimeout(hold);
    }
}

describe('capacity lease guard', () => {
    it('reclaims a lease whose response was never drained', async () => {
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 1000,
            maxSize: 10,
            maxLeaseMs: 20
        });

        // 模拟「响应体既没读完也没取消」：只有 acquire，没有 release。
        await queue.acquire('leaked');
        assert.deepEqual(queue.summary().keys, [{ key: 'leaked', active: 1, queued: 0 }]);

        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.deepEqual(queue.summary().keys, []);

        // 兜底回收之后，同一把凭证必须能立刻再拿一次，否则就是永久排队。
        const again = await queue.acquire('leaked');
        assert.equal(again.queued, false);
        again.release();
    });

    it('clears the guard when the lease is released normally', async () => {
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 1000,
            maxSize: 10,
            maxLeaseMs: 20
        });
        const lease = await queue.acquire('normal');
        lease.release();
        // 正常释放之后，兜底计时器不该再动计数（重复 release 是幂等的）。
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.deepEqual(queue.summary().keys, []);
        assert.equal(lease.release(), undefined);
    });
});

describe('createChannelCapacityQueue', () => {
    it('queues requests per key and releases them in FIFO order', async () => {
        let currentTime = 1000;
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 1000,
            maxSize: 10,
            now: () => currentTime
        });

        const first = await queue.acquire('credential-1');
        const secondPromise = queue.acquire('credential-1');
        const thirdPromise = queue.acquire('credential-1');

        assert.deepEqual(queue.summary().keys, [{ key: 'credential-1', active: 1, queued: 2 }]);

        currentTime = 1250;
        first.release();
        const second = await secondPromise;
        assert.equal(second.queued, true);
        assert.equal(second.waitMs, 250);

        currentTime = 1400;
        second.release();
        const third = await thirdPromise;
        assert.equal(third.queued, true);
        assert.equal(third.waitMs, 400);

        third.release();
        assert.equal(queue.summary().active, 0);
        assert.equal(queue.summary().queued, 0);
    });

    it('does not block different keys', async () => {
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 1000,
            maxSize: 10
        });

        const first = await queue.acquire('credential-1');
        const second = await queue.acquire('credential-2');

        assert.equal(first.queued, false);
        assert.equal(second.queued, false);
        assert.equal(queue.summary().active, 2);

        first.release();
        second.release();
    });

    it('rejects when the per-key queue is full', async () => {
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 1000,
            maxSize: 1
        });

        const first = await queue.acquire('credential-1');
        const secondPromise = queue.acquire('credential-1');
        await assert.rejects(
            queue.acquire('credential-1'),
            (error) => error instanceof ChannelCapacityQueueError && error.code === 'channel_capacity_queue_full'
        );

        first.release();
        const second = await secondPromise;
        second.release();
    });

    it('times out queued requests and removes them from the queue', async () => {
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 5,
            maxSize: 10
        });

        const first = await queue.acquire('credential-1');
        await assert.rejects(
            withEventLoopHold(queue.acquire('credential-1')),
            (error) => error instanceof ChannelCapacityQueueError && error.code === 'channel_capacity_queue_timeout'
        );
        assert.equal(queue.summary().queued, 0);

        first.release();
    });

    it('aborts queued requests and keeps release idempotent', async () => {
        const queue = createChannelCapacityQueue({
            enabled: true,
            capacityPerKey: 1,
            maxWaitMs: 1000,
            maxSize: 10
        });
        const abortController = new AbortController();
        const first = await queue.acquire('credential-1');
        const secondPromise = queue.acquire('credential-1', { signal: abortController.signal });

        abortController.abort();
        await assert.rejects(
            withEventLoopHold(secondPromise),
            (error) => error instanceof ChannelCapacityQueueError && error.code === 'channel_capacity_queue_aborted'
        );
        first.release();
        first.release();

        assert.equal(queue.summary().active, 0);
        assert.equal(queue.summary().queued, 0);
    });
});
