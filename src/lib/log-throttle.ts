/**
 * 同类日志降噪。
 *
 * 未鉴权路径上「一请求一条日志」会让攻击者用几百个请求把 300 条的日志环
 * 整个冲掉，运维现场就没了。这里按 key + 时间窗口限流，默认每分钟一条。
 */
export type LogThrottle = {
    shouldLog(key?: string): boolean;
};

export function createLogThrottle(intervalMs = 60_000): LogThrottle {
    const lastLoggedAt = new Map<string, number>();
    return {
        shouldLog(key = 'default'): boolean {
            const now = Date.now();
            const last = lastLoggedAt.get(key) ?? 0;
            if (now - last < intervalMs) return false;
            lastLoggedAt.set(key, now);
            return true;
        }
    };
}
