import { AgentApiError } from './api-error-response';
import {
    clearAuthAttemptsForHeaders,
    enforceAuthAttemptLimitForHeaders,
    recordAuthFailureForHeaders
} from './auth-attempt-limit';
import { verifyPasswordHash } from './server-runtime';
import crypto from 'crypto';

export function assertAgentAuthorized(headers: Headers, env: Record<string, string | undefined> = process.env): void {
    const configuredToken = env.AGENT_API_TOKEN?.trim();
    if (configuredToken) {
        const authorization = headers.get('authorization') || '';
        const expected = `Bearer ${configuredToken}`;
        if (!timingSafeStringEqual(authorization, expected)) {
            throw new AgentApiError({
                code: 'unauthorized',
                message: '未授权：Bearer token 无效或缺失。',
                status: 401,
                retryable: false
            });
        }
        return;
    }

    const appPassword = env.APP_PASSWORD?.trim();
    if (!appPassword) return;

    // 访问码是共享口令、只有一层 SHA-256：和页面接口一样必须计失败次数。
    // 否则只要不配 AGENT_API_TOKEN，这里就是绕过页面限流的无限试码入口。
    const limited = enforceAuthAttemptLimitForHeaders(headers, env, 'agent');
    if (limited) {
        throw new AgentApiError({
            code: 'rate_limited',
            message: '访问码尝试次数过多，请稍后再试。',
            status: 429,
            retryable: true,
            retryAfterSeconds: limited.retryAfterSeconds
        });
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

function timingSafeStringEqual(actual: string, expected: string): boolean {
    const actualHash = crypto.createHash('sha256').update(actual).digest();
    const expectedHash = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(actualHash, expectedHash);
}
