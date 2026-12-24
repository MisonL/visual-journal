import {
    consumeWriteRateLimit,
    getRequestRateWindow,
    MAX_TRACKED_CLIENTS,
    resetWriteRateLimitWindowsForTests,
    readRequestRateLimitConfig,
    RequestRateWindow,
    resolveClientKey
} from './request-rate-limit';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

describe('readRequestRateLimitConfig', () => {
    it('默认给到 60 次 / 60 秒，并允许用环境变量覆盖', () => {
        assert.deepEqual(readRequestRateLimitConfig({}), { max: 60, windowMs: 60_000 });
        assert.deepEqual(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: '5', VJ_RATE_LIMIT_WINDOW_MS: '1000' }), {
            max: 5,
            windowMs: 1000
        });
    });

    it('数字非法时回退默认值，显式关闭时返回 null', () => {
        assert.deepEqual(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: 'abc', VJ_RATE_LIMIT_WINDOW_MS: '-3' }), {
            max: 60,
            windowMs: 60_000
        });
        assert.equal(readRequestRateLimitConfig({ VJ_RATE_LIMIT_DISABLED: '1' }), null);
    });
});

describe('RequestRateWindow', () => {
    it('窗口内超过上限后拒绝，并给出 Retry-After 秒数', () => {
        let now = 1_000;
        const window = new RequestRateWindow({ max: 2, windowMs: 10_000 }, () => now);

        assert.deepEqual(window.consume('1.2.3.4'), { allowed: true });
        now = 2_000;
        assert.deepEqual(window.consume('1.2.3.4'), { allowed: true });
        now = 3_000;
        const decision = window.consume('1.2.3.4');
        assert.equal(decision.allowed, false);
        // 最早一次在 1000，窗口到 11000，当前 3000，还剩 8 秒。
        assert.equal(decision.allowed === false ? decision.retryAfterSeconds : 0, 8);
    });

    it('窗口滑过后重新放行', () => {
        let now = 0;
        const window = new RequestRateWindow({ max: 1, windowMs: 1_000 }, () => now);
        assert.equal(window.consume('a').allowed, true);
        assert.equal(window.consume('a').allowed, false);
        now = 1_001;
        assert.equal(window.consume('a').allowed, true);
    });

    it('不同客户端互不影响', () => {
        const window = new RequestRateWindow({ max: 1, windowMs: 60_000 }, () => 0);
        assert.equal(window.consume('a').allowed, true);
        assert.equal(window.consume('b').allowed, true);
        assert.equal(window.consume('a').allowed, false);
    });

    it('reset 后计数清零', () => {
        const window = new RequestRateWindow({ max: 1, windowMs: 60_000 }, () => 0);
        assert.equal(window.consume('a').allowed, true);
        window.reset();
        assert.equal(window.consume('a').allowed, true);
        assert.equal(window.trackedClients(), 1);
    });
});

describe('resolveClientKey', () => {
    it('按可信跳数取地址，客户端自带的最左值不能当身份', () => {
        // 可信 1 跳（默认）：代理追加在右端，最右值才是它看到的真实来源。
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': '10.0.0.9, 203.0.113.9' }), 1), '203.0.113.9');
        // 可信 2 跳：跳过代理自己追加的那一跳。
        assert.equal(
            resolveClientKey(new Headers({ 'x-forwarded-for': '10.0.0.9, 203.0.113.9, 172.16.0.5' }), 2),
            '203.0.113.9'
        );
        assert.equal(resolveClientKey(new Headers({ 'x-real-ip': '198.51.100.7' })), '198.51.100.7');
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for=192.0.2.60;proto=http' })), '192.0.2.60');
        assert.equal(resolveClientKey(new Headers()), 'unknown');
    });

    it('没有可信代理时忽略所有转发头', () => {
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': '10.0.0.9' }), 0), 'unknown');
        assert.equal(resolveClientKey(new Headers({ 'x-real-ip': '10.0.0.9' }), 0), 'unknown');
    });
});

describe('淘汰策略', () => {
    it('被拒绝的客户端不会被批量新 key 顶掉', () => {
        const window = new RequestRateWindow({ max: 2, windowMs: 1_000_000 }, () => 0);
        assert.equal(window.consume('victim').allowed, true);
        assert.equal(window.consume('victim').allowed, true);
        assert.equal(window.consume('victim').allowed, false);

        // 塞满追踪表：拒绝路径也要刷新 LRU；表满后不再淘汰活跃桶，新来源先被挡下。
        for (let index = 0; index < 6_000; index += 1) window.consume(`flood-${index}`);

        assert.equal(window.consume('victim').allowed, false, '活跃桶不能被淘汰重置');
        assert.equal(window.trackedClients() <= 5_000, true, '追踪表必须有上限');
        assert.equal(window.consume('brand-new-client').allowed, false, '表满时新来源先被挡下');
    });
});

describe('getRequestRateWindow', () => {
    it('配置变化时重建窗口，关闭时返回 null', () => {
        const first = getRequestRateWindow({ VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '1000' });
        assert.ok(first);
        assert.equal(first.consume('a').allowed, true);
        assert.equal(first.consume('a').allowed, false);

        const second = getRequestRateWindow({ VJ_RATE_LIMIT_MAX: '5', VJ_RATE_LIMIT_WINDOW_MS: '1000' });
        assert.ok(second);
        assert.notEqual(second, first);
        assert.equal(second.consume('a').allowed, true);

        assert.equal(getRequestRateWindow({ VJ_RATE_LIMIT_DISABLED: '1' }), null);
    });
});

describe('consumeWriteRateLimit', () => {
    const headersFor = (ip: string) => new Headers({ 'x-forwarded-for': `${ip}` });

    it('按来源限到配置上限后开始拒绝，并给出 retry-after', () => {
        const env = { VJ_RATE_LIMIT_MAX: '2', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        assert.equal(consumeWriteRateLimit(headersFor('203.0.113.7'), 'feedback', env), null);
        assert.equal(consumeWriteRateLimit(headersFor('203.0.113.7'), 'feedback', env), null);
        const blocked = consumeWriteRateLimit(headersFor('203.0.113.7'), 'feedback', env);
        assert.ok(blocked, '第三次必须被挡下，否则写接口等于没有速率上限');
        assert.ok(blocked.retryAfterSeconds >= 1, '要给出可重试等待时间');
    });

    it('按 scope 分桶：批量上传不该把反馈写入挤到同一条额度上', () => {
        const env = { VJ_RATE_LIMIT_MAX: '2', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        assert.equal(consumeWriteRateLimit(headersFor('203.0.113.8'), 'feedback', env), null);
        assert.equal(consumeWriteRateLimit(headersFor('203.0.113.8'), 'feedback', env), null);
        assert.ok(consumeWriteRateLimit(headersFor('203.0.113.8'), 'feedback', env));
        assert.equal(
            consumeWriteRateLimit(headersFor('203.0.113.8'), 'image-delete', env),
            null,
            '另一个写接口应当有自己的额度'
        );
    });

    it('显式关闭限流时写闸一起放行', () => {
        // VJ_RATE_LIMIT_MAX=0 不是关闭（读作「未配」，回落默认 60），真正的开关是
        // VJ_RATE_LIMIT_DISABLED=1；用它钉「关闭即放行」才与实现口径一致。
        assert.equal(
            consumeWriteRateLimit(headersFor('203.0.113.9'), 'feedback', { VJ_RATE_LIMIT_DISABLED: '1' }),
            null
        );
    });

    it('小数上限不会被 floor 成 0 而把所有请求挡死', () => {
        // max=0 时判定式是 recent.length >= 0，恒真——生成与两个写接口每一发都 429 且永不自愈。
        assert.deepEqual(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: '0.5' }), { max: 60, windowMs: 60_000 });
        assert.deepEqual(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: '1.5' }), { max: 60, windowMs: 60_000 });
    });

    it('每个写接口有自己的窗口实例，来源表容量不互相外溢', () => {
        // 共用一个实例时，隔离的只是每键额度：把表填到 MAX_TRACKED_CLIENTS 之后，
        // 所有新来源（含计费生成）会被统一挡下——未鉴权的洪水就能停掉整条生成入口。
        const env = { VJ_RATE_LIMIT_MAX: '2', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        for (let index = 0; index < MAX_TRACKED_CLIENTS; index += 1) {
            consumeWriteRateLimit(headersFor(`10.${(index >> 8) & 255}.${index & 255}`), 'feedback', env);
        }
        const generation = getRequestRateWindow(env);
        assert.ok(generation, '生成窗口应当仍在');
        assert.equal(
            generation.consume('203.0.113.123').allowed,
            true,
            '反馈侧把来源表打满，不该顺带把生成入口的新来源全挡掉'
        );
    });

    it('来源键里的分隔符被编码，伪造不出别的 scope 的桶', () => {
        const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        // 攻击者在转发头里塞一个冒号，想让 feedback 的计数落到 image-delete 的桶上。
        const forged = new Headers({ 'x-forwarded-for': 'image-delete:198.51.100.7' });
        assert.equal(consumeWriteRateLimit(forged, 'feedback', env), null);
        assert.ok(consumeWriteRateLimit(forged, 'feedback', env), '同键第二次应当被自己的桶挡住');
        assert.equal(
            consumeWriteRateLimit(headersFor('198.51.100.7'), 'image-delete', env),
            null,
            '另一个 scope 不该被伪造出来的键提前打满'
        );
    });
});

describe('write windows 缓存隔离', () => {
    afterEach(() => resetWriteRateLimitWindowsForTests());

    it('每个 scope 的实例独立，且按配置签名重建', () => {
        const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        assert.equal(consumeWriteRateLimit(new Headers({ 'x-forwarded-for': '203.0.113.77' }), 'feedback', env), null);
        assert.ok(consumeWriteRateLimit(new Headers({ 'x-forwarded-for': '203.0.113.77' }), 'feedback', env));
        // 额度调宽之后同一个来源应立刻可用（签名变化即重建实例，不会读到旧额度）。
        const wider = { VJ_RATE_LIMIT_MAX: '5', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        assert.equal(
            consumeWriteRateLimit(new Headers({ 'x-forwarded-for': '203.0.113.77' }), 'feedback', wider),
            null,
            '配置变化后不该继续用旧窗口'
        );
    });
});
