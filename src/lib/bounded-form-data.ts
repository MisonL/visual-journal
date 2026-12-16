/**
 * 有界读取 multipart/form-data。
 *
 * Content-Length 预检只能挡住「诚实声明长度」的请求：chunked 传输没有长度头，
 * 光看头等于没限。这里在流上计数，超限即让解析器报错并取消读取，避免整份
 * 正文进入内存。与 readBoundedJsonBody 同一思路，只是解析器换成了 formData。
 */
export type BoundedFormDataResult =
    | { ok: true; value: FormData }
    | { ok: false; reason: 'too_large' | 'invalid_form' };

export async function readBoundedFormData(
    request: Request,
    limitBytes: number
): Promise<BoundedFormDataResult> {
    const rawLength = request.headers.get('content-length');
    if (rawLength) {
        const declared = Number(rawLength);
        if (Number.isFinite(declared) && declared > limitBytes) {
            await request.body?.cancel().catch(() => undefined);
            return { ok: false, reason: 'too_large' };
        }
    }
    if (!request.body) return { ok: false, reason: 'invalid_form' };

    let totalBytes = 0;
    let oversized = false;
    const limited = request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                totalBytes += chunk.byteLength;
                if (totalBytes > limitBytes) {
                    oversized = true;
                    // 让下游 formData 立即失败，并停止继续读取。
                    controller.error(new Error('multipart_too_large'));
                    return;
                }
                controller.enqueue(chunk);
            }
        })
    );

    let boundedRequest: Request;
    try {
        boundedRequest = new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: limited,
            // Node/undici 对流式请求体要求 half duplex。
            duplex: 'half'
        } as RequestInit);
    } catch {
        return { ok: false, reason: 'invalid_form' };
    }

    try {
        return { ok: true, value: await boundedRequest.formData() };
    } catch {
        return { ok: false, reason: oversized ? 'too_large' : 'invalid_form' };
    }
}
