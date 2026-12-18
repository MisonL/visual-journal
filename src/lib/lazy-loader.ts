/**
 * 只成功一次的懒加载：并发调用共用同一个 Promise。
 *
 * 关键点是失败不缓存：动态 import 的 chunk 可能因为发版后旧文件名失效、
 * 离线或临时网络错误而加载失败；如果把拒绝的 Promise 永久留着，之后每次
 * 读写本地库都会拿到同一个失败结果，直到整页刷新为止。
 */
export function createLazyLoader<T>(load: () => Promise<T>): () => Promise<T> {
    let cached: Promise<T> | null = null;
    return () => {
        if (!cached) {
            cached = load().catch((error: unknown) => {
                cached = null;
                throw error;
            });
        }
        return cached;
    };
}
