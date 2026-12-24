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
const MAX_TRACKED_ACCESS_FAILURE_KEYS = 1000;
// token 全局桶：直连部署（无反代写 X-Forwarded-For）下客户端可以每请求换一个伪造 IP，
// token|来源 桶拦不住；用 10 倍宽的全局上限兜底，同时把「锁死所有访问者」的
// DoS 门槛从 10 次抬高到 100 次。
const MAX_ACCESS_FAILURES_PER_TOKEN = 100;
// token 桶同样要有上限：不存在的 token 在 404/410 就短路、不会进计数，但真实分享多起来时
// 「每个 token 只失败一次」一样能让这张表无界增长。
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
    // 时钟回拨时 lastPruneAtMs 在未来，也该允许清理，否则 prune 会停摆到回拨量 + 60s。
    // 已知残留（记录，不修）：blockedUntil 与 firstFailedAt 都是绝对时间戳，整机时钟回拨会把
    // 已生效的封禁和计数窗口一起拉长，前跳则会提前解封、并把窗口内计数当过期清掉（等于送一轮
    // 新预算）。这里不加折算：判定本身始终自洽，而能任意调系统时钟的本来就是本机管理员。
    if (!force && now >= lastPruneAtMs && now - lastPruneAtMs < ACCESS_FAILURE_PRUNE_INTERVAL_MS) return;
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
    // 攒到裁剪目标的两倍才做一次单遍裁剪，削回 limit（keepKey 另算，最多 limit+1）：
    // 这样洪水期每 1000 次插入才扫一次表，摊薄后是 O(1)，不会每请求扫两千项。
    // 表大小的真实峰值上限是 2*limit+1（触发裁剪前那一次插入）。
    // 一次遍历分类：过期桶不进名单直接丢弃；活跃封禁最多占一半名额，窗口内未封禁的
    // 新来源至少占一半名额，两类都按 Map 迭代序丢最久未记账的条目，刚记下失败的
    // keepKey 永远保留。
    // 固有取舍（记录，不修）：表有界，所以封禁能被「再造满一半名额的新封禁」挤掉。
    // 一个活跃封禁 = 一个攒满 10 次失败的 token|来源 键，而且挤掉那一刻它必须还没过期，
    // 所以要动最老的封禁，得在同一时刻备好 ≥501 个还没过期的封禁键 ≈ ≥5010 次失败请求；
    // token 全局桶在 100 次就锁死该 token，每个 token 最多贡献 10 个封禁键，背后至少 51 个
    // 真实存在、设了访问码的 token。把表填过触发线（2*limit）还得再 ~1500 个「只失败一次」
    // 的键，同一 token 锁死前能贡献约 100 个，再加 ~15 个 token。
    // 合计 ≥6510 次失败、≥66 个真实 token；填充键与封禁都得在裁剪那一刻还活着，所以整场洪水
    // 要挤进一个 15 分钟窗口，最低速率 ≈7.2 次/秒。对照：若没有「活跃封禁占一半」这条预留，
    // 灌满 1001 个一次性键（≈1001 次失败、≈11 个 token）就能挤掉最老的封禁，现在成本约是它的
    // 6.5 倍——不是数量级差，真正的门槛是必须有 ~66 个真实存在、设了访问码的分享被逐个打到锁定。
    // 伪造 XFF 只让来源维度变便宜，token 数才是瓶颈。属可接受的残留。
    if (bucket.size <= limit * 2) return;
    const inWindow: string[] = [];
    const activeBlocks: string[] = [];
    for (const [key, state] of bucket) {
        if (key === keepKey) continue;
        if (!state.blockedUntil) {
            if (now - state.firstFailedAt <= ACCESS_FAILURE_WINDOW_MS) inWindow.push(key);
        } else if (state.blockedUntil > now) {
            activeBlocks.push(key);
        }
    }
    const activeQuota = Math.floor(limit / 2);
    const keepActive = activeBlocks.slice(Math.max(0, activeBlocks.length - activeQuota));
    const slotsLeft = Math.max(0, limit - keepActive.length);
    const keepInWindow = inWindow.slice(Math.max(0, inWindow.length - slotsLeft));
    const kept = new Set([keepKey, ...keepActive, ...keepInWindow]);
    for (const key of bucket.keys()) {
        if (!kept.has(key)) bucket.delete(key);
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
    trimIfOverCap?: () => void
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
    trimIfOverCap?.();
}

export function recordAccessFailure(failureKey: string, token: string, now: number) {
    pruneExpiredAccessFailures(now);
    bumpFailureBucket(accessFailures, failureKey, now, MAX_ACCESS_FAILURES, () =>
        trimBucket(accessFailures, MAX_TRACKED_ACCESS_FAILURE_KEYS, now, failureKey)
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

/** 测试用：桶里是否还留着某个 key（不看封禁状态）。 */
export function accessFailureHasKeyForTests(key: string): boolean {
    return accessFailures.has(key);
}

/** 测试用：预置一个桶，模拟「已经攒了很多不同来源」的压力。 */
export function primeAccessFailureForTests(key: string, state: AccessFailureState): void {
    accessFailures.set(key, state);
}

/** 测试用：来源桶的裁剪目标（触发线是它的两倍），免得测试里硬编码数字跟着常量漂移。 */
export const MAX_TRACKED_ACCESS_FAILURE_KEYS_FOR_TESTS = MAX_TRACKED_ACCESS_FAILURE_KEYS;

/** 测试用：当前来源桶数量。 */
export function accessFailureBucketCountForTests(): number {
    return accessFailures.size;
}
