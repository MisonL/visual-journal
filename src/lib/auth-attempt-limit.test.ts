import {
    clearAuthAttemptsForHeaders,
    enforceAuthAttemptLimitForHeaders,
    readAuthAttemptConfig,
    recordAuthFailureForHeaders,
    resetAuthAttemptLimitForTests
} from './auth-attempt-limit';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const headersFrom = (ip: string) => new Headers({ 'x-forwarded-for': ip });

describe('auth attempt limits', () => {
    afterEach(() => resetAuthAttemptLimitForTests());

    it('离谱的次数/窗口夹到有界上界，合法的大窗口不被误杀', () => {
        // 1e9 次等于没有上限，1e12 毫秒窗口会让 Retry-After 报出「三十一世纪」。
        // 越界往「更宽但仍有界」的方向夹：按未配回落会把刻意设大值求宽松的调用方反向收紧。
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '1000000000' }).max, 100_000);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_WINDOW_MS: '3600000' }).windowMs, 3_600_000);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_WINDOW_MS: '1000000000000' }).windowMs, 86_400_000);
        // 0 仍是文档写明的显式关闭开关，不能被上界逻辑一起吃掉。
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '0' }).max, 0);
    });

    it('越界告警按值去重、重置后能再打一次，且带得上变量名', () => {
        // 配置读取在每个请求的热路径上（一次登录最多走到 4 次），逐请求 console.warn 会
        // 在几分钟内冲光 300 条日志环；同时只打数值不按键名，运维不知道该查哪个变量。
        // 先制造一条历史告警再重置：钉住「重置确实清了去重集合」这件事本身——
        // `b7f4bfd` 把那行 clear 放在函数的右花括号外，成了模块顶层语句（只在 import 时跑一次），
        // 靠用例侥幸才绿；`7ae564c` 把它挪进函数体、`5b13636` 再挪到测试钩子，集合本身在
        // `9fb36f8` 起搬进 config-warning.ts。
        readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_WINDOW_MS: '777000000000' });
        resetAuthAttemptLimitForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            for (let index = 0; index < 40; index += 1) {
                // 用「不影响乘积」的两个键：max 一旦被夹到 100000，默认倍率 10 的乘积就会撞上
                // 联合上界，多出一条倒推告警，这条用例数到的行数就与它要钉的行为无关了。
                readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_WINDOW_MS: '200000000' });
                readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '50000' });
            }
            assert.equal(warnings.length, 2, `两个越界键应各告警一次，实际 ${warnings.length} 行`);
            // 重置后再读同一个越界值：必须再打一行，否则说明去重集合没被重置钩子清过。
            resetAuthAttemptLimitForTests();
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_WINDOW_MS: '777000000000' });
            assert.equal(
                warnings.length,
                3,
                `重置后同一个越界值应再告警一次，实际 ${warnings.length} 行——去重集合没被清`
            );
        } finally {
            console.warn = original;
        }
        assert.match(warnings.join('\n'), /VJ_AUTH_ATTEMPT_WINDOW_MS=200000000/);
        assert.match(warnings.join('\n'), /VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER=50000/);
    });

    it('关闭锁定的热路径不会把越界告警放回去', () => {
        // `resetCachedWindows()` 在 VJ_AUTH_ATTEMPT_MAX=0 的关闭分支上每个请求都要跑一次。
        // `5b13636` 之前那行 clear 曾被塞进那个函数（现集合在 `9fb36f8` 起的 `config-warning.ts`），
        // 这条把 clear 放回 resetCachedWindows 就会红（enforceAuthAttemptLimitForHeaders 走的正是那条）。
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            const env = { VJ_AUTH_ATTEMPT_MAX: '0', VJ_AUTH_ATTEMPT_WINDOW_MS: '666000000000' };
            const headers = new Headers({ 'x-forwarded-for': '203.0.113.77' });
            for (let index = 0; index < 20; index += 1) {
                enforceAuthAttemptLimitForHeaders(headers, env);
            }
        } finally {
            console.warn = original;
        }
        assert.equal(
            warnings.length,
            1,
            `关闭态每请求都在重放越界告警，实际 ${warnings.length} 行（去重被热路径清掉了）`
        );
        resetAuthAttemptLimitForTests();
    });

    it('越界告警印用户填的原文，不是解析后的数字', () => {
        // `1e9` / `5e4` / `+5000` 这类写法 Number() 都收，但运维在 .env 里看到的是原文。
        // `4f44c87` 之前那一处印的是解析值：写 5e4 时报「配置 …=50000」，与紧邻的联合告警
        // 「配置值 5e4」互相打脸——同一份配置两条日志两种口径。
        resetAuthAttemptLimitForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '1e9', VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '5e4' });
        } finally {
            console.warn = original;
        }
        const text = warnings.join('\n');
        assert.match(text, /VJ_AUTH_ATTEMPT_MAX=1e9 超出上界/);
        assert.match(text, /VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER=5e4 超出上界/);
        assert.doesNotMatch(text, /=1000000000 超出上界/);
        // 原文进日志必须有长度上限。`9fb36f8` 前一版的算术不对：喂 62 字符时不截断也只有 135 字符，
        // 断言 `< 200` 照样通过，等于这条从来没测过截断（而且空数组会让 every 恒真）。
        // 现在喂 200 个 9：不截断必然 >200，且先断明确实打出过一行，排除恒真。
        resetAuthAttemptLimitForTests();
        const longWarnings: string[] = [];
        console.warn = (...args: unknown[]) => longWarnings.push(args.join(' '));
        try {
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '9'.repeat(200) });
            // 联合告警印的是倍率的**原文**（不是夹取后的数），所以它也必须走同一个截断：
            // 否则换一项配置就能把日志环占满。这一行的去重键不同（旋钮 + 生效上限 + 倍率档），
            // 不会被本文件里读同一个键的上限用例吃掉。
            readAuthAttemptConfig({
                VJ_AUTH_ATTEMPT_MAX: '9'.repeat(200),
                VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '8'.repeat(200)
            });
        } finally {
            console.warn = original;
        }
        // 四行都是预期的：MAX 越界一行；夹到 100000 后默认倍率撞联合上界一行；
        // 超长倍率自己越界一行；倍率夹到 10000 后联合上界换档再说一行——最后这行印的是
        // 用户填的倍率**原文**（不是夹取后的数），所以它也必须走同一个截断。
        assert.equal(longWarnings.length, 4, `超长原文应告警四行，实际 ${longWarnings.length} 行`);
        assert.match(longWarnings[3], /VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER 配置值 8{24}…/);
        assert.ok(
            longWarnings.every((line) => line.length < 150),
            `超长原文没被截断（长度 ${longWarnings.map((line) => line.length).join('/')}）`
        );
        // 去重键是「哪个旋钮」而不是「填了什么」：两个只差尾数的超长值也只说一次，
        // 既不会因截断把不同字面量折叠掉，也不会逐值刷屏。
        resetAuthAttemptLimitForTests();
        const twinWarnings: string[] = [];
        console.warn = (...args: unknown[]) => twinWarnings.push(args.join(' '));
        try {
            // 两个值**前 24 字符不同**：这样「键含截断原文」的旧设计会报两行，
            // 新设计报一行——`e9007e7` 之前这对夹具两边同色，分不清两种设计。
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '1'.repeat(40) + '1' });
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '2'.repeat(40) + '2' });
        } finally {
            console.warn = original;
        }
        // 只看夹取那一行：同一次调用还会因默认倍率撞联合上界多说一行，那是另一个键。
        const clampLines = twinWarnings.filter((line) => /超出上界/.test(line));
        assert.equal(clampLines.length, 1, `同一旋钮的越界只该说一次（键里不含字面量），实际 ${clampLines.length} 行`);
        assert.match(clampLines[0], /VJ_AUTH_ATTEMPT_MAX=111111111111111111111111…/);
    });

    it('联合上界触发时也要出声，不能只改数值', () => {
        resetAuthAttemptLimitForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            const config = readAuthAttemptConfig({
                VJ_AUTH_ATTEMPT_MAX: '100000',
                VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '9000'
            });
            assert.ok(config.max * config.globalMultiplier <= 100_000);
        } finally {
            console.warn = original;
        }
        assert.ok(
            warnings.some((line) => /联合上界|倍率按/.test(line)),
            `乘积被倒推夹小却没有告警：${JSON.stringify(warnings)}`
        );
        // 报的必须是**最终生效**值：9000 合规但乘积爆表，实际生效的是倒推出来的 1。
        // `1283aed` 之前这里印的是联合夹取之前的 9000，与同一条消息末尾的「按 1 处理」自相矛盾。
        assert.match(warnings.join('\n'), /配置值 9000/);
        // 印的必须是用户填的原文，不是 readPositiveInt 夹过的值：写 50000 时报「配置值 10000」
        // 会与他刚看到的那条「50000 超出上界 10000」互相打脸。
        resetAuthAttemptLimitForTests();
        const clampedWarnings: string[] = [];
        const clampedOriginal = console.warn;
        console.warn = (...args: unknown[]) => clampedWarnings.push(args.join(' '));
        try {
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '100000', VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '50000' });
        } finally {
            console.warn = clampedOriginal;
        }
        assert.ok(
            clampedWarnings.some((line) => /配置值 50000/.test(line) && /倍率按 1 生效/.test(line)),
            `越界倍率的告警没印原文：${JSON.stringify(clampedWarnings)}`
        );
        assert.match(warnings.join('\n'), /倍率按 1 生效/);
        assert.doesNotMatch(warnings.join('\n'), /生效值 9000/);
        // 没配倍率时不能印出一个用户从没填过的 undefined。
        const unsetWarnings: string[] = [];
        const originalWarn = console.warn;
        console.warn = (...args: unknown[]) => unsetWarnings.push(args.join(' '));
        try {
            resetAuthAttemptLimitForTests();
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '100000' });
        } finally {
            console.warn = originalWarn;
        }
        assert.ok(
            unsetWarnings.some((line) => /未配或非法（按默认 10）/.test(line) && !/undefined/.test(line)),
            `默认倍率告警文案不对：${JSON.stringify(unsetWarnings)}`
        );
        // 非法输入（0 / 小数）也归到「未配或非法」，不能印成「配置值 0」让人以为 0 生效过。
        resetAuthAttemptLimitForTests();
        const badWarnings: string[] = [];
        const badOriginal = console.warn;
        console.warn = (...args: unknown[]) => badWarnings.push(args.join(' '));
        try {
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '100000', VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '0.5' });
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '100000', VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '0' });
        } finally {
            console.warn = badOriginal;
        }
        assert.ok(
            badWarnings.some((line) => /未配或非法（按默认 10）/.test(line)),
            `非法倍率的联合告警缺失：${JSON.stringify(badWarnings)}`
        );
        assert.ok(
            !badWarnings.some((line) => /配置值 0(\.5)?[，,]/.test(line)),
            `非法倍率被当成有效配置报出来：${JSON.stringify(badWarnings)}`
        );
        // 每个非法值本身都要有一条「按未配处理」的告警：只靠联合上界那条的话，默认额度下
        // （max=10）写 0.5 会完全静默地回落 10，用户查不到是哪个键写错了。
        assert.ok(
            badWarnings.some((line) => /VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER=0\.5 不是非负整数/.test(line)),
            `小数倍率没有单独告警：${JSON.stringify(badWarnings)}`
        );
        assert.ok(
            badWarnings.some((line) => /VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER=0 按未配处理/.test(line)),
            `倍率 0 没有单独告警：${JSON.stringify(badWarnings)}`
        );
    });

    it('倍率与次数的乘积也有联合上界', () => {
        // 各自封顶挡不住乘积：max 夹到 100000、倍率夹到 10000，乘起来是 1e9 个时间戳，
        // 全塞在同一个单键数组里，比被否掉的「未配回落」更宽。
        const wide = readAuthAttemptConfig({
            VJ_AUTH_ATTEMPT_MAX: '100000',
            VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '10000'
        });
        // 数字要跟实现同档（MAX_GLOBAL_BUCKET_CAPACITY=100_000）：钉 1e6 的话，把上限改成 999_999
        // 也照样绿，这条就测不到它声称测的量。
        assert.ok(wide.max * wide.globalMultiplier <= 100_000, `联合容量越界：${wide.max * wide.globalMultiplier}`);
        // 默认额度下倍率仍可自由放大到上界，联合上界不该把正常配置也夹掉。
        const normal = readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '500' });
        assert.equal(normal.globalMultiplier, 500);
    });

    it('全局桶倍率只收正整数，0 按未配回落并夹住上界', () => {
        // 0 必须按未配回落，不能夹成 1：全局桶是聚合所有来源的单键桶，×1 = 全站 15 分钟
        // 合计 10 次失败就锁掉所有登录，比不设还严；而写 0 的人多半是照 VJ_AUTH_ATTEMPT_MAX=0
        // 理解成「关掉兜底」。
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '0' }).globalMultiplier, 10);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '-5' }).globalMultiplier, 10);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: '25' }).globalMultiplier, 25);
        // 越界往「更宽但仍有界」的方向夹（与 request-rate-limit 同一处理）：按未配回落会把
        // 刻意设大值求宽松的调用方反向收紧——实测那样会让整轮 npm test 红出 33 条 429。
        assert.equal(
            readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER: String(10 ** 12) }).globalMultiplier,
            10_000
        );
    });

    it('成功登录只清来源桶，不清全局兜底桶', () => {
        // 直连部署下来源桶可以靠伪造转发头每次换新（该文件自己也这么承认），全局桶是唯一
        // 还站得住的防线。若「任何一次成功」都把全局计数清零，撞库有效速率就变成
        // max×全局 × 窗口内成功次数，兜底形同虚设——share 侧同一威胁模型明确不清全局。
        const env = { VJ_AUTH_ATTEMPT_MAX: '1', VJ_AUTH_ATTEMPT_WINDOW_MS: '60000' };
        // 全局上限 = 1 × 10。先用 9 个不同来源各失败一次。
        for (let index = 0; index < 9; index += 1) {
            recordAuthFailureForHeaders(headersFrom(`203.0.113.${index + 10}`), env, 'login');
        }
        // 一个知道正确口令的用户登录成功，清掉自己的计数。
        clearAuthAttemptsForHeaders(headersFrom('203.0.113.10'), env, 'login');
        // 第十次失败来自另一个来源：全局应当打满并对新来源生效。
        recordAuthFailureForHeaders(headersFrom('203.0.113.99'), env, 'login');
        const blocked = enforceAuthAttemptLimitForHeaders(headersFrom('198.51.100.7'), env, 'login');
        assert.ok(blocked, '成功登录把全局兜底桶一起清零了，撞库预算等于被无限续上');
        assert.ok(blocked.retryAfterSeconds >= 1);
    });

    it('合法来源成功登录后自己的计数被清掉', () => {
        const env = { VJ_AUTH_ATTEMPT_MAX: '2', VJ_AUTH_ATTEMPT_WINDOW_MS: '60000' };
        recordAuthFailureForHeaders(headersFrom('203.0.113.200'), env, 'login');
        recordAuthFailureForHeaders(headersFrom('203.0.113.200'), env, 'login');
        assert.ok(enforceAuthAttemptLimitForHeaders(headersFrom('203.0.113.200'), env, 'login'));
        resetAuthAttemptLimitForTests();
        // 换一个窗口重来一次，确认「来源桶不清零会把正常用户一起锁住」这条路仍然被放行。
        const fresh = { VJ_AUTH_ATTEMPT_MAX: '2', VJ_AUTH_ATTEMPT_WINDOW_MS: '60000' };
        recordAuthFailureForHeaders(headersFrom('203.0.113.201'), fresh, 'login');
        recordAuthFailureForHeaders(headersFrom('203.0.113.201'), fresh, 'login');
        clearAuthAttemptsForHeaders(headersFrom('203.0.113.201'), fresh, 'login');
        assert.equal(
            enforceAuthAttemptLimitForHeaders(headersFrom('203.0.113.201'), fresh, 'login'),
            null,
            '刚成功的来源不该被历史失败继续挡住'
        );
    });

    it("'-0' 按负数处理，不能当成显式关闭", () => {
        // `Number('-0')` 是 -0，`-0 < 0` 为 false、`-0 === 0` 为 true：不加这条判断时
        // 「以负号开头的值」会走进 allowZero 的关闭分支，把整条撞库闸关掉且不告警，
        // 与注释写的「负数按未配处理」相反。
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '-0' }).max, 10);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '0' }).max, 0);
    });

    it('小数上限按未配处理，不能 floor 成 0 关掉闸门', () => {
        // 0 是显式关闭的开关，但 `VJ_AUTH_ATTEMPT_MAX=0.5` 想表达的绝不是「不限流」。
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '0.5' }).max, 10);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '0' }).max, 0);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_MAX: '7' }).max, 7);
        assert.equal(readAuthAttemptConfig({ VJ_AUTH_ATTEMPT_WINDOW_MS: '1500.7' }).windowMs, 15 * 60_000);
    });
});
