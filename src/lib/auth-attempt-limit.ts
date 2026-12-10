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

function clientKeyOf(request: NextRequest, env: Record<string, string | undefined>): string {
    return `login:${resolveClientKey(request.headers, readTrustedProxyHops(env))}`;
}

/** 已超限时返回 429，否则返回 null（此时还没计数）。 */
export function enforceAuthAttemptLimit(
    request: NextRequest,
    env: Record<string, string | undefined> = process.env
): NextResponse | null {
    if (readAuthAttemptConfig(env).max === 0) return null;
    const window = getAuthAttemptWindow(env);
    if (!window) return null;
    const decision = window.wouldExceed(clientKeyOf(request, env));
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
    if (readAuthAttemptConfig(env).max === 0) return;
    getAuthAttemptWindow(env)?.consume(clientKeyOf(request, env));
}

/** 登录成功后清掉该来源的失败计数。 */
export function clearAuthAttempts(request: NextRequest, env: Record<string, string | undefined> = process.env): void {
    getAuthAttemptWindow(env)?.clear(clientKeyOf(request, env));
}

/** 测试用：丢弃缓存的窗口实例。 */
export function resetAuthAttemptLimitForTests(): void {
    cachedWindow = null;
    cachedSignature = '';
}
