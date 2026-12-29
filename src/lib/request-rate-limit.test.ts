import { resetConfigWarningsForTests } from './config-warning';
import {
    consumeWriteRateLimit,
    getRequestRateWindow,
    MAX_TRACKED_CLIENTS,
    resetWriteRateLimitWindowsForTests,
    readTrustedProxyHops,
    readRequestRateLimitConfig,
    resolveWriteGlobalBucketMax,
    RequestRateWindow,
    resolveClientKey
} from './request-rate-limit';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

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

describe('写接口全局桶的容量', () => {
    it('每键额度乘十倍后封顶在十万，不让单键数组涨到百万级', () => {
        // auth 那边的联合上界是 MAX_GLOBAL_BUCKET_CAPACITY = 100000（auth-attempt-limit.ts）；
        // 写接口的全局桶 = 每键上限 × 10，默认 60 → 600 没问题，但 VJ_RATE_LIMIT_MAX 允许到 100000
        // （run-tests.mjs:23 甚至会预置 1000000 → 夹到 100000），乘完是 1,000,000 个时间戳，
        // 每次 consume/wouldExceed 都要全量 filter 一次。
        assert.equal(resolveWriteGlobalBucketMax(60), 600);
        assert.equal(resolveWriteGlobalBucketMax(100_000), 100_000);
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
        // `Forwarded` 必须与 XFF 同规则：从右端数 hops 个，不能取正则命中的第一个。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=198.51.100.99, for=203.0.113.7;proto=https' }), 1),
            '203.0.113.7'
        );
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for="[2001:db8::1]", for=203.0.113.8, for=203.0.113.9' }), 2),
            '203.0.113.8'
        );
        // 引号里的逗号是一个元素的一部分，不能当分隔符切开（RFC7239 的 for 允许写双栈地址）：
        // 取 2 跳才会踩到那个合并元素，按朴素逗号拆分会切出更多元素、从右数落到别处。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for="[2001:db8::1], 192.0.2.43", for=203.0.113.12' }), 2),
            '[2001:db8::1], 192.0.2.43'
        );
        // 没有 for= 的元素同样占一跳：`for=…, by=node` 的最后一跳是那个 by 元素，
        // 取不到地址就归共享桶，不能把它丢掉、退回去取客户端自己填的最左项。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=198.51.100.99, by=node;proto=https' }), 1),
            'unknown'
        );
        // 元素内参数无序：`for=` 不在开头也要取到，只有 `by=` 的元素才取不到。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=203.0.113.30, by=node;for=203.0.113.31' }), 1),
            '203.0.113.31'
        );
        // 转义引号不结束 quoted-string：那个逗号还在值里，整段只算一跳。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for="a\\"b, c", for=203.0.113.13' }), 1),
            '203.0.113.13'
        );
        // 引号没闭合时整条头按不可信处理：被吞掉逗号的这一段不能当客户端身份。
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for="198.51.100.7, for=203.0.113.14' }), 1), 'unknown');
        // 转义引号不结束 quoted-string：`a\"b, c` 是一跳里的一个值，不是两跳。
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for="a\\"b, c", for=203.0.113.13' }), 2), 'a\\"b, c');
        // 有元素引号没闭合就整条头作废：客户端只要尾巴上挂一个开引号，
        // 就能把「合并后的一跳」当成自己的身份，不能照旧取那一段。
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for="[a, b]", for="unclosed' }), 2), 'unknown');
        // 空元素不算一跳：客户端用尾随逗号把段数垫到跳数，守卫就会放行并取回它自己写的 for=。
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for=198.51.100.66,' }), 2), 'unknown');
        // 参数名不能跨过 `;`：`x;y;for=a` 是三个参数，不能因为第一个等号在 `for` 那里就把
        // `x;y;for` 整串当成名字，否则这一跳会被判成「没有 for=」并进共享桶。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=203.0.113.40, x;y;for=203.0.113.41' }), 1),
            '203.0.113.41'
        );
        // 元素开头的空参数段同理：跳过它继续解析后面的 `for`，而不是把名字写成 `;for`。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=203.0.113.42, ;for=203.0.113.43' }), 1),
            '203.0.113.43'
        );
        // 元素里必须是以 `for=` 开头的参数，不能被 `by=1for=2` 这种拼接骗出一个地址。
        // 参数顺序不影响取值：`for=` 不必是元素的第一个参数（RFC7239 里元素内参数无序）。
        assert.equal(
            resolveClientKey(
                new Headers({
                    forwarded: 'for=198.51.100.70;proto=https, proto=https;for=203.0.113.22, by=node;for=203.0.113.21'
                }),
                2
            ),
            '203.0.113.22'
        );
        assert.equal(resolveClientKey(new Headers({ forwarded: 'by=1for=2, for=203.0.113.20' }), 2), 'unknown');
        // `for=` 存在但值为空同样是「拿不到地址」：归共享桶，不去取更左那一跳（那是客户端自己写的）。
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for=203.0.113.50, for=""' }), 1), 'unknown');
        // 回落顺序本身：X-Real-IP 在 `Forwarded` 之前，所以带该头时轮不到 Forwarded 的规则说话。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=203.0.113.50', 'x-real-ip': '198.51.100.88' }), 1),
            '198.51.100.88'
        );
        // 运维要靠这一条告警区分「那一跳没写 for=」与「写了但值为空」，所以钉的是真正打出来的
        // 那行日志（可观测面），不是源码里的字符串。去重键不含字面量，先清一次状态免得依赖用例顺序。
        resetConfigWarningsForTests();
        const warnings: string[] = [];
        const originalWarn = console.warn;
        console.warn = (message?: unknown) => {
            warnings.push(String(message));
        };
        try {
            resolveClientKey(new Headers({ forwarded: 'for=""' }), 1);
        } finally {
            console.warn = originalWarn;
        }
        assert.match(warnings.join('\n'), /没有 for= 地址（缺参数或值为空）/);
        // 参数名按 RFC7239 大小写不敏感：反代发 `For=`/`FOR=` 时不能悄悄把所有人并进共享桶。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'For="[2001:db8::1], 192.0.2.7"' }), 1),
            '[2001:db8::1], 192.0.2.7'
        );
        // 无值参数只吃掉自己那一段：去掉「名字不能越过 `;`」这条守卫时，`x;y;for=` 会被读成
        // 一个叫 `x;y;for` 的参数，这一跳就变成「没有 for=」并进共享桶。
        assert.equal(
            resolveClientKey(new Headers({ forwarded: 'for=203.0.113.44, ident;y;for=203.0.113.45' }), 1),
            '203.0.113.45'
        );
        // 段数少于跳数时与 XFF 同一处置：整条头归共享桶，不去取客户端填的最左项。
        assert.equal(resolveClientKey(new Headers({ forwarded: 'for=198.51.100.99' }), 2), 'unknown');
        // 头存在但拆完是空段（只有逗号/空白）按「没有这个头」处理：回落到 X-Real-IP，不算短链，
        // 也不打 rate-limit:hops:chain（与 .env.example 和 resolveClientKey 的注释同一口径）。
        assert.equal(
            resolveClientKey(new Headers({ 'x-forwarded-for': ' , ', 'x-real-ip': '198.51.100.8' }), 1),
            '198.51.100.8'
        );
        assert.equal(resolveClientKey(new Headers()), 'unknown');
    });

    it('没有可信代理时忽略所有转发头', () => {
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': '10.0.0.9' }), 0), 'unknown');
        assert.equal(resolveClientKey(new Headers({ 'x-real-ip': '10.0.0.9' }), 0), 'unknown');
    });

    it('转发链比配置的跳数短时不取客户端可控的最左一项', () => {
        // 配置 3 跳但 XFF 只有两段：length - hops 被 max(0, …) 夹到 0，取到的是最左项，
        // 而那一项正是客户端自己填的；链短于跳数时整条链都不可信，归共享桶。
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': '198.51.100.1, 203.0.113.7' }), 3), 'unknown');
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': '198.51.100.1' }), 2), 'unknown');
        // 链长恰好等于跳数时最左项确实由最外层代理追加，照旧取它。
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': 'a, b, c' }), 3), 'a');
        assert.equal(resolveClientKey(new Headers({ 'x-forwarded-for': 'a, b, c' }), 2), 'b');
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
    // 写闸的窗口是模块级缓存，用例之间必须各自清干净：灌表那条一旦把来源表填满，
    // 后面任何用例都会跑在「已经打满」的状态上，红得很随机。
    beforeEach(() => resetWriteRateLimitWindowsForTests());
    afterEach(() => resetWriteRateLimitWindowsForTests());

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

    it('显式关闭限流时写闸放行，并丢掉已累积的计数', () => {
        // VJ_RATE_LIMIT_MAX=0 不是关闭（读作「未配」，回落默认 60），真正的开关是
        // VJ_RATE_LIMIT_DISABLED=1。它与 auth-attempt-limit 的关闭语义一致：关闭时冲刷窗口，
        // 因为那是「先应急放行」的开关，重新打开后不该从关闭前的计数继续背债。
        const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        assert.equal(consumeWriteRateLimit(headersFor('203.0.113.9'), 'feedback', env), null);
        assert.ok(consumeWriteRateLimit(headersFor('203.0.113.9'), 'feedback', env), '前置：同来源第二次应被挡');

        const disabled = { ...env, VJ_RATE_LIMIT_DISABLED: '1' };
        assert.equal(consumeWriteRateLimit(headersFor('203.0.113.9'), 'feedback', disabled), null);
        assert.equal(
            consumeWriteRateLimit(headersFor('203.0.113.9'), 'feedback', env),
            null,
            '关闭态应当冲刷窗口：重新打开后同一来源从零开始，而不是接着被关之前的计数被挡'
        );
    });

    it('离谱的配置值夹到有界上界，不会把闸变成摆设或报出天方夜谭的退避', () => {
        // max=1e9 等于没有上限；window=1e12 会让 Retry-After 报「三十一世纪」。
        // 越界一律夹到上界，不按未配回落：`scripts/run-tests.mjs:23` 会把 VJ_RATE_LIMIT_MAX
        // 预置成 1000000（意图是「整套测试不要限流」），回落默认等于把它收成 60，
        // 实测让整轮 npm test 红出 33 条 429。宽松方向夹取才不会再伤到这类调用方。
        assert.equal(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: '1000000' })?.max, 100_000);
        assert.equal(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: '1000000000' })?.max, 100_000);
        assert.equal(readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: '5000' })?.max, 5000);
        assert.equal(readRequestRateLimitConfig({ VJ_RATE_LIMIT_WINDOW_MS: '1000000000000' })?.windowMs, 86_400_000);
        // 窗口按「一天」封顶，合法的大窗口不能被同一个上限误杀。
        assert.equal(readRequestRateLimitConfig({ VJ_RATE_LIMIT_WINDOW_MS: '3600000' })?.windowMs, 3_600_000);
    });

    it('写侧非法值也出声，不再只有越界那一条', () => {
        // `c21b4f6` 之前只有夹取分支告警，非法分支直接 return undefined：`VJ_RATE_LIMIT_MAX=two`
        // 静默回落默认 60，日志里查不到是这个键写错。
        resetWriteRateLimitWindowsForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            for (let index = 0; index < 20; index += 1) {
                assert.equal(
                    readRequestRateLimitConfig({ VJ_RATE_LIMIT_MAX: 'two', VJ_RATE_LIMIT_WINDOW_MS: '-5' })?.max,
                    60
                );
            }
        } finally {
            console.warn = original;
        }
        assert.equal(warnings.length, 2, `两个非法键应各告警一次，实际 ${warnings.length} 行`);
        assert.match(warnings.join('\n'), /VJ_RATE_LIMIT_MAX=two/);
        assert.match(warnings.join('\n'), /VJ_RATE_LIMIT_WINDOW_MS=-5/);
    });

    it('可信代理跳数有上界，超过按未配回落 1 并告警', () => {
        resetWriteRateLimitWindowsForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            assert.equal(readTrustedProxyHops({ VJ_TRUSTED_PROXY_HOPS: '8' }), 8);
            assert.equal(readTrustedProxyHops({ VJ_TRUSTED_PROXY_HOPS: '9' }), 1);
            // '-0' 也是带负号的非法值：Number('-0') 是 -0，既不 <0 也不 >8，
            // 不单独判就会静默当 0（全站合桶且无告警），与「负数回落 1 并告警」相反。
            assert.equal(readTrustedProxyHops({ VJ_TRUSTED_PROXY_HOPS: '-0' }), 1);
        } finally {
            console.warn = original;
        }
        assert.equal(warnings.length, 1, `跳数越界应只告警一次，实际 ${warnings.length} 行`);
        assert.match(warnings[0], /VJ_TRUSTED_PROXY_HOPS=9/);
    });

    it('可信代理跳数写错也会出声，并且只出一次', () => {
        // 这个旋钮决定限流键取 XFF 里的哪一项，写错等于把额度记到错误的来源上。
        // 原来它是整个文件里唯一一处静默回落：额度旋钮都告警了，它没有。
        resetWriteRateLimitWindowsForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            for (let index = 0; index < 30; index += 1) {
                assert.equal(readTrustedProxyHops({ VJ_TRUSTED_PROXY_HOPS: 'two' }), 1);
            }
            assert.equal(readTrustedProxyHops({ VJ_TRUSTED_PROXY_HOPS: '2' }), 2);
            assert.equal(readTrustedProxyHops({ VJ_TRUSTED_PROXY_HOPS: '-1' }), 1);
        } finally {
            console.warn = original;
        }
        // 键是「哪个旋钮」而不是「填了什么」：同一旋钮不管写错几次只说一次（否则两个只差尾数的
        // 超长值会因截断折叠成同一条而漏报），30 次读取也只有一行。
        assert.equal(warnings.length, 1, `跳数旋钮应只告警一次，实际 ${warnings.length} 行`);
        assert.match(warnings[0], /VJ_TRUSTED_PROXY_HOPS=two/);
    });

    it('同一个越界值只告警一次，不在请求热路径上刷日志', { concurrency: false }, () => {
        // 配置读取每个请求都会走；越界值如果逐请求 console.warn，会把 300 条日志环直接冲光。
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            for (let index = 0; index < 50; index += 1) {
                // 与本 describe 的 beforeEach/afterEach 重置配合：去重键不含字面量，所以这条不依赖
                // 「恰好没有别人用过这个值」——`e9007e7` 判定过那种靠挑字面量规避顺序耦合的写法。
                readRequestRateLimitConfig({ VJ_RATE_LIMIT_WINDOW_MS: '999999999999' });
            }
        } finally {
            console.warn = original;
        }
        assert.equal(warnings.length, 1, `越界告警应当只打一次，实际 ${warnings.length} 次`);
        assert.match(warnings[0], /上界/);
    });

    it('小数上限不会被 floor 成 0 而把所有请求挡死', () => {
        // max=0 时判定式是 recent.length >= 0，恒真——生成与所有写接口每一发都 429 且永不自愈。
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

    it('单个来源超额不该把同 scope 的其他人一起锁死', () => {
        // 被来源桶挡下的请求如果也记全局槽，一个 while 循环（或前端自动重试）灌满
        // max×10 次就能让整条写接口对所有新用户 429——门槛比「伪造 5000 个来源」低一个量级。
        const env = { VJ_RATE_LIMIT_MAX: '2', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        for (let index = 0; index < 20; index += 1) {
            consumeWriteRateLimit(headersFor('198.51.100.9'), 'feedback', env);
        }
        assert.equal(
            consumeWriteRateLimit(headersFor('198.51.100.10'), 'feedback', env),
            null,
            '攻击者自己的超额不该耗尽全局兜底桶：新来源仍应放行'
        );
    });

    it('轮换伪造来源绕不过去：每个 scope 也有全局兜底桶', () => {
        // 直连部署下来源键完全由客户端挑（auth-attempt-limit.ts:13-16 早就承认这点），
        // 只按来源限流等于对愿意换 IP 的攻击者不设上限。全局桶 ×10 兜住总量。
        const env = { VJ_RATE_LIMIT_MAX: '1', VJ_RATE_LIMIT_WINDOW_MS: '60000' };
        resetWriteRateLimitWindowsForTests();
        for (let index = 0; index < 10; index += 1) {
            assert.equal(
                consumeWriteRateLimit(headersFor(`192.0.2.${index + 1}`), 'image-delete', env),
                null,
                `第 ${index + 1} 个新来源不该被自己的桶挡（来源桶各自独立）`
            );
        }
        assert.ok(
            consumeWriteRateLimit(headersFor('192.0.2.200'), 'image-delete', env),
            '来源桶全空却把总量兜满后，新来源必须被全局桶挡下'
        );
        assert.equal(
            consumeWriteRateLimit(headersFor('192.0.2.201'), 'feedback', env),
            null,
            '另一个 scope 的全局桶是独立的，不该被这边打满拖累'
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
    // 两个钩子都要：只留 afterEach 等于靠「上一个 describe 恰好排在前面」维持隔离，
    // 用例顺序一变就会跨 describe 串状态。
    beforeEach(() => resetWriteRateLimitWindowsForTests());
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
