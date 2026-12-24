import { readTrustedProxyHops, resolveClientKey } from './request-rate-limit';

/**
 * 分享访问码的失败计数桶。
 *
 * 只按 token 计数的话，任何人试错几次就能让合法访问者被锁在门外；只按来源计数的话，
 * 无反代部署下客户端可以伪造 X-Forwarded-For 每请求换桶。所以两个桶都记。
 * 状态放在模块里是为了能单独测（路由文件不能导出测试钩子）。
 */
const MAX_ACCESS_FAILURES = 10;
const ACCESS_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_ACCESS_FAILURE_TOKENS = 1000;
// token 全局桶：直连部署（无反代写 X-Forwarded-For）下客户端可以每请求换一个伪造 IP，
// token|来源 桶拦不住；用 10 倍宽的全局上限兜底，同时把「锁死所有访问者」的
// DoS 门槛从 10 次抬高到 100 次。
const MAX_ACCESS_FAILURES_PER_TOKEN = 100;
// token 桶同样要有上限，否则「每个 token 只失败一次」的洪水能让 Map 无界增长。
const MAX_TRACKED_FAILED_TOKENS = 1000;
// 全表扫描不能每请求都跑：随机 token 洪水会把「省一次库读」换成每请求扫两千项。
// 判定本身按条目里的时间戳做，节流不影响正确性。
const ACCESS_FAILURE_PRUNE_INTERVAL_MS = 60_000;
let lastPruneAtMs = 0;

export type AccessFailureState = {
    count: number;
    firstFailedAt: number;
    blockedUntil?: number;
};

const accessFailures = new Map<string, AccessFailureState>();
const tokenAccessFailures = new Map<string, AccessFailureState>();

function pruneExpiredAccessFailures(now: number, force = false) {
    if (!force && now - lastPruneAtMs < ACCESS_FAILURE_PRUNE_INTERVAL_MS) return;
    lastPruneAtMs = now;
    for (const bucket of [accessFailures, tokenAccessFailures]) {
        for (const [key, state] of bucket) {
            const blocked = Boolean(state.blockedUntil && state.blockedUntil > now);
            const withinWindow = now - state.firstFailedAt <= ACCESS_FAILURE_WINDOW_MS;
            if (!blocked && !withinWindow) {
                bucket.delete(key);
            }
        }
    }
}

function trimBucket(bucket: Map<string, AccessFailureState>, limit: number, now: number, keepKey: string) {
    // 只在超过两倍硬上限时淘汰：两倍以内的过期条目交给 60 秒节流的全表 prune，
    // 否则桶条数一过 1000，每次失败尝试都要扫上千项（与「别每请求扫两千项」的设计相反）。
    // 淘汰也只削到两倍上限，不再继续往 1× 削——每削一条都会再全表扫一遍。
    while (bucket.size > limit * 2) {
        // 先清理已经无用的：未封禁且过了计数窗口、或封禁已到期的桶。仍在窗口内
        // 攒计数的新来源（未封禁）不能动，否则两个新来源交替失败会互相把对方清零。
        // 表里全是活跃封禁或窗口内条目时按插入顺序丢最老的一条，保证表仍然有界。
        // 刚记下失败的 keepKey 永远不能动。
        let victim: string | undefined;
        for (const [key, state] of bucket) {
            if (!state.blockedUntil && now - state.firstFailedAt > ACCESS_FAILURE_WINDOW_MS) {
                victim = key;
                break;
            }
        }
        if (victim === undefined) {
            for (const [key, state] of bucket) {
                if (key === keepKey) continue;
                if (state.blockedUntil && state.blockedUntil <= now) {
                    victim = key;
                    break;
                }
            }
            if (victim === undefined) {
                for (const key of bucket.keys()) {
                    if (key !== keepKey) {
                        victim = key;
                        break;
                    }
                }
            }
        }
        if (victim === undefined) return;
        bucket.delete(victim);
    }
}

export function accessFailureKey(request: Request, token: string): string {
    return `${token}|${resolveClientKey(request.headers, readTrustedProxyHops())}`;
}

export function isAccessBlocked(failureKey: string, token: string, now: number): boolean {
    pruneExpiredAccessFailures(now);
    const clientState = accessFailures.get(failureKey);
    if (clientState) {
        if (clientState.blockedUntil && clientState.blockedUntil > now) return true;
        if (clientState.blockedUntil && clientState.blockedUntil <= now) accessFailures.delete(failureKey);
    }
    const tokenState = tokenAccessFailures.get(token);
    if (tokenState) {
        if (tokenState.blockedUntil && tokenState.blockedUntil > now) return true;
        if (tokenState.blockedUntil && tokenState.blockedUntil <= now) tokenAccessFailures.delete(token);
    }
    return false;
}

function bumpFailureBucket(
    bucket: Map<string, AccessFailureState>,
    key: string,
    now: number,
    maxFailures: number,
    evictOldest?: () => void
) {
    const current = bucket.get(key);
    // 封禁仍有效时不能因为计数窗口滚过去就重置状态，否则活跃封禁会被提前解除。
    const activeBlock = current?.blockedUntil !== undefined && current.blockedUntil > now;
    const state =
        current && (now - current.firstFailedAt <= ACCESS_FAILURE_WINDOW_MS || activeBlock)
            ? current
            : { count: 0, firstFailedAt: now };
    state.count += 1;
    if (state.count >= maxFailures) {
        state.blockedUntil = now + ACCESS_FAILURE_WINDOW_MS;
    }
    bucket.delete(key);
    bucket.set(key, state);
    evictOldest?.();
}

export function recordAccessFailure(failureKey: string, token: string, now: number) {
    pruneExpiredAccessFailures(now);
    bumpFailureBucket(accessFailures, failureKey, now, MAX_ACCESS_FAILURES, () =>
        trimBucket(accessFailures, MAX_TRACKED_ACCESS_FAILURE_TOKENS, now, failureKey)
    );
    bumpFailureBucket(tokenAccessFailures, token, now, MAX_ACCESS_FAILURES_PER_TOKEN, () =>
        trimBucket(tokenAccessFailures, MAX_TRACKED_FAILED_TOKENS, now, token)
    );
}

export function clearAccessFailure(failureKey: string) {
    // 只清来源桶：token 全局桶如果也清，直连部署下攻击者可以「99 次失败后
    // 用正确码成功一次」重置计数——正确码不外泄时这条路径不存在，保留累积更稳。
    accessFailures.delete(failureKey);
}

/** 测试用：清空两个桶，避免用例互相污染。 */
export function resetShareAccessFailuresForTests(): void {
    accessFailures.clear();
    tokenAccessFailures.clear();
    lastPruneAtMs = 0;
}

/** 测试用：强制全表清理一次（绕过节流）。 */
export function pruneAccessFailuresForTests(now: number): void {
    pruneExpiredAccessFailures(now, true);
}

/** 测试用：预置 token 全局桶。 */
export function primeTokenAccessFailureForTests(token: string, state: AccessFailureState): void {
    tokenAccessFailures.set(token, state);
}

/** 测试用：token 桶数量。 */
export function tokenAccessFailureBucketCountForTests(): number {
    return tokenAccessFailures.size;
}

/** 测试用：预置一个桶，模拟「已经攒了很多不同来源」的压力。 */
export function primeAccessFailureForTests(key: string, state: AccessFailureState): void {
    accessFailures.set(key, state);
}

/** 测试用：当前来源桶数量。 */
export function accessFailureBucketCountForTests(): number {
    return accessFailures.size;
}
