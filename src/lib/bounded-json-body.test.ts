import { readBoundedJsonBody } from './bounded-json-body';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function streamRequestBody(chunks: Uint8Array[], headers: Record<string, string> = {}): Request {
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
        }
    });
    return new Request('http://localhost/api/test', {
        method: 'POST',
        headers,
        body: stream,
        duplex: 'half'
    } as RequestInit);
}

describe('readBoundedJsonBody', () => {
    it('returns the parsed body within the limit', async () => {
        const result = await readBoundedJsonBody(
            new Request('http://localhost/api/test', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ filenames: ['a.webp'] })
            }),
            4096
        );
        assert.deepEqual(result, { ok: true, value: { filenames: ['a.webp'] } });
    });

    it('rejects an honest oversized Content-Length without reading the body', async () => {
        const result = await readBoundedJsonBody(
            new Request('http://localhost/api/test', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': '10485760' },
                body: '{}'
            }),
            4096
        );
        assert.deepEqual(result, { ok: false, reason: 'too_large' });
    });

    it('rejects a chunked body that exceeds the limit at the stream layer', async () => {
        // P3-1 回归：chunked（没有 Content-Length）或谎报小长度时，旧的头检查放行；
        // 有界读取必须在就读到超限字节时中止并返回 too_large。
        const chunk = new Uint8Array(64 * 1024).fill(97);
        const result = await readBoundedJsonBody(streamRequestBody([chunk, chunk, chunk, chunk]), 4096);
        assert.deepEqual(result, { ok: false, reason: 'too_large' });
    });

    it('rejects a lying Content-Length when the stream is actually oversized', async () => {
        const chunk = new Uint8Array(64 * 1024).fill(97);
        const result = await readBoundedJsonBody(
            streamRequestBody([chunk, chunk, chunk, chunk], { 'content-length': '10' }),
            4096
        );
        assert.deepEqual(result, { ok: false, reason: 'too_large' });
    });

    it('reports invalid JSON and empty bodies distinctly from oversized ones', async () => {
        const invalid = await readBoundedJsonBody(
            new Request('http://localhost/api/test', { method: 'POST', body: '{not json' }),
            4096
        );
        assert.deepEqual(invalid, { ok: false, reason: 'invalid_json' });

        const empty = await readBoundedJsonBody(new Request('http://localhost/api/test', { method: 'POST' }), 4096);
        assert.deepEqual(empty, { ok: false, reason: 'invalid_json' });
    });
});
