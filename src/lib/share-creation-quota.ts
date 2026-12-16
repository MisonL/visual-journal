/**
 * 分享创建配额：所有会落盘写分享文件的入口都要经过这里。
 *
 * 单次分享最大 30MB，没有配额就能被循环调用写爆磁盘。页面分享和 Agent 产物
 * 转分享是两条独立路由，配额必须共用同一套桶——只在一个路由上做，
 * 另一个就成了绕过口。
 */
import {
    SHARE_CREATION_WINDOW_MS,
    readShareCreationMax,
    resolveShareCreationKey,
    shareCreationSlotExceeded,
    tryConsumeShareCreation
} from './share-creation-limit';

/**
 * 不扣额的预检：解析 multipart 之前先看配额，否则 chunked 大正文会被整份
 * 解析完才 429。扣额仍在解析成功后做，保证 413 不烧名额。
 */
export function shareCreationQuotaExceeded(
    request: Request,
    env: Record<string, string | undefined> = process.env
): { retryAfterSeconds: number } | null {
    const max = readShareCreationMax(env);
    if (shareCreationSlotExceeded(resolveShareCreationKey(request, env), Date.now(), max)) {
        return { retryAfterSeconds: Math.ceil(SHARE_CREATION_WINDOW_MS / 1000) };
    }
    return null;
}

export function tryConsumeShareCreationQuota(
    request: Request,
    env: Record<string, string | undefined> = process.env
): { retryAfterSeconds: number } | null {
    const key = resolveShareCreationKey(request, env);
    if (tryConsumeShareCreation(key, Date.now(), readShareCreationMax(env))) {
        return null;
    }
    return { retryAfterSeconds: Math.ceil(SHARE_CREATION_WINDOW_MS / 1000) };
}
