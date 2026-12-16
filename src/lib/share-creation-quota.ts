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
    tryConsumeShareCreation
} from './share-creation-limit';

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
