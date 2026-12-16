import { appLogger } from './app-logger';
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
const GLOBAL_BUCKET_MULTIPLIER = 10;
const GLOBAL_BUCKET_KEY = 'login:__global__';

function readPositiveInt(raw: string | undefined): number | undefined {
    const value = raw?.trim();
    if (!value) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    return Math.floor(parsed);
}

export function readAuthAttemptConfig(env: Record<string, string | undefined> = process.env): {
    max: number;
    windowMs: number;
} {
    // 0 表示显式关闭：共用出口 IP、或者就是不想被锁定的时候用。
    const max = readPositiveInt(env.VJ_AUTH_ATTEMPT_MAX);
    return {
        max: max === undefined ? DEFAULT_MAX_ATTEMPTS : max,
        windowMs: readPositiveInt(env.VJ_AUTH_ATTEMPT_WINDOW_MS) || DEFAULT_WINDOW_MS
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
    const signature = `auth-global:${config.max * GLOBAL_BUCKET_MULTIPLIER}:${config.windowMs}`;
    if (!cachedGlobalWindow || cachedGlobalSignature !== signature) {
        cachedGlobalWindow = new RequestRateWindow({
            max: config.max * GLOBAL_BUCKET_MULTIPLIER,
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

function clientKeyOf(headers: Headers, env: Record<string, string | undefined>): string {
    return `login:${resolveClientKey(headers, readTrustedProxyHops(env))}`;
}

/** 已超限时返回 429，否则返回 null（此时还没计数）。 */
export function enforceAuthAttemptLimit(
    request: NextRequest,
    env: Record<string, string | undefined> = process.env
): NextResponse | null {
    if (readAuthAttemptConfig(env).max === 0) {
        // 关闭期间把旧窗口丢掉：重新打开时不能复用关闭前的失败计数。
        resetCachedWindows();
        return null;
    }
    const window = getAuthAttemptWindow(env);
    if (!window) return null;
    // 全局桶先查：伪造来源的攻击者在来源桶之外由它兜底。
    const globalDecision = getGlobalAttemptWindow(env)?.wouldExceed(GLOBAL_BUCKET_KEY);
    const decision = globalDecision?.blocked ? globalDecision : window.wouldExceed(clientKeyOf(request.headers, env));
    if (!decision.blocked) return null;

    appLogger.warn('访问码校验失败次数过多，已暂时拒绝。', {
        retryAfterSeconds: decision.retryAfterSeconds
    });
    return NextResponse.json(
        {
            authenticated: false,
            error: '尝试次数过多，请稍后再试。',
            code: 'auth_rate_limited',
            retry_after_seconds: decision.retryAfterSeconds
        },
        { status: 429, headers: { 'Retry-After': String(decision.retryAfterSeconds) } }
    );
}

/** 记一次失败尝试；成功路径不调用它。 */
export function recordAuthFailure(request: NextRequest, env: Record<string, string | undefined> = process.env): void {
    // 关闭时不计数，避免白白攒窗口数据；以后打开也不会被历史失败立刻锁住。
    if (readAuthAttemptConfig(env).max === 0) {
        resetCachedWindows();
        return;
    }
    getAuthAttemptWindow(env)?.consume(clientKeyOf(request.headers, env));
    getGlobalAttemptWindow(env)?.consume(GLOBAL_BUCKET_KEY);
}

/**
 * 登录成功后清掉该来源和全局兜底桶的失败计数。
 *
 * 成功本身就证明请求方知道正确访问码（能成功的攻击者已经不需要猜），
 * 所以成功清零不会给爆破开后门；反之不清零，正常用户的累积失败（改码后
 * 缓存的旧 hash 还在重试等）迟早把所有人一起锁 15 分钟。
 */
export function clearAuthAttempts(request: NextRequest, env: Record<string, string | undefined> = process.env): void {
    // 与 enforce/record 同样的关闭语义：max=0 时丢弃缓存窗口，而不是
    // 构造一个 max=0 的实例再去 clear。
    if (readAuthAttemptConfig(env).max === 0) {
        resetCachedWindows();
        return;
    }
    getAuthAttemptWindow(env)?.clear(clientKeyOf(request.headers, env));
    getGlobalAttemptWindow(env)?.clear(GLOBAL_BUCKET_KEY);
}

/** 测试用：丢弃缓存的窗口实例。 */
export function resetAuthAttemptLimitForTests(): void {
    resetCachedWindows();
}

/**
 * 同一个限流器给「只有 headers、没有 NextRequest」的调用方（Agent JSON 接口）用。
 * 访问码是共享口令：任何校验入口都必须计失败次数，否则换个接口就能无限试码。
 */
export function enforceAuthAttemptLimitForHeaders(
    headers: Headers,
    env: Record<string, string | undefined> = process.env
): { retryAfterSeconds: number } | null {
    if (readAuthAttemptConfig(env).max === 0) {
        resetCachedWindows();
        return null;
    }
    const window = getAuthAttemptWindow(env);
    if (!window) return null;
    const globalDecision = getGlobalAttemptWindow(env)?.wouldExceed(GLOBAL_BUCKET_KEY);
    const decision = globalDecision?.blocked ? globalDecision : window.wouldExceed(clientKeyOf(headers, env));
    if (!decision.blocked) return null;
    appLogger.warn('访问码校验失败次数过多，已暂时拒绝。', { retryAfterSeconds: decision.retryAfterSeconds });
    return { retryAfterSeconds: decision.retryAfterSeconds };
}

export function recordAuthFailureForHeaders(
    headers: Headers,
    env: Record<string, string | undefined> = process.env
): void {
    if (readAuthAttemptConfig(env).max === 0) {
        resetCachedWindows();
        return;
    }
    getAuthAttemptWindow(env)?.consume(clientKeyOf(headers, env));
    getGlobalAttemptWindow(env)?.consume(GLOBAL_BUCKET_KEY);
}

export function clearAuthAttemptsForHeaders(
    headers: Headers,
    env: Record<string, string | undefined> = process.env
): void {
    if (readAuthAttemptConfig(env).max === 0) {
        resetCachedWindows();
        return;
    }
    getAuthAttemptWindow(env)?.clear(clientKeyOf(headers, env));
    getGlobalAttemptWindow(env)?.clear(GLOBAL_BUCKET_KEY);
}
