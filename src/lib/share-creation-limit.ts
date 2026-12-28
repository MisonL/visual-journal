/**
 * 分享创建限流：单次请求最大 30MB 且每次落一个文件，没有配额就能被
 * 循环调用写爆磁盘。这里按「创建者」做定长窗口：从该来源第一次创建起算 10 分钟，到点整桶清零
 * （`slotExceeded`/`consumeSlot` 比的是 `firstCreatedAt`，不是逐笔时间戳），窗口内超过上限直接拒绝。
 *
 * 只统计创建次数，不记录内容；键按可信代理跳数取来源 IP，和生成限流用同一套
 * 解析规则——直接把 X-Forwarded-For 最左值当身份，客户端换个头就换桶了。
 */
import { shown, warnConfigOnce } from './config-warning';
import { readTrustedProxyHops, resolveClientKey, resolveWriteGlobalBucketMax } from './request-rate-limit';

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

// 每来源上限的合法上界：与写侧 `MAX_CONFIG_REQUESTS`、登录侧 `MAX_ATTEMPT_COUNT` 同一数值口径。
export const MAX_SHARE_CREATIONS_UPPER_BOUND = 100_000;

/** 窗口内允许的创建次数；VJ_SHARE_CREATION_MAX 覆盖默认值，非法/未设走默认。 */
export function readShareCreationMax(env: Record<string, string | undefined> = process.env): number {
    const raw = env.VJ_SHARE_CREATION_MAX?.trim();
    if (!raw) return MAX_SHARE_CREATIONS_PER_WINDOW;
    const parsed = Number(raw);
    // 判据与另几个额度旋钮同档：非负整数。`0` 是 `.env.example` 写明的关闭值，但小数与负数不是：
    // 旧实现把 0.5 floor 成 0、把 -1 原样带过，两者都落进 tryConsumeShareCreation 的
    // `!(max > 0)` 关闭分支，配额静默失效。`-0` 也按非法（既不满足 < 0 又满足 === 0）。
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || Object.is(parsed, -0)) {
        warnConfigOnce(
            'share-creation:invalid',
            `[share-creation] 配置 VJ_SHARE_CREATION_MAX=${shown(raw)} 不是非负整数，按 ${MAX_SHARE_CREATIONS_PER_WINDOW} 处理`
        );
        return MAX_SHARE_CREATIONS_PER_WINDOW;
    }
    // 越界往「更宽但仍有界」夹，理由与写侧/上传侧同一：不夹就是「创建次数不设上限」，
    // 配额名存实亡。这里的桶是计数而不是时间戳数组，但乘出来的全局额度（1e5 × 10）同样
    // 挡不住任何东西，所以全局容量另走 resolveShareCreationGlobalMax 的十万封顶。
    if (parsed > MAX_SHARE_CREATIONS_UPPER_BOUND) {
        warnConfigOnce(
            'share-creation:cap',
            `[share-creation] 配置 VJ_SHARE_CREATION_MAX=${shown(raw)} 超出上界 ${MAX_SHARE_CREATIONS_UPPER_BOUND}，按 ${MAX_SHARE_CREATIONS_UPPER_BOUND} 处理`
        );
        return MAX_SHARE_CREATIONS_UPPER_BOUND;
    }
    return parsed;
}

/** 全局兜底桶 = `max(1, min(每来源上限 × 10, 100000))`，倍率与封顶都取自写侧的
 * `resolveWriteGlobalBucketMax`，与写/生成/上传侧同一个函数，所以这几处乘出来的上界不会各自漂移。
 * 外层 `max(1, …)` 只有传进小于 0.1 的值才会抬到 1：`readShareCreationMax` 只产出非负整数，而两个调用点
 * 在 `max <= 0` 时已经整体关闭配额，生产路径走不到这层 floor。 */
export function resolveShareCreationGlobalMax(max: number): number {
    return Math.max(1, resolveWriteGlobalBucketMax(max));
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
// 全局兜底桶：伪造 X-Forwarded-For 能让来源桶永远打不满，总量仍然要封顶。
// 默认上限的 10 倍额度足够正常的多人使用，把「循环写盘」压到 300 份 / 10 分钟；
// 倍率与十万封顶都在 `resolveShareCreationGlobalMax` 里，不在本文件另写一份。
const GLOBAL_CREATION_KEY = 'share:__global__';

function slotExceeded(key: string, max: number, now: number): boolean {
    const state = creations.get(key);
    if (!state) return false;
    if (now - state.firstCreatedAt > SHARE_CREATION_WINDOW_MS) return false;
    return state.count >= max;
}

function consumeSlot(key: string, max: number, now: number): boolean {
    prune(now);
    const state = creations.get(key);
    if (!state || now - state.firstCreatedAt > SHARE_CREATION_WINDOW_MS) {
        creations.set(key, { count: 1, firstCreatedAt: now });
        return true;
    }
    if (state.count >= max) return false;
    state.count += 1;
    creations.set(key, state);
    return true;
}

export function tryConsumeShareCreation(key: string, now = Date.now(), max = MAX_SHARE_CREATIONS_PER_WINDOW): boolean {
    // 上限 <= 0 表示显式关闭配额（本地调试或信任环境）。
    if (!(max > 0)) return true;
    // 全局桶已满就直接拒绝，不白扣来源槽；否则先扣来源桶（伪造 XFF 每次都是
    // 新来源、必然通过，下面仍会消耗全局槽位，总量封顶不受影响），再扣全局。
    if (slotExceeded(GLOBAL_CREATION_KEY, resolveShareCreationGlobalMax(max), now)) return false;
    if (!consumeSlot(key, max, now)) return false;
    return consumeSlot(GLOBAL_CREATION_KEY, resolveShareCreationGlobalMax(max), now);
}

/** 只查不扣：解析大正文之前先看配额是否已满，满了就先 429，不必整份解析。 */
export function shareCreationSlotExceeded(
    key: string,
    now = Date.now(),
    max = MAX_SHARE_CREATIONS_PER_WINDOW
): boolean {
    if (!(max > 0)) return false;
    if (slotExceeded(GLOBAL_CREATION_KEY, resolveShareCreationGlobalMax(max), now)) return true;
    return slotExceeded(key, max, now);
}

export function resetShareCreationLimitsForTests(): void {
    creations.clear();
}
