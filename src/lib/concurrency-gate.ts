/**
 * 进程内有界并发闸。
 *
 * 用途：同一进程里不该同时跑太多的 CPU 密集型操作（缩略图 sharp 编码等），
 * 超出并发上限的调用排队等待，跑完一个唤醒一个。
 *
 * 放在独立模块里而不是路由文件内：状态必须跨请求共享，写在请求处理函数
 * 内部会退化成每请求一份计数器（闸等于不存在）；同时这个纯逻辑可以单测
 * 直接观测并发峰值。
 */
export type ConcurrencyGate = {
    run<T>(operation: () => Promise<T>): Promise<T>;
    /** 当前正在执行的操作数，只用于诊断/测试。 */
    activeCount(): number;
};

export function createConcurrencyGate(limit: number): ConcurrencyGate {
    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error('并发上限必须是正整数。');
    }
    let active = 0;
    const waiters: Array<() => void> = [];

    return {
        async run<T>(operation: () => Promise<T>): Promise<T> {
            if (active >= limit) {
                await new Promise<void>((resolve) => waiters.push(resolve));
            }
            active += 1;
            try {
                return await operation();
            } finally {
                active -= 1;
                // 唤醒一个排队者；它醒来后自己把 active 加回去。
                waiters.shift()?.();
            }
        },
        activeCount: () => active
    };
}
