import { appLogger } from './app-logger';
import { resetConfigWarningsForTests, shown, warnConfigOnce } from './config-warning';
import { createLogThrottle } from './log-throttle';
import { RequestRateWindow, readTrustedProxyHops, resolveClientKey } from './request-rate-limit';
import { NextRequest, NextResponse } from 'next/server';

// 访问码登录的失败限流。
//
// 访问码是共享口令、只有 sha256 一层，登录接口此前没有任何次数限制：换字典一直试
// 就能撞开。这里按来源 IP 记失败次数，超限直接 429；登录成功后清掉该 IP 的计数，
// 正常用户手滑几次不受影响。
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_WINDOW_MS = 15 * 60_000;
// 直连部署（无真实反代）下客户端可以每请求换一个伪造 X-Forwarded-For，来源桶
// 永远打不满（shares 锁定已在 da902c7 认过同一笔账）。用放宽 10 倍的全局桶
// 兜底：伪造仍受 100 次/15 分钟约束，而「锁死所有访问者」的 DoS 门槛也从
// 10 次抬高到 100 次。
const limitLogThrottle = createLogThrottle();

// 全局兜底桶的容量 = 每来源上限 × 这个倍率。默认 10；共用出口 IP 的部署被整站锁住时，
// 可以只调大它（而不是把防撞库整个关掉——VJ_AUTH_ATTEMPT_MAX=0 是关全部）。
const DEFAULT_GLOBAL_BUCKET_MULTIPLIER = 10;
// 与 request-rate-limit 同档：次数超过十万、窗口超过一天都夹到上界并告警一次。
const MAX_ATTEMPT_COUNT = 100_000;
const MAX_ATTEMPT_WINDOW_MS = 86_400_000;
// 桶容量是「每来源上限 × 倍率」的乘积，两边各自封顶仍留下 100000 × 10000 = 1e9 这个联合缺口：
// 全局桶是**单键**桶，1e9 个时间戳全塞在一个数组里，而 `consume`/`wouldExceed` 每次都要整表
// filter（`request-rate-limit.ts` 的同一实现），限流器自己就变成 DoS 放大器。因此派生容量再夹
// 一刀：这一刀取 100000，与写侧 `WRITE_GLOBAL_BUCKET_CAPACITY` 同一口径（那边的注释也点名了这里），
// 不是照着 `MAX_TRACKED_CLIENTS`（5000，那是另一维度：被跟踪的键数）取的量级。
const MAX_GLOBAL_BUCKET_CAPACITY = 100_000;
const MAX_GLOBAL_BUCKET_MULTIPLIER = 10_000;
// 全局桶也按 scope 分开：Agent 侧的失败不该把同 IP 之外的所有页面登录一起锁死。
function globalBucketKeyFor(scope: AuthAttemptScope): string {
    return scope === 'agent' ? 'agent-login:__global__' : 'login:__global__';
}

// 去重与截断收在 src/lib/config-warning.ts：`9fb36f8` 之前三个模块各写了一份副本，
// 截断长度、省略号、去重键、测试重置钩子全部分叉。去重键不含用户字面量——否则两个前 24
// 字符相同的不同越界值会被截成同一条消息而只报一次。

function readPositiveInt(
    raw: string | undefined,
    { allowZero = false, cap = MAX_ATTEMPT_COUNT, name }: { allowZero?: boolean; cap?: number; name?: string } = {}
) {
    const value = raw?.trim();
    if (!value) return undefined;
    const parsed = Number(value);
    // 0.5 之类的小数会被 floor 成 0，读起来像「限得最严」，实际是整条关闭；
    // 安全闸不该因为配错方向而 fail-open，非整数一律当没配、退回默认值。
    // `Object.is(parsed, -0)` 不是冗余：`Number('-0')` 是 -0，既不满足 `< 0`，又满足 `=== 0`，
    // 不加它的话带负号的 0 会走进 allowZero 的关闭分支，把闸门整条关掉还不告警。
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || Object.is(parsed, -0)) {
        // 填了个非整数/负数却一声不吭，用户只会看到额度「没生效」，找不到是哪个键写错了。
        warnConfigOnce(
            `auth-attempt:invalid:${name ?? '未知键'}`,
            `[auth-attempt] 配置 ${name ?? '未知键'}=${shown(value)} 不是非负整数，按未配处理`
        );
        return undefined;
    }
    if (parsed === 0 && !allowZero) {
        // 0 在 allowZero 的键上是显式关闭，在倍率/窗口上则按未配回落默认——同样要出声。
        warnConfigOnce(
            `auth-attempt:zero:${name ?? '未知键'}`,
            `[auth-attempt] 配置 ${name ?? '未知键'}=${shown(value)} 按未配处理（该键不把 0 当关闭）`
        );
        return undefined;
    }
    // `VJ_AUTH_ATTEMPT_MAX=1e9` 等于没有上限，`WINDOW_MS=1e12` 会让 Retry-After 报出「三十一世纪」：
    // 越界一律**向上夹到 cap**，不按未配回落——回落到默认等于把「求宽松」的调用方悄悄收紧，
    // 实测那样会让预置 `VJ_RATE_LIMIT_MAX=1000000` 的整套测试红出 33 条 429。
    if (parsed > cap) {
        // 与 request-rate-limit 同一条规则：越界往「更宽但仍有界」的方向夹。
        // 按未配回落会把刻意设大值求宽松的调用方（含 scripts/run-tests.mjs 预置的
        // VJ_RATE_LIMIT_MAX=1000000）反向收紧成默认额度，实测会造成整片假红。
        // 带上变量名：只打「配置值 200000 超出上界 100000」，运维不知道是哪一个键被夹了。
        warnConfigOnce(
            `auth-attempt:cap:${name ?? '未知键'}:${cap}`,
            // 说清楚这只是本键的夹取结果：倍率随后还可能被联合上界再倒推一次。
            // 早先这里写成「按 N 生效」，与本文件下方倍率那条「…超过联合上界 …，倍率按 M 生效」互相打脸。
            `[auth-attempt] 配置 ${name ?? '未知键'}=${shown(value)} 超出上界 ${cap}，该键按 ${cap} 处理`
        );
        return cap;
    }
    return parsed;
}

export function readAuthAttemptConfig(env: Record<string, string | undefined> = process.env): {
    max: number;
    windowMs: number;
    globalMultiplier: number;
} {
    // 0 表示显式关闭：共用出口 IP、或者就是不想被锁定的时候用。
    // 0 是文档里写明的「显式关闭」开关，必须原样收下；小数一律当没配（见 readPositiveInt）。
    const max = readPositiveInt(env.VJ_AUTH_ATTEMPT_MAX, { allowZero: true, name: 'VJ_AUTH_ATTEMPT_MAX' });
    // 倍率只收正整数：0 与负数属「未配」（用户没给出可用意图），回落默认；这与上面「越界夹到
    // 上界」（意图明确、只是数值过大）是两件事。绝不能把 0 夹成 1 或直接收下——全局桶是聚合
    // 所有来源的单键桶，×0 会让判定式变成 `recent.length >= 0` 恒真（锁死所有来源），×1 则
    // 严到「全站 15 分钟合计 10 次失败就锁完」，而写 0 的人多半是照邻条 VJ_AUTH_ATTEMPT_MAX=0
    // 理解成「关掉兜底」。上限只防手滑写成七位数把兜底变成摆设，不是功能边界。
    // 倍率的上界就是 MAX_GLOBAL_BUCKET_MULTIPLIER：越界夹到 10000 并告警（与 request-rate-limit
    // 同一方向：只放宽、不收紧）。不静默改写、也不回落默认 10——回落会把「求宽松」变成收紧，
    // 而 50000 原样生效又会让兜底桶撑到 max×50000 形同虚设，夹到 10000 是两者之间唯一自洽的解。
    // undefined = 未配或非法（0/负数/小数/非数字），这时生效的是默认值，不是用户填的那个串。
    const configuredMultiplier = readPositiveInt(env.VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER, {
        cap: MAX_GLOBAL_BUCKET_MULTIPLIER,
        name: 'VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER'
    });
    const requestedMultiplier = configuredMultiplier ?? DEFAULT_GLOBAL_BUCKET_MULTIPLIER;
    const resolvedMax = max === undefined ? DEFAULT_MAX_ATTEMPTS : max;
    // readPositiveInt 已经把越界夹到 MAX_GLOBAL_BUCKET_MULTIPLIER、把未配/非正数换成默认值，
    // 这里拿到的必然是正整数，不需要再兜一次 undefined。
    return {
        max: resolvedMax,
        windowMs:
            readPositiveInt(env.VJ_AUTH_ATTEMPT_WINDOW_MS, {
                cap: MAX_ATTEMPT_WINDOW_MS,
                name: 'VJ_AUTH_ATTEMPT_WINDOW_MS'
            }) || DEFAULT_WINDOW_MS,
        // 联合上界：倍率与次数各自合规，乘积仍可能爆表，这里把乘积倒推回倍率。
        // 这一刀同样必须出声（F1）：否则运维看到 `VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER=10000`
        // 静默变成 1，而 10001 反倒会告警——同一个文件里两种行为。
        ...(() => {
            const derived = Math.floor(MAX_GLOBAL_BUCKET_CAPACITY / Math.max(1, resolvedMax));
            if (requestedMultiplier > derived) {
                // 报的必须是**最终生效**的那个数。`1283aed` 之前把联合夹取之前的值写成「生效值」，
                // 而走进这个分支就意味着它一定比实际生效值大（未配时报 10、实际是 1），
                // 运维照日志排障会查错方向。
                const effective = Math.max(1, derived);
                warnConfigOnce(
                    // 键 = 旋钮 + 当前生效的每来源上限 + 夹取后的倍率档位，**不含**用户字面量：
                    // 换一档上限或换一档倍率会重新提醒，只在同一档里改字面量不会。
                    `auth-attempt:joint:${resolvedMax}:${configuredMultiplier ?? 'unset'}`,
                    `[auth-attempt] VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER ` +
                        (configuredMultiplier === undefined
                            ? `未配或非法（按默认 ${DEFAULT_GLOBAL_BUCKET_MULTIPLIER}）`
                            : // 印用户填的原文：configuredMultiplier 是 readPositiveInt 夹过的值，
                              // 直接印它会把 50000 报成 10000，与本文件上方 readPositiveInt 里「…超出上界 ${cap}」那条打脸。
                              // 长度也要截断，一条超长字面不该占满日志环（shown 的口径）。
                              `配置值 ${shown(env.VJ_AUTH_ATTEMPT_GLOBAL_MULTIPLIER)}`) +
                        `，每来源上限 ${resolvedMax} 时全局桶容量 ${resolvedMax * requestedMultiplier} ` +
                        `超过联合上界 ${MAX_GLOBAL_BUCKET_CAPACITY}，倍率按 ${effective} 生效。`
                );
                return { globalMultiplier: effective };
            }
            return { globalMultiplier: requestedMultiplier };
        })()
    };
}

let cachedWindow: RequestRateWindow | null = null;
let cachedSignature = '';
let cachedGlobalWindow: RequestRateWindow | null = null;
let cachedGlobalSignature = '';

function getAuthAttemptWindow(env: Record<string, string | undefined>) {
    const config = readAuthAttemptConfig(env);
    const signature = `auth:${config.max}:${config.windowMs}`;
    if (!cachedWindow || cachedSignature !== signature) {
        // 和生成限流共用窗口实现，但用独立实例，避免和计费额度互相影响。
        cachedWindow = new RequestRateWindow(config);
        cachedSignature = signature;
    }
    return cachedWindow;
}

function getGlobalAttemptWindow(env: Record<string, string | undefined>) {
    const config = readAuthAttemptConfig(env);
    if (config.max === 0) return null;
    const signature = `auth-global:${config.max * config.globalMultiplier}:${config.windowMs}`;
    if (!cachedGlobalWindow || cachedGlobalSignature !== signature) {
        cachedGlobalWindow = new RequestRateWindow({
            max: config.max * config.globalMultiplier,
            windowMs: config.windowMs
        });
        cachedGlobalSignature = signature;
    }
    return cachedGlobalWindow;
}

function resetCachedWindows(): void {
    cachedWindow = null;
    cachedSignature = '';
    cachedGlobalWindow = null;
    cachedGlobalSignature = '';
}

/** 来源桶的来源前缀：Agent 口与页面登录分开计数，避免脚本失败把同 IP 的用户锁在登录页。 */
export type AuthAttemptScope = 'login' | 'agent';

function clientKeyOf(
    headers: Headers,
    env: Record<string, string | undefined>,
    scope: AuthAttemptScope = 'login'
): string {
    return `${scope === 'agent' ? 'agent-login' : 'login'}:${resolveClientKey(headers, readTrustedProxyHops(env))}`;
}

/** 已超限时返回 429，否则返回 null（此时还没计数）。 */
export function enforceAuthAttemptLimit(
    request: NextRequest,
    env: Record<string, string | undefined> = process.env
): NextResponse | null {
    // 判定逻辑只有一份（Headers 版），这里只负责把它包成页面契约的 429。
    const limited = enforceAuthAttemptLimitForHeaders(request.headers, env);
    if (!limited) return null;
    return NextResponse.json(
        {
            authenticated: false,
            error: '尝试次数过多，请稍后再试。',
            code: 'auth_rate_limited',
            retry_after_seconds: limited.retryAfterSeconds
        },
        { status: 429, headers: { 'Retry-After': String(limited.retryAfterSeconds) } }
    );
}

/** 记一次失败尝试；成功路径不调用它。 */
export function recordAuthFailure(request: NextRequest, env: Record<string, string | undefined> = process.env): void {
    recordAuthFailureForHeaders(request.headers, env);
}

/**
 * 登录成功后只清该来源自己的失败计数，**不要**清全局兜底桶。
 *
 * 清来源桶的理由不变：改码后缓存的旧 hash 还在重试这类正常累积，迟早把这个人
 * 自己锁 15 分钟。全局桶必须留着——它是「来源桶可被伪造 X-Forwarded-For 每次换新」
 * 时唯一还站得住的防线；一旦任何一次成功登录都把它清零，撞库预算就变成
 * 「窗口内每有一次成功登录重新充满」，等于给攻击者按正常用户的节奏续命。
 * 与 src/lib/share-access-limit.ts:143-147 同一口径，回归由 auth-attempt-limit.test.ts 钉住。
 */
export function clearAuthAttempts(request: NextRequest, env: Record<string, string | undefined> = process.env): void {
    clearAuthAttemptsForHeaders(request.headers, env);
}

/** 测试用：丢弃缓存的窗口实例。 */
export function resetAuthAttemptLimitForTests(): void {
    resetCachedWindows();
    // 去重状态只在这里清。**不能**放进 `resetCachedWindows`：那个函数在 `max===0`
    // 的关闭分支上被每个请求调用（`enforceAuthAttemptLimitForHeaders` 等三处），
    // 放进去等于把「一次告警」变回「每请求一条」，正是 `5b13636` 要避免的刷屏。
    resetConfigWarningsForTests();
}

/**
 * 同一个限流器给「只有 headers、没有 NextRequest」的调用方（Agent JSON 接口）用。
 * 访问码是共享口令：任何校验入口都必须计失败次数，否则换个接口就能无限试码。
 */
export function enforceAuthAttemptLimitForHeaders(
    headers: Headers,
    env: Record<string, string | undefined> = process.env,
    scope: AuthAttemptScope = 'login'
): { retryAfterSeconds: number } | null {
    if (readAuthAttemptConfig(env).max === 0) {
        // 刻意在关闭时冲刷窗口：`VJ_AUTH_ATTEMPT_MAX=0` 是「先应急解锁所有人」的开关，
        // 重新打开时不该把关闭前累积的失败一并恢复，否则应急之后照样锁着人。
        // 这一形状由 route.test.ts 的「does not reuse old failures after the limiter is
        // disabled and re-enabled」钉住，改动前先看那条。
        resetCachedWindows();
        return null;
    }
    const window = getAuthAttemptWindow(env);
    if (!window) return null;
    const globalDecision = getGlobalAttemptWindow(env)?.wouldExceed(globalBucketKeyFor(scope));
    const sourceDecision = window.wouldExceed(clientKeyOf(headers, env, scope));
    // 两个桶都挡着时取更长的那个：按较短的提示重试回来还是 429，等于给了个假的退避时间。
    const decision =
        globalDecision?.blocked && sourceDecision.blocked
            ? {
                  blocked: true as const,
                  retryAfterSeconds: Math.max(globalDecision.retryAfterSeconds, sourceDecision.retryAfterSeconds)
              }
            : globalDecision?.blocked
              ? { blocked: true as const, retryAfterSeconds: globalDecision.retryAfterSeconds }
              : sourceDecision;
    if (!decision.blocked) return null;
    // 日志只在这一处记（页面包装器不再重复记）：Agent 侧的 429 也要留痕。
    // 桶满后每个被拒请求都会走到这里，按 scope 降噪到每分钟一条，
    // 否则几百个请求就能把 300 条日志环冲光。
    if (limitLogThrottle.shouldLog(`auth:${scope}`)) {
        appLogger.warn('访问码校验失败次数过多，已暂时拒绝（同类日志每分钟最多一条）。', {
            scope,
            retryAfterSeconds: decision.retryAfterSeconds
        });
    }
    return { retryAfterSeconds: decision.retryAfterSeconds };
}

export function recordAuthFailureForHeaders(
    headers: Headers,
    env: Record<string, string | undefined> = process.env,
    scope: AuthAttemptScope = 'login'
): void {
    if (readAuthAttemptConfig(env).max === 0) {
        // 关闭即应急解锁：顺手冲刷窗口，重新打开时不从零起点之外再背上历史失败。
        // 见同文件 enforceAuthAttemptLimitForHeaders 里的同一条注释与对应用例。
        resetCachedWindows();
        return;
    }
    getAuthAttemptWindow(env)?.consume(clientKeyOf(headers, env, scope));
    getGlobalAttemptWindow(env)?.consume(globalBucketKeyFor(scope));
}

export function clearAuthAttemptsForHeaders(
    headers: Headers,
    env: Record<string, string | undefined> = process.env,
    scope: AuthAttemptScope = 'login'
): void {
    if (readAuthAttemptConfig(env).max === 0) {
        // 关闭即应急解锁：顺手冲刷窗口，重新打开时不从零起点之外再背上历史失败。
        // 见同文件 enforceAuthAttemptLimitForHeaders 里的同一条注释与对应用例。
        resetCachedWindows();
        return;
    }
    // 只清来源桶，不清全局桶——与 src/lib/share-access-limit.ts:143-147 同一个理由：
    // 直连部署下来源桶可以靠伪造转发头每次换新，全局桶是唯一还站得住的防线；
    // 任何一次成功登录（可能是别人，也可能是攻击者自己蒙对的那次）都把它清零，
    // 撞库的有效速率就变成「约 max × 窗口内成功次数」，全局兜底形同虚设。
    getAuthAttemptWindow(env)?.clear(clientKeyOf(headers, env, scope));
}
