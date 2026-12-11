/**
 * 跨站写入拦截。
 *
 * 本机部署常见「没设访问码、只绑 127.0.0.1」。这种配置下，任何网页都能
 * 对 localhost 发一个 multipart 简单请求，不触发预检就把额度花掉。
 * 浏览器发出的跨站请求一定带 Origin，因此只要来源与 Host 不一致就拒绝；
 * 没有 Origin 的请求（curl、服务端互调）照常放行，不改变脚本用法。
 */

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

    const hostHeader = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '')
        .split(',')[0]
        .trim();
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

/**
 * 不带请求体的状态变更接口（删除、保留标记）只要一个 JSON 对象，
 * 因此按 Content-Length 先行拒绝明显超限的请求，避免把整段 body 读进内存。
 */
export const MAX_MUTATION_JSON_BODY_BYTES = 1024 * 1024;

export function isOversizedJsonRequest(request: Request, limitBytes = MAX_MUTATION_JSON_BODY_BYTES): boolean {
    const raw = request.headers.get('content-length');
    if (!raw) return false;
    const declared = Number(raw);
    return Number.isFinite(declared) && declared > limitBytes;
}
