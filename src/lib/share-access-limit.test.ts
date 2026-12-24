import {
    MAX_TRACKED_ACCESS_FAILURE_KEYS_FOR_TESTS,
    accessFailureBucketCountForTests,
    accessFailureHasKeyForTests,
    clearAccessFailure,
    accessFailureKey,
    isAccessBlocked,
    primeAccessFailureForTests,
    primeTokenAccessFailureForTests,
    pruneAccessFailuresForTests,
    recordAccessFailure,
    resetShareAccessFailuresForTests,
    tokenAccessFailureBucketCountForTests
} from './share-access-limit';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const MAX_TRACKED = MAX_TRACKED_ACCESS_FAILURE_KEYS_FOR_TESTS;

describe('share access failure buckets', () => {
    afterEach(() => {
        resetShareAccessFailuresForTests();
    });

    it('keeps a still-blocked bucket and growing newcomers inside the soft cap', () => {
        const now = Date.now();
        const request = new Request('http://localhost/api/shares/token/content', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' }
        });
        const blockedKey = accessFailureKey(request, 'blocked-token');

        // 最老的一条仍在封禁中，后面 999 条是还在窗口内攒失败的新来源。
        primeAccessFailureForTests(blockedKey, { count: 10, firstFailedAt: now - 1000, blockedUntil: now + 60_000 });
        for (let index = 0; index < MAX_TRACKED - 1; index += 1) {
            primeAccessFailureForTests(`flood-${index}`, { count: 1, firstFailedAt: now });
        }

        recordAccessFailure('fresh-key', 'other-token', now);

        assert.equal(accessFailureBucketCountForTests(), MAX_TRACKED + 1, '窗口内的新来源不能被表满直接挤掉');
        assert.equal(
            isAccessBlocked(blockedKey, 'blocked-token', now),
            true,
            '淘汰不能挤掉仍在封禁中的桶，否则洪水自己就把锁解开了'
        );
    });

    it('leaves expired buckets to the throttled prune while inside the soft cap', () => {
        const now = Date.now();
        // 先把节流计时器推到「刚刚扫过」，再让表涨到裁剪目标之上（仍未越过触发线）。
        isAccessBlocked('warm-key', 'warm-token', now);
        for (let index = 0; index < 1000; index += 1) {
            primeAccessFailureForTests(`fresh-${index}`, { count: 1, firstFailedAt: now });
        }
        primeAccessFailureForTests('stale-key', { count: 1, firstFailedAt: now - 2 * 60 * 60_000 });

        recordAccessFailure('new-key', 'new-token', now);

        // 1001 + 1 = 1002，仍在裁剪触发线以内：不逐请求扫全表，过期条目留给节流的 prune。
        assert.equal(accessFailureBucketCountForTests(), 1002, '触发线以内不该每次失败都扫全表');
        pruneAccessFailuresForTests(now);
        assert.equal(accessFailureBucketCountForTests(), 1001, '节流 prune 仍要清掉过期桶');
    });

    it('prunes stale buckets on a throttled interval, not on every request', () => {
        const now = Date.now();
        // 先把节流计时器推到「刚刚扫过」。
        isAccessBlocked('warm-key', 'warm-token', now);
        primeAccessFailureForTests('stale-key', { count: 1, firstFailedAt: now - 2 * 60 * 60_000 });

        isAccessBlocked('other-key', 'other-token', now);
        assert.equal(accessFailureBucketCountForTests(), 1, '一分钟内不该每请求都全表扫描');

        pruneAccessFailuresForTests(now + 61_000);
        assert.equal(accessFailureBucketCountForTests(), 0, '到点必须把过期桶清掉');
    });

    it('still tracks a newcomer below the trim trigger when active blocks fill most of the table', () => {
        const now = Date.now();
        for (let index = 0; index < 1000; index += 1) {
            primeAccessFailureForTests(`b-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }

        recordAccessFailure('b-newcomer', 'fresh-token', now);

        assert.equal(accessFailureBucketCountForTests(), 1001, '新来源的失败必须留下来累计');
        assert.equal(isAccessBlocked('b-0', 'b-0', now), true, '活跃封禁不能被挤掉');
        for (let attempt = 1; attempt < 10; attempt += 1) {
            recordAccessFailure('b-newcomer', 'fresh-token', now);
        }
        assert.equal(isAccessBlocked('b-newcomer', 'fresh-token', now), true, '攒满门槛后要能封禁');
    });

    it('still bounds the table when every bucket stays blocked', () => {
        const now = Date.now();
        for (let index = 0; index < 1000; index += 1) {
            primeAccessFailureForTests(`b-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }
        // 再灌 1500 个同样封禁中的桶：没有可淘汰项时也不能无限长。
        for (let index = 0; index < 1500; index += 1) {
            primeAccessFailureForTests(`flood-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }

        recordAccessFailure('any-key', 'any-token', now);

        assert.equal(accessFailureBucketCountForTests(), 501, '全封禁时裁到一半活跃封禁加 keepKey');
        assert.equal(isAccessBlocked('flood-1499', 'none', now), true, '最新的活跃封禁要留下');
        for (let attempt = 1; attempt < 10; attempt += 1) {
            recordAccessFailure('any-key', 'any-token', now);
        }
        assert.equal(isAccessBlocked('any-key', 'any-token', now), true, '刚记下失败的来源不能被裁剪淘汰');
    });

    it('evicts an old block, never the newcomer, once the table passes the trim trigger', () => {
        const now = Date.now();
        for (let index = 0; index < 2000; index += 1) {
            primeAccessFailureForTests(`blocked-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }

        recordAccessFailure('newcomer', 'newcomer-token', now);

        assert.equal(accessFailureBucketCountForTests(), 501, '越过裁剪触发线时要回到有界');
        for (let attempt = 1; attempt < 10; attempt += 1) {
            recordAccessFailure('newcomer', 'newcomer-token', now);
        }
        assert.equal(isAccessBlocked('newcomer', 'newcomer-token', now), true, '新来源不能被裁剪淘汰掉');
    });

    it('lets alternating new sources accumulate to a block at the trim trigger', () => {
        const now = Date.now();
        for (let index = 0; index < 2000; index += 1) {
            primeAccessFailureForTests(`b-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }

        // 两个新来源交替失败：各自计数都要保住，不能互相把对方淘汰回 0。
        for (let attempt = 0; attempt < 10; attempt += 1) {
            recordAccessFailure('new-a', 'token-a', now);
            recordAccessFailure('new-b', 'token-b', now);
        }

        assert.equal(accessFailureBucketCountForTests(), 502, '仍要有峰值上限');
        assert.equal(isAccessBlocked('new-a', 'token-a', now), true, 'A 攒满门槛后要封禁');
        assert.equal(isAccessBlocked('new-b', 'token-b', now), true, 'B 攒满门槛后要封禁');
    });

    it('never lets the table grow past the trim trigger across a long flood of new sources', () => {
        resetShareAccessFailuresForTests();
        const now = 1_700_000_000_000;
        // 先把节流计时器推到「刚刚扫过」，让 prune 不插手，只看裁剪自己的上界。
        primeAccessFailureForTests('warm-key', { count: 1, firstFailedAt: now });
        isAccessBlocked('warm-key', 'warm-token', now);
        const limit = MAX_TRACKED;
        let peak = 0;
        // 次数跟着常量走：常量调大也一定能撞到触发线，不会出现「循环没跑够所以没裁」的静默失效。
        for (let index = 0; index < limit * 5; index += 1) {
            recordAccessFailure(`flood-key-${index}`, `flood-token-${index}`, now);
            peak = Math.max(peak, accessFailureBucketCountForTests());
        }

        // 每次调用返回后的可观测峰值（调用内部插入先于裁剪，瞬时能到 2*limit+1）：
        // 触发线是 2*limit，插入后立刻裁回 limit+1。放宽触发线到 3*limit 这里就会顶到 3*limit 而变红。
        assert.ok(peak <= limit * 2, `表大小峰值 ${peak} 越过了触发线`);
        // 结尾必须真的裁过：没裁的话表会一直长到 limit*5，这里和上面的上界都会红。
        assert.equal(accessFailureBucketCountForTests(), limit + 1, '洪水结束时表应正好在裁剪目标上');
    });

    it('reserves capacity for in-window sources when active blocks fill the table', () => {
        const now = Date.now();
        for (let index = 0; index < 2000; index += 1) {
            primeAccessFailureForTests(`b-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }
        primeAccessFailureForTests('new-a', { count: 9, firstFailedAt: now });

        recordAccessFailure('new-b', 'token-b', now);
        recordAccessFailure('new-a', 'token-a', now);

        assert.equal(accessFailureBucketCountForTests(), 502, '裁剪后只留一半活跃封禁与窗口内来源');
        assert.equal(isAccessBlocked('new-a', 'token-a', now), true, '窗口内来源的名额不能被活跃封禁占光');
    });

    it('keeps an old active token block when a flood of in-window tokens fills the table', () => {
        const now = Date.now();
        primeTokenAccessFailureForTests('old-blocked-token', {
            count: 100,
            firstFailedAt: now - 1000,
            blockedUntil: now + 10 * 60_000
        });
        for (let index = 0; index < 2000; index += 1) {
            primeTokenAccessFailureForTests(`fresh-${index}`, { count: 1, firstFailedAt: now });
        }

        recordAccessFailure('flood-source', 'fresh-new-token', now);

        assert.equal(tokenAccessFailureBucketCountForTests(), 1001, 'token 表越过触发线后要回到有界');
        assert.equal(
            isAccessBlocked('flood-source', 'old-blocked-token', now),
            true,
            '窗口内洪水不能把还在封禁中的旧桶挤掉'
        );

        // 窗口内条目丢最老留最新：最新的还带 1 次计数，再失败 99 次就到门槛。
        for (let attempt = 0; attempt < 99; attempt += 1) {
            recordAccessFailure(`kept-source-${attempt}`, 'fresh-1999', now);
        }
        assert.equal(isAccessBlocked('kept-source-0', 'fresh-1999', now), true, '最新的窗口内 token 要保留');
        // 最老的已经被丢掉，重新累计 99 次还差一次才到门槛。
        for (let attempt = 0; attempt < 99; attempt += 1) {
            recordAccessFailure(`dropped-source-${attempt}`, 'fresh-0', now);
        }
        assert.equal(isAccessBlocked('dropped-source-0', 'fresh-0', now), false, '最老的窗口内 token 应被丢掉');
    });

    it('keeps a keepKey that is already an active block when the table is trimmed', () => {
        const now = Date.now();
        for (let index = 0; index < 2000; index += 1) {
            primeAccessFailureForTests(`b-${index}`, {
                count: 10,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }
        primeAccessFailureForTests('hot-key', {
            count: 10,
            firstFailedAt: now - 1000,
            blockedUntil: now + 10 * 60_000
        });

        recordAccessFailure('hot-key', 'hot-token', now);

        assert.equal(accessFailureBucketCountForTests(), 501, '裁剪后只留一半活跃封禁加 keepKey');
        assert.equal(isAccessBlocked('hot-key', 'hot-token', now), true, '活跃封禁的 keepKey 不能被裁掉');
    });

    it('drops expired buckets during a single trim pass above the trim trigger', () => {
        const now = Date.now();
        // 先把节流计时器推到刚刚扫过，确保触发裁剪时过期桶仍在表里。
        isAccessBlocked('warm-key', 'warm-token', now);
        for (let index = 0; index < 2000; index += 1) {
            primeAccessFailureForTests(`fresh-${index}`, { count: 1, firstFailedAt: now });
        }
        primeAccessFailureForTests('stale-unblocked', { count: 1, firstFailedAt: now - 2 * 60 * 60_000 });
        primeAccessFailureForTests('expired-block', {
            count: 10,
            firstFailedAt: now - 20 * 60_000,
            blockedUntil: now - 1000
        });

        recordAccessFailure('new-key', 'new-token', now);

        assert.equal(accessFailureBucketCountForTests(), 1001, '裁剪后回到 limit + keepKey');
        assert.equal(accessFailureHasKeyForTests('stale-unblocked'), false, '过期未封禁桶要被清掉');
        assert.equal(accessFailureHasKeyForTests('expired-block'), false, '封禁到期的桶要被清掉');
        assert.equal(accessFailureHasKeyForTests('fresh-1999'), true, '窗口内最新的桶要留下');
    });

    it('prunes again after a clock rollback instead of stalling', () => {
        const now = Date.now();
        isAccessBlocked('warm-key', 'warm-token', now);
        primeAccessFailureForTests('stale-key', { count: 1, firstFailedAt: now - 2 * 60 * 60_000 });

        isAccessBlocked('backward-key', 'backward-token', now - 60_000);
        assert.equal(accessFailureBucketCountForTests(), 0, '时钟回拨也应触发清理');
    });

    it('keeps an active block even when the counting window has moved on', () => {
        const now = Date.now();
        recordAccessFailure('stale-block', 'stale-token', now);
        const later = now + 10 * 60_000;
        for (let attempt = 1; attempt < 10; attempt += 1) {
            recordAccessFailure('stale-block', 'stale-token', later);
        }
        assert.equal(isAccessBlocked('stale-block', 'stale-token', later), true, '第 10 次失败后封禁');

        // firstFailedAt 已超过 15 分钟窗口，但 blockedUntil 还有效：再失败一次不能把封禁清掉。
        const afterWindow = now + 20 * 60_000;
        recordAccessFailure('stale-block', 'stale-token', afterWindow);
        assert.equal(isAccessBlocked('stale-block', 'stale-token', afterWindow), true, '活跃封禁不能被计数窗口重置');
    });

    it('blocks exactly at the source threshold and keeps the 9th attempt unblocked', () => {
        const now = Date.now();
        for (let attempt = 1; attempt <= 9; attempt += 1) {
            recordAccessFailure('edge-key', 'edge-token', now);
        }
        assert.equal(isAccessBlocked('edge-key', 'edge-token', now), false, '第 9 次还不到门槛');

        recordAccessFailure('edge-key', 'edge-token', now);
        assert.equal(isAccessBlocked('edge-key', 'edge-token', now), true, '第 10 次必须封禁');
    });

    it('blocks a token exactly at its global threshold', () => {
        const now = Date.now();
        for (let attempt = 1; attempt <= 99; attempt += 1) {
            recordAccessFailure(`edge-source-${attempt}`, 'edge-global-token', now);
        }
        assert.equal(isAccessBlocked('edge-source-0', 'edge-global-token', now), false, '第 99 次还不到 token 门槛');

        recordAccessFailure('edge-source-99', 'edge-global-token', now);
        assert.equal(isAccessBlocked('edge-source-0', 'edge-global-token', now), true, '第 100 次必须封禁 token');
    });

    it('clears only the source bucket on a successful visit', () => {
        const now = Date.now();
        for (let attempt = 0; attempt < 10; attempt += 1) {
            recordAccessFailure('clear-key', 'clear-token', now);
        }

        clearAccessFailure('clear-key');

        assert.equal(accessFailureBucketCountForTests(), 0, '成功访问要清掉来源桶');
        assert.equal(tokenAccessFailureBucketCountForTests(), 1, '不能顺手清掉 token 全局桶');
    });

    it('lets a block expire once its window has passed', () => {
        const now = Date.now();
        for (let attempt = 0; attempt < 10; attempt += 1) {
            recordAccessFailure('expire-key', 'expire-token', now);
        }
        assert.equal(isAccessBlocked('expire-key', 'expire-token', now), true);

        const later = now + 15 * 60_000 + 1;
        assert.equal(isAccessBlocked('expire-key', 'expire-token', later), false, '封禁窗口过后必须解封');
        assert.equal(accessFailureBucketCountForTests(), 0, '过期桶要顺手删掉');
        assert.equal(tokenAccessFailureBucketCountForTests(), 0, 'token 桶也要顺手删掉');
    });

    it('keeps a stale bucket until the 60s prune interval actually elapses', () => {
        const now = Date.now();
        isAccessBlocked('warm-key', 'warm-token', now);
        primeAccessFailureForTests('stale-key', { count: 1, firstFailedAt: now - 2 * 60 * 60_000 });

        isAccessBlocked('other-key', 'other-token', now + 59_000);
        assert.equal(accessFailureBucketCountForTests(), 1, '不到 60 秒不能清');

        isAccessBlocked('later-key', 'later-token', now + 61_000);
        assert.equal(accessFailureBucketCountForTests(), 0, '过了 60 秒必须清');
    });

    it('caps the per-token failure buckets and keeps counting a brand-new token', () => {
        const now = Date.now();
        for (let index = 0; index < 2000; index += 1) {
            primeTokenAccessFailureForTests(`flood-${index}`, { count: 1, firstFailedAt: now });
        }
        primeTokenAccessFailureForTests('locked-token', {
            count: 100,
            firstFailedAt: now - 1000,
            blockedUntil: now + 60_000
        });

        recordAccessFailure('any-key', 'brand-new-token', now);

        assert.equal(tokenAccessFailureBucketCountForTests(), 1001, 'token 桶越过触发线后要回到有界');
        assert.equal(isAccessBlocked('any-key', 'locked-token', now), true, '淘汰不能顺手解开还在封禁的 token');
        for (let attempt = 1; attempt < 100; attempt += 1) {
            recordAccessFailure(`any-key-${attempt}`, 'brand-new-token', now);
        }
        assert.equal(isAccessBlocked('any-key-99', 'brand-new-token', now), true, '新 token 要能攒到全局门槛');
    });

    it('keeps the brand-new token while evicting an old token block past the trim trigger', () => {
        const now = Date.now();
        for (let index = 0; index < 2000; index += 1) {
            primeTokenAccessFailureForTests(`blocked-token-${index}`, {
                count: 100,
                firstFailedAt: now - 1000,
                blockedUntil: now + 10 * 60_000
            });
        }

        recordAccessFailure('fresh-source', 'fresh-token', now);

        assert.equal(tokenAccessFailureBucketCountForTests(), 501, 'token 表越过触发线后要回到有界');
        assert.equal(isAccessBlocked('fresh-source', 'blocked-token-0', now), false, '最老的封禁要被淘汰');
        for (let attempt = 1; attempt < 100; attempt += 1) {
            recordAccessFailure(`fresh-source-${attempt}`, 'fresh-token', now);
        }
        assert.equal(isAccessBlocked('fresh-source-99', 'fresh-token', now), true, '新 token 不能被裁剪淘汰掉');
    });
});
