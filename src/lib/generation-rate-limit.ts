import { createRequestId } from './agent-state-store';
import { AgentApiError, agentErrorResponse } from './api-error-response';
import { appLogger } from './app-logger';
import { getRequestRateWindow, readTrustedProxyHops, resolveClientKey } from './request-rate-limit';
import { NextRequest, NextResponse } from 'next/server';

/**
 * 生成类接口的统一限流闸门：超限时返回 429，未超限返回 null。
 *
 * 计数按来源 IP，窗口与额度由 VJ_RATE_LIMIT_MAX / VJ_RATE_LIMIT_WINDOW_MS 控制，
 * VJ_RATE_LIMIT_DISABLED=1 可整体关闭。
 */
/** 仅用于日志归因：额度按客户端共享，不按 scope 分桶。 */
export type GenerationRateLimitScope = 'page' | 'agent' | 'agent-edit' | 'agent-job';

export function enforceGenerationRateLimit(
    request: NextRequest,
    scope: GenerationRateLimitScope,
    env: Record<string, string | undefined> = process.env
): NextResponse | null {
    const window = getRequestRateWindow(env);
    if (!window) return null;

    const clientKey = resolveClientKey(request.headers, readTrustedProxyHops(env));
    // 所有计费入口共用同一个桶：否则每个端点各有一份额度，等于把上限乘了端点数量。
    const decision = window.consume(clientKey);
    if (decision.allowed) return null;

    appLogger.warn('生成请求超过按客户端限流，已拒绝。', {
        scope,
        client: clientKey,
        retryAfterSeconds: decision.retryAfterSeconds
    });
    const message = '请求过于频繁，请稍后再试。';
    if (scope === 'page') {
        return NextResponse.json(
            { error: message, code: 'rate_limited', retry_after_seconds: decision.retryAfterSeconds },
            { status: 429, headers: { 'Retry-After': String(decision.retryAfterSeconds) } }
        );
    }
    // Agent 侧必须遵守自己的错误契约：嵌套 error、retryable、request_id 和 X-Request-Id，
    // 否则技能脚本读不到 retryable，会把一次可恢复的 429 当终态失败。
    return agentErrorResponse(
        new AgentApiError({
            code: 'rate_limited',
            message,
            status: 429,
            retryable: true,
            retryAfterSeconds: decision.retryAfterSeconds
        }),
        createRequestId()
    );
}
