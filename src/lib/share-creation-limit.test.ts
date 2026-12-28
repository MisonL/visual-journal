import {
    MAX_SHARE_CREATIONS_PER_WINDOW,
    SHARE_CREATION_WINDOW_MS,
    readShareCreationMax,
    resolveShareCreationGlobalMax,
    shareCreationSlotExceeded,
    resetShareCreationLimitsForTests,
    resolveShareCreationKey,
    tryConsumeShareCreation
} from './share-creation-limit';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

beforeEach(() => resetShareCreationLimitsForTests());

describe('share creation limit', () => {
    it('allows creations up to the window limit and then refuses', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            assert.equal(tryConsumeShareCreation('1.2.3.4', now), true, `第 ${index + 1} 次应放行`);
        }
        assert.equal(tryConsumeShareCreation('1.2.3.4', now), false);
    });

    it('refills once the window has passed', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            assert.equal(tryConsumeShareCreation('1.2.3.4', now), true);
        }
        assert.equal(tryConsumeShareCreation('1.2.3.4', now), false);
        assert.equal(tryConsumeShareCreation('1.2.3.4', now + SHARE_CREATION_WINDOW_MS + 1), true);
    });

    it('counts each caller separately', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            assert.equal(tryConsumeShareCreation('1.2.3.4', now), true);
        }
        assert.equal(tryConsumeShareCreation('1.2.3.4', now), false);
        assert.equal(tryConsumeShareCreation('5.6.7.8', now), true);
    });

    it('caps spoofed sources through the global fallback bucket', () => {
        const now = 1_700_000_000_000;
        // max = 1 → 全局桶 10 份：换 10 个来源各占一次后，第 11 个来源也被拒。
        for (let index = 1; index <= 10; index += 1) {
            assert.equal(tryConsumeShareCreation(`10.0.0.${index}`, now, 1), true, `第 ${index} 个来源应放行`);
        }
        assert.equal(tryConsumeShareCreation('10.0.0.250', now, 1), false);
    });

    it('does not spend a source slot while the global bucket is full', () => {
        const now = 1_700_000_000_000;
        // max=1 → 全局 10：t0 用 10 个来源打满全局。
        for (let index = 1; index <= 10; index += 1) {
            assert.equal(tryConsumeShareCreation(`10.1.0.${index}`, now, 1), true);
        }
        // 受害者在 t0+1 撞上全局锁，被拒。
        const victim = '10.1.0.200';
        assert.equal(tryConsumeShareCreation(victim, now + 1, 1), false);
        // 关键：浏览器窗口与全局窗口交错。全局在 t0+W 到期，而受害者如果被白扣了
        // 槽位，它自己的窗口要到 (t0+1)+W 才到期——所以必须在 t0+W+1 检查：
        // 此时全局已恢复，旧实现下受害者仍被自己的槽位挡住（false），新实现直接放行。
        const afterGlobalExpiry = now + SHARE_CREATION_WINDOW_MS + 1;
        assert.equal(tryConsumeShareCreation(victim, afterGlobalExpiry, 1), true);
        assert.equal(tryConsumeShareCreation(victim, afterGlobalExpiry, 1), false);
    });

    it('does not let one client retrying past its own quota lock out everyone else', () => {
        const now = 1_700_000_000_000;
        // 同一来源打满自己的额度后继续重试：不得继续消耗全局槽位。
        for (let index = 0; index < 50; index += 1) {
            tryConsumeShareCreation('10.0.0.60', now, 1);
        }
        assert.equal(tryConsumeShareCreation('10.0.0.61', now, 1), true);
    });

    it('honours an explicit max and treats non-positive max as disabled', () => {
        const now = 1_700_000_000_000;
        assert.equal(tryConsumeShareCreation('2.2.2.2', now, 1), true);
        assert.equal(tryConsumeShareCreation('2.2.2.2', now, 1), false);
        assert.equal(tryConsumeShareCreation('3.3.3.3', now, 0), true);
    });

    it('reads the max from VJ_SHARE_CREATION_MAX with a safe default', () => {
        assert.equal(readShareCreationMax({}), MAX_SHARE_CREATIONS_PER_WINDOW);
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '5' }), 5);
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: 'abc' }), MAX_SHARE_CREATIONS_PER_WINDOW);
        // `0` 是文档写明的关闭值（`.env.example` 的分享段），但小数与负数不是：
        // 旧实现把 0.5 floor 成 0、把 -1 原样带过，两者都落进 `!(max > 0)` 的关闭分支，
        // 一个手滑就把创建配额整条关掉（fail-open），而 `.env.example` 只承诺 0 是关闭。
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '0' }), 0);
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '0.5' }), MAX_SHARE_CREATIONS_PER_WINDOW);
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '-1' }), MAX_SHARE_CREATIONS_PER_WINDOW);
        // -0 与另两个旋钮同一口径：既不是「0 = 关闭」，也不是合法正整数。
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '-0' }), MAX_SHARE_CREATIONS_PER_WINDOW);
        // 上界与写侧同源：没有夹逼时 1e9 会让每来源数组与全局桶一起失去界限。
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '100000' }), 100_000);
        assert.equal(readShareCreationMax({ VJ_SHARE_CREATION_MAX: '1000000000' }), 100_000);
    });

    it('global creation bucket multiplies by ten and shares the hundred-thousand cap', () => {
        assert.equal(resolveShareCreationGlobalMax(30), 300);
        assert.equal(resolveShareCreationGlobalMax(9_999), 99_990);
        assert.equal(resolveShareCreationGlobalMax(10_000), 100_000);
        assert.equal(resolveShareCreationGlobalMax(100_000), 100_000);
    });

    it('the pre-parse check uses the same capped global bucket as the consume path', () => {
        // 把同一个来源灌到封顶值：max=100000 时全局桶应当是十万而不是乘十后的一百万。
        // 旧写法在预检侧仍用 max * 10，这段区间里它会判「未满」，于是整份请求体先被解析、
        // 再在扣减侧被拒 —— 「解析前先看配额」这条守卫的 CPU 保护失效（实测本用例改前红）。
        const now = 1_700_000_000_000;
        resetShareCreationLimitsForTests();
        for (let i = 0; i < 100_000; i += 1) {
            tryConsumeShareCreation('4.4.4.4', now, 100_000);
        }
        // 换一个从没扣过的来源去查：只有全局桶能解释 true，来源桶满不算。
        assert.equal(shareCreationSlotExceeded('8.8.8.8', now, 100_000), true);
    });

    it('takes the trusted hop instead of the client controlled leftmost value', () => {
        // 客户端可以随便写最左边的 XFF：换一个就换一个桶，配额等于没有。
        const spoofed = new Request('http://localhost/api/shares', {
            headers: { 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }
        });
        assert.equal(resolveShareCreationKey(spoofed, { VJ_TRUSTED_PROXY_HOPS: '1' }), '9.9.9.9');
        // 没有转发头时统一归桶，避免靠伪造 header 绕开配额。
        assert.equal(resolveShareCreationKey(new Request('http://localhost/api/shares'), {}), 'unknown');
    });

    it('consumes the slot at check time so a burst cannot slip through one window', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            assert.equal(tryConsumeShareCreation('9.9.9.9', now), true, `第 ${index + 1} 次应放行`);
        }
        assert.equal(tryConsumeShareCreation('9.9.9.9', now), false);
    });
});
