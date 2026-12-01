/**
 * 跨站写入拦截。
 *
 * 本机部署常见「没设访问码、只绑 127.0.0.1」。这种配置下，任何网页都能
 * 对 localhost 发一个 multipart 简单请求，不触发预检就把额度花掉。
 * 浏览器发出的跨站请求一定带 Origin，因此只要来源与 Host 不一致就拒绝；
 * 没有 Origin 的请求（curl、服务端互调）照常放行，不改变脚本用法。
 */

function readHostname(value: string): string | undefined {
    try {
        return new URL(value).hostname.toLowerCase();
    } catch {
        return undefined;
    }
}

/** 返回 true 表示这次请求来自其它站点，应当拒绝。 */
export function isCrossSiteRequest(request: Request): boolean {
    const origin = request.headers.get('origin');
    if (!origin) return false;
    if (origin === 'null') return true;
    const originHostname = readHostname(origin);
    if (!originHostname) return true;

    const hostHeader = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '')
        .split(',')[0]
        .trim();
    if (!hostHeader) return false;
    const requestHostname = readHostname(`http://${hostHeader}`);
    if (!requestHostname) return false;

    return originHostname !== requestHostname;
}
