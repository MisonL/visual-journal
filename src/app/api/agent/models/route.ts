import { assertAgentAuthorized } from '@/lib/agent-auth';
import { buildAgentModelDirectory, probeAgentModelDirectory } from '@/lib/agent-model-directory';
import { createRequestId } from '@/lib/agent-state-store';
import { AgentApiError, agentErrorResponse, normalizeAgentError } from '@/lib/api-error-response';
import { RequestRateWindow, readTrustedProxyHops, resolveClientKey } from '@/lib/request-rate-limit';
import { verifyAccessToken } from '@/lib/server-runtime';
import { NextRequest, NextResponse } from 'next/server';

// 探针对每个渠道发真实出站请求：持令牌者循环触发会持续消耗上游配额，
// 所以单独限一个窗口（与生成额度分开，生成限额不该被探测吃掉）。
const PROBE_WINDOW_MAX = 5;
const PROBE_WINDOW_MS = 60_000;
const PROBE_GLOBAL_KEY = 'probe:__global__';
const PROBE_GLOBAL_MULTIPLIER = 10;
let cachedProbeWindow: RequestRateWindow | null = null;
let cachedProbeGlobalWindow: RequestRateWindow | null = null;

/** 测试用：丢弃缓存的探测窗口，避免用例之间共用额度。 */
export function resetModelProbeLimitsForTests(): void {
    cachedProbeWindow = null;
    cachedProbeGlobalWindow = null;
}

function consumeProbeQuota(request: NextRequest): { retryAfterSeconds: number } | null {
    cachedProbeWindow ??= new RequestRateWindow({ max: PROBE_WINDOW_MAX, windowMs: PROBE_WINDOW_MS });
    cachedProbeGlobalWindow ??= new RequestRateWindow({
        max: PROBE_WINDOW_MAX * PROBE_GLOBAL_MULTIPLIER,
        windowMs: PROBE_WINDOW_MS
    });
    // 全局预检：已打满时不扣来源槽；伪造 XFF 每次都是新来源，仍会走到全局扣减。
    const globalPrecheck = cachedProbeGlobalWindow.wouldExceed(PROBE_GLOBAL_KEY);
    if (globalPrecheck.blocked) return { retryAfterSeconds: globalPrecheck.retryAfterSeconds };
    const clientKey = resolveClientKey(request.headers, readTrustedProxyHops());
    const decision = cachedProbeWindow.consume(clientKey);
    if (!decision.allowed) return { retryAfterSeconds: decision.retryAfterSeconds };
    const globalDecision = cachedProbeGlobalWindow.consume(PROBE_GLOBAL_KEY);
    return globalDecision.allowed ? null : { retryAfterSeconds: globalDecision.retryAfterSeconds };
}

export async function GET(request: NextRequest) {
    const probe = request.nextUrl.searchParams.get('probe') === 'true';
    const requestId = createRequestId();
    try {
        const authenticated = authorizeModelRequest(request, probe);
        if (!probe) {
            const directory = buildAgentModelDirectory(process.env);
            if (!authenticated) redactUnauthenticatedDirectory(directory);
            // 目录按是否认证返回不同视图（未认证会抹掉渠道 id/host）：不能进
            // 任何缓存，否则同一私有缓存 30 秒内会把完整目录回给未认证请求。
            return NextResponse.json(directory, {
                headers: { 'cache-control': 'private, no-store' }
            });
        }
        const probeLimited = consumeProbeQuota(request);
        if (probeLimited) {
            throw new AgentApiError({
                code: 'rate_limited',
                message: '模型探测过于频繁，请稍后再试。',
                status: 429,
                retryable: true,
                retryAfterSeconds: probeLimited.retryAfterSeconds
            });
        }
        const directory = await probeAgentModelDirectory(process.env);
        return NextResponse.json(directory, {
            headers: { 'cache-control': 'no-store', 'X-Request-Id': requestId }
        });
    } catch (error) {
        return agentErrorResponse(normalizeAgentError(error), requestId);
    }
}

function authorizeModelRequest(request: NextRequest, probe: boolean): boolean {
    const configuredAgentToken = process.env.AGENT_API_TOKEN?.trim();
    const configuredAppPassword = process.env.APP_PASSWORD?.trim();
    if (!configuredAgentToken && !configuredAppPassword) {
        if (probe) {
            throw new AgentApiError({
                code: 'unauthorized',
                message: '模型渠道探测需要配置 AGENT_API_TOKEN 或 APP_PASSWORD。',
                status: 401,
                retryable: false
            });
        }
        return false;
    }
    if (!probe) {
        try {
            assertAgentAuthorized(request);
            return true;
        } catch {
            // Declaration reads remain available without credentials, but only
            // authenticated callers may receive deployment details.
            return false;
        }
    }
    try {
        assertAgentAuthorized(request);
        return true;
    } catch (error) {
        const accessCookie = request.cookies.get('gptImageAccess')?.value;
        // The workbench already proves APP_PASSWORD through this short-lived cookie.
        // Keep AGENT_API_TOKEN as the machine-client credential while allowing the
        // authenticated browser session to discover channel models.
        if (!configuredAppPassword || !verifyAccessToken(accessCookie, configuredAppPassword)) {
            throw error;
        }
        return true;
    }
}

function redactUnauthenticatedDirectory(directory: ReturnType<typeof buildAgentModelDirectory>): void {
    directory.channels.forEach((channel, index) => {
        const hadMixedCredentials = channel.model_allowlist_state === 'mixed';
        // Keep model IDs available so an unauthenticated local workbench can
        // preserve channel/model compatibility, but do not disclose deployment
        // channel names, explicit allowlist markers, or health/probe details.
        channel.id = `channel-${index + 1}`;
        delete channel.host;
        channel.declared_models = [];
        channel.model_allowlist_configured = false;
        // A shared channel may contain both restricted and unrestricted
        // credentials. Keep an anonymous marker so the selector does not
        // mistake retained model IDs for a complete allowlist, without
        // disclosing the concrete credential mix.
        if (hadMixedCredentials) channel.model_allowlist_state = 'redacted';
        else delete channel.model_allowlist_state;
        channel.probe_status = 'not_probed';
        delete channel.http_status;
        delete channel.error_code;
    });
}
