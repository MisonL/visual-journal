import { readBoundedFormData } from './bounded-form-data';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function multipartBody(fields: Record<string, string>, boundary = 'test-boundary'): string {
    return (
        Object.entries(fields)
            .map(
                ([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
            )
            .join('') + `--${boundary}--\r\n`
    );
}

function streamingRequest(chunks: string[], boundary = 'test-boundary'): Request {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        }
    });
    return new Request('http://localhost/api/test', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: stream,
        duplex: 'half'
    } as RequestInit);
}

describe('readBoundedFormData', () => {
    it('parses a multipart body within the limit', async () => {
        const body = multipartBody({ prompt: 'hello', mode: 'generate' });
        const result = await readBoundedFormData(streamingRequest([body]), 4096);
        assert.equal(result.ok, true);
        if (!result.ok) return;
        assert.equal(result.value.get('prompt'), 'hello');
        assert.equal(result.value.get('mode'), 'generate');
    });

    it('rejects a chunked body with no content-length once it exceeds the limit', async () => {
        const chunks = ['x'.repeat(2048), 'y'.repeat(2048)];
        // 不能直接拼成合法 multipart：超限必须先于解析失败返回 too_large。
        const result = await readBoundedFormData(streamingRequest(chunks), 1024);
        assert.equal(result.ok, false);
        if (result.ok) return;
        assert.equal(result.reason, 'too_large');
    });

    it('rejects a declared content-length above the limit without reading', async () => {
        const body = multipartBody({ prompt: 'hello' });
        const request = new Request('http://localhost/api/test', {
            method: 'POST',
            headers: {
                'content-type': 'multipart/form-data; boundary=test-boundary',
                'content-length': String(10 * 1024 * 1024)
            },
            body
        });
        const result = await readBoundedFormData(request, 4096);
        assert.equal(result.ok, false);
        if (result.ok) return;
        assert.equal(result.reason, 'too_large');
    });

    it('reports invalid_form for malformed multipart within the limit', async () => {
        const result = await readBoundedFormData(streamingRequest(['not a multipart body']), 4096);
        assert.equal(result.ok, false);
        if (result.ok) return;
        assert.equal(result.reason, 'invalid_form');
    });
});
