import {
    createImagesApiGenerateStream,
    ImagesApiStreamTimeoutError,
    MAX_UPSTREAM_ERROR_BODY_BYTES
} from './images-api-stream';
import { readDefaultUpstreamUserAgent } from '@/lib/upstream-request-headers';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const DEFAULT_USER_AGENT_FIXTURE = readDefaultUpstreamUserAgent({});

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
});
describe('createImagesApiGenerateStream', () => {
    it('keeps fixed protocol and authorization headers ahead of upstream extras', async () => {
        let observedAuthorization: string | null = null;
        let observedAccept: string | null = null;
        let observedContentType: string | null = null;
        let observedUserAgent: string | null = null;
        let observedAppId: string | null = null;
        let observedIdempotencyKey: string | null = null;
        globalThis.fetch = async (_url, init) => {
            const headers = new Headers(init?.headers);
            observedAuthorization = headers.get('authorization');
            observedAccept = headers.get('accept');
            observedContentType = headers.get('content-type');
            observedUserAgent = headers.get('user-agent');
            observedAppId = headers.get('x-app-id');
            observedIdempotencyKey = headers.get('idempotency-key');
            return new Response(JSON.stringify({ data: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
        };

        await createImagesApiGenerateStream({
            apiBaseUrl: 'https://api.example.test/v1',
            apiKey: 'test-key',
            params: {
                model: 'gpt-image-1',
                prompt: 'prompt',
                stream: true,
                partial_images: 2
            },
            idempotencyKey: 'stream-idempotency-key',
            upstreamHeaders: {
                Authorization: 'Bearer wrong-key',
                Accept: 'application/json',
                'Content-Type': 'text/plain',
                'Idempotency-Key': 'wrong-key',
                'X-App-ID': 'app-id'
            }
        });

        assert.equal(observedAuthorization, 'Bearer test-key');
        assert.equal(observedAccept, 'text/event-stream, application/json');
        assert.equal(observedContentType, 'application/json');
        assert.equal(observedUserAgent, DEFAULT_USER_AGENT_FIXTURE);
        assert.equal(observedAppId, 'app-id');
        assert.equal(observedIdempotencyKey, 'stream-idempotency-key');
    });

    it('caps the upstream error body instead of reading it whole', async () => {
        // 上游错误体由用户配置的渠道决定：不设上限时一个恶意的错误响应
        // 就能把整段响应读进内存并写进日志。
        const huge = 'sk-leak-' + 'A'.repeat(5 * 1024 * 1024);
        globalThis.fetch = async () =>
            new Response(JSON.stringify({ error: { message: huge } }), {
                status: 502,
                headers: { 'content-type': 'application/json' }
            });

        await assert.rejects(
            () =>
                createImagesApiGenerateStream({
                    apiBaseUrl: 'https://api.example.test/v1',
                    apiKey: 'test-key',
                    params: { model: 'gpt-image-1', prompt: 'p', stream: true },
                    idempotencyKey: 'stream-idempotency-key'
                }),
            (error: unknown) => {
                const message = String((error as Error).message);
                assert.ok(message.length <= MAX_UPSTREAM_ERROR_BODY_BYTES * 2, message.slice(0, 100));
                assert.ok(message.length < huge.length / 100, '错误消息应被截断');
                return true;
            }
        );
    });

    it('aborts hanging stream setup using the configured upstream timeout', async () => {
        globalThis.fetch = async (_url, init) => {
            await new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                    once: true
                });
            });
            throw new Error('unreachable');
        };

        await assert.rejects(
            () =>
                createImagesApiGenerateStream({
                    apiBaseUrl: 'https://api.example.test/v1',
                    apiKey: 'test-key',
                    timeoutMs: 1,
                    params: {
                        model: 'gpt-image-1',
                        prompt: 'prompt',
                        stream: true,
                        partial_images: 2
                    }
                }),
            (error: unknown) => {
                assert.ok(error instanceof ImagesApiStreamTimeoutError);
                return true;
            }
        );
    });

    it('reports a timeout while reading an error body as a timeout, not a user abort', async () => {
        // 非 2xx 响应体停滞时内部超时会中止 reader.read()；之前这个 AbortError
        // 直接冒上去被当成客户端取消（499），跳过了同步回退。
        globalThis.fetch = async (_url, init) => {
            const stream = new ReadableStream({
                start(controller) {
                    init?.signal?.addEventListener(
                        'abort',
                        () => controller.error(new DOMException('aborted', 'AbortError')),
                        { once: true }
                    );
                }
            });
            return new Response(stream, {
                status: 502,
                headers: { 'content-type': 'application/json' }
            });
        };

        await assert.rejects(
            () =>
                createImagesApiGenerateStream({
                    apiBaseUrl: 'https://api.example.test/v1',
                    apiKey: 'test-key',
                    timeoutMs: 1,
                    params: {
                        model: 'gpt-image-1',
                        prompt: 'prompt',
                        stream: true,
                        partial_images: 2
                    }
                }),
            (error: unknown) => {
                assert.ok(error instanceof ImagesApiStreamTimeoutError);
                return true;
            }
        );
    });

    it('keeps timeout active while consuming the stream body', async () => {
        globalThis.fetch = async (_url, init) => {
            const stream = new ReadableStream({
                start(controller) {
                    init?.signal?.addEventListener(
                        'abort',
                        () => controller.error(new DOMException('aborted', 'AbortError')),
                        { once: true }
                    );
                }
            });
            return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' }
            });
        };

        const stream = await createImagesApiGenerateStream({
            apiBaseUrl: 'https://api.example.test/v1',
            apiKey: 'test-key',
            timeoutMs: 1,
            params: {
                model: 'gpt-image-1',
                prompt: 'prompt',
                stream: true,
                partial_images: 2
            }
        });

        // 内部超时有自己的错误类型：上层要能把它和「用户取消」区分开，
        // 否则 SSE 会当成取消直接关流，不发 error 事件。
        await assert.rejects(
            async () => {
                for await (const event of stream) {
                    assert.fail(`unexpected stream event: ${JSON.stringify(event)}`);
                }
            },
            (error: unknown) => {
                assert.ok(error instanceof ImagesApiStreamTimeoutError);
                assert.equal((error as Error).name, 'ImagesApiStreamTimeoutError');
                return true;
            }
        );
    });
});
