/**
 * 判断 Agent 请求是不是被调用方取消的。
 *
 * 取消和失败必须分开：取消意味着上游还没给出结果，不能把它写进请求记录，
 * 否则同一个 idempotency key 的重试只会拿回那个「失败」。
 */
export function isAgentRequestAborted(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    if (typeof error !== 'object' || error === null) return false;
    const name = 'name' in error ? error.name : undefined;
    if (name === 'AbortError' || name === 'APIUserAbortError' || name === 'CanceledError') return true;
    const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
    return /\brequest was aborted\b/i.test(message);
}
