/**
 * 跨站写入拦截。
 *
 * 本机部署常见「没设访问码、只绑 127.0.0.1」。这种配置下，任何网页都能
 * 对 localhost 发一个 multipart 简单请求，不触发预检就把额度花掉。
 * 浏览器发出的跨站请求一定带 Origin，因此只要来源与 Host 不一致就拒绝；
 * 没有 Origin 的请求（curl、服务端互调）照常放行，不改变脚本用法。
 */

/** 服务端构造的 Request 不一定带 Host 头，退回到请求 URL 里的 host。 */
function hostFromRequestUrl(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return '';
    }
}

/**
 * 返回 true 表示这次请求来自其它站点，应当拒绝。
 *
 * 判定按「协议 + 主机 + 端口」整体比较：只比主机名会让同主机其它端口的页面
 * 通过（浏览器同源策略也把端口算在内），而 SameSite=Lax 的 cookie 又按 site
 * 判定、忽略端口，两者叠加就是一个真实的绕过面。
 */
export function isCrossSiteRequest(request: Request): boolean {
    const origin = request.headers.get('origin');
    if (!origin) return false;
    if (origin === 'null') return true;

    let originUrl: URL;
    try {
        originUrl = new URL(origin);
    } catch {
        return true;
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return true;

    // 优先 Host：反代若原样透传客户端的 X-Forwarded-Host，优先读它会让
    // 「Origin: evil.com + X-Forwarded-Host: evil.com」直接通过。只有 Host 缺失
    // （部分平台的内部请求）才退回 X-Forwarded-Host。反代应保留原始 Host。
    const hostHeader =
        (request.headers.get('host') || request.headers.get('x-forwarded-host') || '').split(',')[0].trim() ||
        hostFromRequestUrl(request.url);
    if (!hostHeader) return false;

    let requestHost: string;
    try {
        requestHost = new URL(`http://${hostHeader}`).host.toLowerCase();
    } catch {
        return false;
    }
    if (originUrl.host.toLowerCase() !== requestHost) return true;

    // 反代会声明原始协议；声明了就按它校验，没声明（本地直连、curl）只看主机端口。
    const forwardedProto = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
    if (forwardedProto && originUrl.protocol !== `${forwardedProto}:`) return true;

    return false;
}
