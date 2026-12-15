/**
 * 有界读取请求 JSON。
 *
 * 之前几个状态变更接口只看 Content-Length 头就放行：chunked 传输或谎报长度的
 * 请求可以绕过上限，把任意大的 body 读进内存（实测 2MB chunked 直接进了解析）。
 * 这里先看头做廉价拒绝，再在流上计数，超限即取消读取，最后才 JSON.parse。
 */
export const MAX_MUTATION_JSON_BODY_BYTES = 1024 * 1024;

export type BoundedJsonBodyResult = { ok: true; value: unknown } | { ok: false; reason: 'too_large' | 'invalid_json' };

export async function readBoundedJsonBody(
    request: Request,
    limitBytes: number = MAX_MUTATION_JSON_BODY_BYTES
): Promise<BoundedJsonBodyResult> {
    const rawLength = request.headers.get('content-length');
    if (rawLength) {
        const declared = Number(rawLength);
        if (Number.isFinite(declared) && declared > limitBytes) {
            // 头部快拒也要排空/取消请求体，否则 keep-alive 连接会残留未读数据。
            await request.body?.cancel().catch(() => undefined);
            return { ok: false, reason: 'too_large' };
        }
    }
    if (!request.body) {
        return { ok: false, reason: 'invalid_json' };
    }

    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
        reader = request.body.getReader();
    } catch {
        return { ok: false, reason: 'invalid_json' };
    }
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let totalBytes = 0;
    try {
        for (;;) {
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
                chunk = await reader.read();
            } catch {
                // 客户端中途断开等传输错误：调用方按「无效请求体」处理（400），不该冒泡成 500。
                await reader.cancel().catch(() => undefined);
                return { ok: false, reason: 'invalid_json' };
            }
            if (chunk.done) break;
            const value = chunk.value;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > limitBytes) {
                await reader.cancel().catch(() => undefined);
                return { ok: false, reason: 'too_large' };
            }
            chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
    } finally {
        reader.releaseLock();
    }

    try {
        return { ok: true, value: JSON.parse(chunks.join('')) };
    } catch {
        return { ok: false, reason: 'invalid_json' };
    }
}
