/**
 * 在解析 multipart / 大正文之前用 Content-Length 做快速拒绝。
 *
 * 未鉴权的写接口如果直接 `await request.formData()`，攻击者可以用单个超大
 * 正文把整份内容读进内存再被拒；JSON 路径已有 bounded-json-body 的流式上限，
 * 这条补 multipart 的入口。chunked 请求没有长度头，交给解析后的字段级校验。
 */
import { NextResponse } from 'next/server';

export const REQUEST_TOO_LARGE_CODE = 'request_too_large';

/** 只判断声明的 Content-Length 是否超限，不生成响应；供抛错型调用方复用。 */
export function exceedsDeclaredBodyLimit(request: Request, limitBytes: number): boolean {
    const raw = request.headers.get('content-length');
    if (!raw) return false;
    const declared = Number(raw);
    return Number.isFinite(declared) && declared > limitBytes;
}

export function rejectOversizedRequestBody(request: Request, limitBytes: number): NextResponse | null {
    if (!exceedsDeclaredBodyLimit(request, limitBytes)) return null;
    // 拒绝时主动取消 inbound body，连接层不再继续把数据读进来。
    request.body?.cancel().catch(() => undefined);
    return NextResponse.json({ error: '请求正文过大。', code: REQUEST_TOO_LARGE_CODE }, { status: 413 });
}
