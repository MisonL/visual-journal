import { createRequestId } from './agent-state-store';
import { AgentApiError, agentErrorResponse } from './api-error-response';
import { appLogger } from './app-logger';
import { createLogThrottle } from './log-throttle';
import {
    RequestRateWindow,
    getRequestRateWindow,
    readRequestRateLimitConfig,
    readTrustedProxyHops,
    resolveClientKey,
    resolveWriteGlobalBucketMax
} from './request-rate-limit';
import { NextRequest, NextResponse } from 'next/server';

const limitLogThrottle = createLogThrottle();

/**
 * 生成类接口的统一限流闸门：超限时返回 429，未超限返回 null。
 *
 * 计数按来源 IP，窗口与额度由 VJ_RATE_LIMIT_MAX / VJ_RATE_LIMIT_WINDOW_MS 控制，
 * VJ_RATE_LIMIT_DISABLED=1 可整体关闭。
 *
 * 调用点都排在幂等重放判定之前：复用同一个 Idempotency-Key 的轮询/重试同样扣来源额度。
 * 这是刻意取舍——重放不走上游、不计费，但照样查库、组装响应，重试风暴打在重放路径上也是
 * 攻击面；代价是反复重试的客户端会先撞上 429，要等窗口过去。
 */
// 全局兜底桶：直连部署下客户端可以每请求换一个伪造 X-Forwarded-For，来源桶永远
// 打不满。共享访问码意味着额度上限也是成本上限，所以除来源桶外再按「上限 × 10」
// 兜一层总量，乘积经 resolveWriteGlobalBucketMax 封顶十万（与写接口那组同一个上界，
// 否则 VJ_RATE_LIMIT_MAX=100000 时单键数组是 1,000,000 个时间戳）；
// 关闭限流（VJ_RATE_LIMIT_DISABLED=1）时一并失效。
const GLOBAL_RATE_LIMIT_MULTIPLIER = 10;
const GLOBAL_RATE_LIMIT_KEY = 'generation:__global__';

let cachedGlobalWindow: RequestRateWindow | null = null;
let cachedGlobalSignature = '';

/** 测试用：丢弃缓存的全局兜底窗口，避免用例之间共享累计额度。 */
export function resetGenerationRateLimitForTests(): void {
    cachedGlobalWindow = null;
    cachedGlobalSignature = '';
}

function clearGlobalGenerationWindow(): void {
    // 关闭期间丢弃缓存的全局窗口：重新打开时不能复用关闭前的累计额度。
    cachedGlobalWindow = null;
    cachedGlobalSignature = '';
}

function getGlobalGenerationWindow(env: Record<string, string | undefined>): RequestRateWindow | null {
    const config = readRequestRateLimitConfig(env);
    if (!config) {
        clearGlobalGenerationWindow();
        return null;
    }
    const globalMax = resolveWriteGlobalBucketMax(config.max);
    const signature = `${globalMax}:${config.windowMs}`;
    if (!cachedGlobalWindow || cachedGlobalSignature !== signature) {
        cachedGlobalWindow = new RequestRateWindow({
            max: globalMax,
            windowMs: config.windowMs
        });
        cachedGlobalSignature = signature;
    }
    return cachedGlobalWindow;
}

/** 仅用于日志归因：额度按客户端共享，不按 scope 分桶。 */
export type GenerationRateLimitScope = 'page' | 'agent' | 'agent-edit' | 'agent-job';

export function enforceGenerationRateLimit(
    request: NextRequest,
    scope: GenerationRateLimitScope,
    env: Record<string, string | undefined> = process.env
): NextResponse | null {
    const window = getRequestRateWindow(env);
    if (!window) {
        // 关闭限流时也要清掉全局窗口：上面 getRequestRateWindow 只清了自己的缓存。
        clearGlobalGenerationWindow();
        return null;
    }

    const clientKey = resolveClientKey(request.headers, readTrustedProxyHops(env));
    // 只读预检全局桶：已经打满时直接拒绝，不白扣来源槽（否则受害者恢复后额度被吃）。
    const globalPrecheck = getGlobalGenerationWindow(env)?.wouldExceed(GLOBAL_RATE_LIMIT_KEY);
    if (globalPrecheck?.blocked) {
        return rateLimitedResponse(scope, globalPrecheck.retryAfterSeconds, clientKey);
    }
    // 先判来源桶：已经被自己的额度拒掉的请求不再消耗全局槽位，否则单个客户端
    // 超额后的重试风暴（重连、脚本重试）就能把所有人一起锁死。伪造 XFF 的请求
    // 每次来源桶都是新的、必然放行，所以下面一定会消耗全局槽位，反伪造目标不变。
    // 所有计费入口共用同一个桶：否则每个端点各有一份额度，等于把上限乘了端点数量。
    const decision = window.consume(clientKey);
    if (!decision.allowed) {
        return rateLimitedResponse(scope, decision.retryAfterSeconds, clientKey);
    }
    const globalDecision = getGlobalGenerationWindow(env)?.consume(GLOBAL_RATE_LIMIT_KEY);
    if (globalDecision && !globalDecision.allowed) {
        return rateLimitedResponse(scope, globalDecision.retryAfterSeconds, clientKey);
    }
    return null;
}

function rateLimitedResponse(
    scope: GenerationRateLimitScope,
    retryAfterSeconds: number,
    clientKey: string
): NextResponse {
    // 桶满后每个被拒请求都会走到这里，按 scope 降噪到每分钟一条，
    // 否则伪造来源的连续请求能把 300 条日志环冲光。
    if (limitLogThrottle.shouldLog(`generation:${scope}`)) {
        appLogger.warn('生成请求超过按客户端限流，已拒绝（同类日志每分钟最多一条）。', {
            scope,
            client: clientKey,
            retryAfterSeconds
        });
    }
    const message = '请求过于频繁，请稍后再试。';
    if (scope === 'page') {
        return NextResponse.json(
            { error: message, code: 'rate_limited', retry_after_seconds: retryAfterSeconds },
            { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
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
            retryAfterSeconds
        }),
        createRequestId()
    );
}
