/**
 * 分享创建限流：单次请求最大 30MB 且每次落一个文件，没有配额就能被
 * 循环调用写爆磁盘。这里按「创建者」做滑动窗口，窗口内超过上限直接拒绝。
 *
 * 只统计创建次数，不记录内容；键按可信代理跳数取来源 IP，和生成限流用同一套
 * 解析规则——直接把 X-Forwarded-For 最左值当身份，客户端换个头就换桶了。
 */
import { readTrustedProxyHops, resolveClientKey } from './request-rate-limit';

export const SHARE_CREATION_WINDOW_MS = 10 * 60 * 1000;
export const MAX_SHARE_CREATIONS_PER_WINDOW = 30;
const MAX_TRACKED_KEYS = 2000;

type CreationState = {
    count: number;
    firstCreatedAt: number;
};

const creations = new Map<string, CreationState>();

function prune(now: number): void {
    for (const [key, state] of creations) {
        if (now - state.firstCreatedAt > SHARE_CREATION_WINDOW_MS) creations.delete(key);
    }
    while (creations.size > MAX_TRACKED_KEYS) {
        const oldest = creations.keys().next().value;
        if (oldest === undefined) break;
        creations.delete(oldest);
    }
}

export function resolveShareCreationKey(
    request: Request,
    env: Record<string, string | undefined> = process.env
): string {
    return resolveClientKey(request.headers, readTrustedProxyHops(env));
}

/**
 * 判断并立刻占用一次配额。
 *
 * 先查后记的写法在 `await` 之间留了窗口：并发突发能全部通过同一个窗口。
 * 这里把检查和记账合成一次同步调用，代价是后续失败也会占掉配额。
 */
export function tryConsumeShareCreation(key: string, now = Date.now()): boolean {
    prune(now);
    const state = creations.get(key);
    if (!state || now - state.firstCreatedAt > SHARE_CREATION_WINDOW_MS) {
        creations.set(key, { count: 1, firstCreatedAt: now });
        return true;
    }
    if (state.count >= MAX_SHARE_CREATIONS_PER_WINDOW) return false;
    state.count += 1;
    creations.set(key, state);
    return true;
}

/** 判断本次创建是否还有配额；不消耗配额。 */
export function isShareCreationAllowed(key: string, now = Date.now()): boolean {
    prune(now);
    const state = creations.get(key);
    if (!state) return true;
    if (now - state.firstCreatedAt > SHARE_CREATION_WINDOW_MS) return true;
    return state.count < MAX_SHARE_CREATIONS_PER_WINDOW;
}

/** 创建成功后记账。 */
export function recordShareCreation(key: string, now = Date.now()): void {
    prune(now);
    const state = creations.get(key);
    if (!state || now - state.firstCreatedAt > SHARE_CREATION_WINDOW_MS) {
        creations.set(key, { count: 1, firstCreatedAt: now });
        return;
    }
    state.count += 1;
    creations.set(key, state);
}

export function resetShareCreationLimitsForTests(): void {
    creations.clear();
}
