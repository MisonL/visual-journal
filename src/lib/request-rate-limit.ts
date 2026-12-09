// 生成类接口的按客户端限流。
//
// 之前只有渠道并发队列（capacityPerCredential / maxSize），它限制的是“同时跑几个”，
// 不限制“单位时间内能提交多少”。访问码是共享的，码一旦扩散，任何人都能无限刷生成请求。
// 这里补一层滑动窗口限流：按来源 IP 计数，可配置额度，超限返回 429 并给出 Retry-After。

const DEFAULT_MAX_REQUESTS = 60;
const DEFAULT_WINDOW_MS = 60_000;
const MAX_TRACKED_CLIENTS = 5_000;

export type RequestRateLimitConfig = {
    max: number;
    windowMs: number;
};

export type RequestRateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

function readPositiveInt(raw: string | undefined): number | undefined {
    const value = raw?.trim();
    if (!value) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.floor(parsed);
}

export function readRequestRateLimitConfig(
    env: Record<string, string | undefined> = process.env
): RequestRateLimitConfig | null {
    if (env.VJ_RATE_LIMIT_DISABLED?.trim() === '1') return null;
    return {
        max: readPositiveInt(env.VJ_RATE_LIMIT_MAX) ?? DEFAULT_MAX_REQUESTS,
        windowMs: readPositiveInt(env.VJ_RATE_LIMIT_WINDOW_MS) ?? DEFAULT_WINDOW_MS
    };
}

/** 滑动窗口计数器。同一个 key 在 windowMs 内超过 max 次即拒绝。 */
export class RequestRateWindow {
    private readonly hits = new Map<string, number[]>();

    constructor(
        private readonly config: RequestRateLimitConfig,
        private readonly now: () => number = () => Date.now()
    ) {}

    consume(key: string): RequestRateLimitDecision {
        const now = this.now();
        const cutoff = now - this.config.windowMs;
        const recent = (this.hits.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
        if (recent.length >= this.config.max) {
            this.hits.set(key, recent);
            const earliest = recent[0] ?? now;
            const retryAfterMs = Math.max(0, earliest + this.config.windowMs - now);
            return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
        }
        recent.push(now);
        this.hits.delete(key);
        this.hits.set(key, recent);
        this.pruneTrackedClients(cutoff);
        return { allowed: true };
    }

    /** 清空计数，测试和配置热更新时使用。 */
    reset(): void {
        this.hits.clear();
    }

    trackedClients(): number {
        return this.hits.size;
    }

    private pruneTrackedClients(cutoff: number): void {
        if (this.hits.size <= MAX_TRACKED_CLIENTS) return;
        for (const [key, timestamps] of this.hits) {
            if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) this.hits.delete(key);
            if (this.hits.size <= MAX_TRACKED_CLIENTS) return;
        }
        // 仍然超量时按插入顺序淘汰最旧的 key（Map 保序）。
        while (this.hits.size > MAX_TRACKED_CLIENTS) {
            const oldest = this.hits.keys().next().value;
            if (oldest === undefined) return;
            this.hits.delete(oldest);
        }
    }
}

/** 从请求头解析客户端标识：优先反代写入的真实来源，取不到就归到同一个桶。 */
export function resolveClientKey(headers: Headers): string {
    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
        const first = forwarded.split(',')[0]?.trim();
        if (first) return first;
    }
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
    const forwardedHeader = headers.get('forwarded');
    if (forwardedHeader) {
        const match = forwardedHeader.match(/for="?([^;,"]+)"?/i);
        const candidate = match?.[1]?.trim();
        if (candidate) return candidate;
    }
    return 'unknown';
}

let cachedWindow: { signature: string; window: RequestRateWindow } | null = null;

/**
 * 取得当前配置下的限流窗口。配置变化时重建，避免测试或热更新读到旧额度。
 * 返回 null 表示限流被显式关闭。
 */
export function getRequestRateWindow(env: Record<string, string | undefined> = process.env): RequestRateWindow | null {
    const config = readRequestRateLimitConfig(env);
    if (!config) {
        cachedWindow = null;
        return null;
    }
    const signature = `${config.max}:${config.windowMs}`;
    if (cachedWindow?.signature !== signature) {
        cachedWindow = { signature, window: new RequestRateWindow(config) };
    }
    return cachedWindow.window;
}
