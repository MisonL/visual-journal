import { appLogger } from './app-logger';
import { getRequestRateWindow, resolveClientKey } from './request-rate-limit';
import { NextRequest, NextResponse } from 'next/server';

/**
 * 生成类接口的统一限流闸门：超限时返回 429，未超限返回 null。
 *
 * 计数按来源 IP，窗口与额度由 VJ_RATE_LIMIT_MAX / VJ_RATE_LIMIT_WINDOW_MS 控制，
 * VJ_RATE_LIMIT_DISABLED=1 可整体关闭。
 */
export function enforceGenerationRateLimit(
    request: NextRequest,
    scope: 'page' | 'agent',
    env: Record<string, string | undefined> = process.env
): NextResponse | null {
    const window = getRequestRateWindow(env);
    if (!window) return null;

    const clientKey = resolveClientKey(request.headers);
    const decision = window.consume(`${scope}:${clientKey}`);
    if (decision.allowed) return null;

    appLogger.warn('生成请求超过按客户端限流，已拒绝。', {
        scope,
        client: clientKey,
        retryAfterSeconds: decision.retryAfterSeconds
    });
    return NextResponse.json(
        {
            error: '请求过于频繁，请稍后再试。',
            code: 'rate_limited',
            retry_after_seconds: decision.retryAfterSeconds
        },
        { status: 429, headers: { 'Retry-After': String(decision.retryAfterSeconds) } }
    );
}
