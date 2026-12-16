import { createConcurrencyGate } from './concurrency-gate';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((promiseResolve) => {
        resolve = promiseResolve;
    });
    return { promise, resolve };
}

describe('createConcurrencyGate', () => {
    it('never runs more operations than the limit', async () => {
        const gate = createConcurrencyGate(2);
        let running = 0;
        let peak = 0;
        const releases = [deferred(), deferred(), deferred(), deferred(), deferred()];

        const runs = releases.map((release) =>
            gate.run(async () => {
                running += 1;
                peak = Math.max(peak, running);
                await release.promise;
                running -= 1;
            })
        );

        // 前两个立刻拿到槽位，其余三个在排队。
        await Promise.resolve();
        assert.equal(gate.activeCount(), 2);
        assert.equal(peak, 2);

        releases.forEach((release) => release.resolve());
        await Promise.all(runs);
        assert.equal(peak, 2);
        assert.equal(gate.activeCount(), 0);
    });

    it('queues callers in arrival order', async () => {
        const gate = createConcurrencyGate(1);
        const order: string[] = [];
        const first = deferred();
        const firstRun = gate.run(async () => {
            order.push('first');
            await first.promise;
        });
        const secondRun = gate.run(async () => {
            order.push('second');
        });
        await Promise.resolve();
        assert.deepEqual(order, ['first']);
        first.resolve();
        await Promise.all([firstRun, secondRun]);
        assert.deepEqual(order, ['first', 'second']);
    });

    it('releases the slot when the operation throws', async () => {
        const gate = createConcurrencyGate(1);
        await assert.rejects(
            gate.run(async () => {
                throw new Error('boom');
            }),
            /boom/
        );
        assert.equal(gate.activeCount(), 0);
        // 槽位确实释放：下一个调用能立刻跑完。
        await gate.run(async () => undefined);
        assert.equal(gate.activeCount(), 0);
    });

    it('rejects a non-positive limit', () => {
        assert.throws(() => createConcurrencyGate(0), /正整数/);
        assert.throws(() => createConcurrencyGate(1.5), /正整数/);
    });
});
