import { AgentApiError } from './api-error-response';
import { appLogger } from './app-logger';
import {
    clearAuthAttemptsForHeaders,
    enforceAuthAttemptLimitForHeaders,
    recordAuthFailureForHeaders
} from './auth-attempt-limit';
import { isCrossSiteRequest } from './same-origin-guard';
import { verifyPasswordHash } from './server-runtime';
import crypto from 'crypto';
import { NextRequest } from 'next/server';

export function assertAgentAuthorized(
    request: NextRequest,
    env: Record<string, string | undefined> = process.env
): void {
    // 浏览器发起的跨站请求一定带 Origin：与页面接口用同一套守卫，
    // 防止恶意页面借受害浏览器消耗生成额度（未设访问码的部署尤其危险）。
    if (isCrossSiteRequest(request)) {
        throw new AgentApiError({
            code: 'unauthorized',
            message: '未授权：不允许跨站来源发起的请求。',
            status: 403,
            retryable: false
        });
    }
    const headers = request.headers;
    const configuredToken = env.AGENT_API_TOKEN?.trim();
    if (configuredToken) {
        warnOnShortAgentToken(configuredToken);
        const authorization = headers.get('authorization') || '';
        const expected = `Bearer ${configuredToken}`;
        if (!timingSafeStringEqual(authorization, expected)) {
            // Bearer 分支同样计失败：否则低熵令牌就是可在公网无限爆破的入口。
            const limited = enforceAuthAttemptLimitForHeaders(headers, env, 'agent');
            if (limited) {
                throw rateLimitedError(limited.retryAfterSeconds);
            }
            recordAuthFailureForHeaders(headers, env, 'agent');
            throw new AgentApiError({
                code: 'unauthorized',
                message: '未授权：Bearer token 无效或缺失。',
                status: 401,
                retryable: false
            });
        }
        clearAuthAttemptsForHeaders(headers, env, 'agent');
        return;
    }

    const appPassword = env.APP_PASSWORD?.trim();
    // 两个凭据都没配时 Agent 端点不设防：这是本地开发的既有约定（部署侧由
    // 回环绑定与启动断言兜底），不要在请求层改成默认拒绝，否则本地流程全断。
    if (!appPassword) return;

    // 访问码是共享口令、只有一层 SHA-256：和页面接口一样必须计失败次数。
    // 否则只要不配 AGENT_API_TOKEN，这里就是绕过页面限流的无限试码入口。
    const limited = enforceAuthAttemptLimitForHeaders(headers, env, 'agent');
    if (limited) {
        throw rateLimitedError(limited.retryAfterSeconds);
    }

    const passwordHash = headers.get('x-app-password-hash');
    if (!passwordHash) {
        throw new AgentApiError({
            code: 'unauthorized',
            message: '未授权：访问码哈希无效或缺失。',
            status: 401,
            retryable: false
        });
    }
    if (!verifyPasswordHash(passwordHash, appPassword)) {
        recordAuthFailureForHeaders(headers, env, 'agent');
        throw new AgentApiError({
            code: 'unauthorized',
            message: '未授权：访问码哈希无效或缺失。',
            status: 401,
            retryable: false
        });
    }
    clearAuthAttemptsForHeaders(headers, env, 'agent');
}

const MIN_AGENT_TOKEN_LENGTH = 16;
let warnedShortToken = false;

/** 短令牌在一次进程内只提示一次：策略建议，不拒绝请求（拒绝会让已有部署直接不可用）。 */
function warnOnShortAgentToken(token: string): void {
    if (warnedShortToken || token.length >= MIN_AGENT_TOKEN_LENGTH) return;
    warnedShortToken = true;
    appLogger.warn('AGENT_API_TOKEN 少于 16 位，公网部署建议改用 32 位以上随机串。', {
        length: token.length
    });
}

function rateLimitedError(retryAfterSeconds: number): AgentApiError {
    return new AgentApiError({
        code: 'rate_limited',
        message: '访问码尝试次数过多，请稍后再试。',
        status: 429,
        retryable: true,
        retryAfterSeconds
    });
}

function timingSafeStringEqual(actual: string, expected: string): boolean {
    const actualHash = crypto.createHash('sha256').update(actual).digest();
    const expectedHash = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(actualHash, expectedHash);
}
