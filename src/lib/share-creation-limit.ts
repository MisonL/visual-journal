/**
 * 分享创建限流：单次请求最大 30MB 且每次落一个文件，没有配额就能被
 * 循环调用写爆磁盘。这里按「创建者」做滑动窗口，窗口内超过上限直接拒绝。
 *
 * 只统计创建次数，不记录内容；键默认取来源 IP，便于多用户部署时互不影响。
 */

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

export function resolveShareCreationKey(request: Request): string {
    const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const realIp = request.headers.get('x-real-ip')?.trim();
    return forwarded || realIp || 'local';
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
