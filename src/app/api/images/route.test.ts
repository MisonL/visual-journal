import { readUploadAttemptMax, resetUploadAttemptLimitForTests, resolveUploadAttemptGlobalMax } from './route';
import {
    PNG_MATSCA_BASE64,
    PNG_BASE64,
    imageFormRequest,
    readSseEvents,
    startHangingImagesJsonUpstream,
    startHangingImagesStreamUpstream,
    startImagesAcceptedTaskStreamFallbackUpstream,
    startImagesJsonUpstream,
    startImagesStreamFallbackUpstream,
    startStalledImagesErrorUpstream,
    startStreamingImageUpstream
} from './route-test-helpers';
import { registerRouteTestLifecycle } from './route-test-setup';
import { resetConfigWarningsForTests } from '@/lib/config-warning';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

registerRouteTestLifecycle();

describe('VJ_UPLOAD_ATTEMPT_MAX 的读取', () => {
    const snapshot = process.env.VJ_UPLOAD_ATTEMPT_MAX;
    afterEach(() => {
        if (snapshot === undefined) delete process.env.VJ_UPLOAD_ATTEMPT_MAX;
        else process.env.VJ_UPLOAD_ATTEMPT_MAX = snapshot;
    });

    it('非法与越界都按有界处理并各打一条告警', () => {
        // `95f9c78` 登记：这个旋钮此前既不在「有界上界」清单里，也不在任何告警口径里，
        // 写 `1e9` 就等于「上传尝试次数不设上限」，而这条防线是防撞刷的唯一入口。
        // 去重集合是全部额度旋钮共用的模块级状态（写侧、防撞库、上传尝试都走同一份），所以先自己
        // 清一次再数次数。`e9007e7` 为了钉住重置钩子把这行入口清理删了，于是绿灯改成依赖「我是
        // 本文件第一条用例」，`55a2b12` 判为同类顺序耦合并把它加了回来。
        resetConfigWarningsForTests();
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
        try {
            process.env.VJ_UPLOAD_ATTEMPT_MAX = 'abc';
            assert.equal(readUploadAttemptMax(), 30);
            process.env.VJ_UPLOAD_ATTEMPT_MAX = '1000000000';
            assert.equal(readUploadAttemptMax(), 100_000);
            process.env.VJ_UPLOAD_ATTEMPT_MAX = '500';
            assert.equal(readUploadAttemptMax(), 500);
            process.env.VJ_UPLOAD_ATTEMPT_MAX = '';
            assert.equal(readUploadAttemptMax(), 30);
            // `0` 与小数过去会原样落到窗口容量：max=0 意味着每一发都超限，整个上传接口
            // 被一个手滑静默关死。现与另两个额度旋钮同档，按未配回落默认。
            process.env.VJ_UPLOAD_ATTEMPT_MAX = '0';
            assert.equal(readUploadAttemptMax(), 30);
            process.env.VJ_UPLOAD_ATTEMPT_MAX = '0.5';
            assert.equal(readUploadAttemptMax(), 30);
            // 到这里应该只有「非法」与「越界」各一行（`0`、`0.5` 与 `abc` 同键，被去重吃掉）。
            assert.equal(warnings.length, 2, `重置前应只有两行，实际 ${warnings.length} 行`);
            // 重置钩子必须是决定性的一环：清掉去重后再读同一个非法值，应当重新打一行。
            // `95f9c78` 把清理放进了 `resetUploadAttemptLimitForTests`，但那条断言是 `e9007e7` 才加的：
            // 在此之前这条只由入口清理撑着，删掉 route.ts 里的清理也照样绿。
            resetUploadAttemptLimitForTests();
            readUploadAttemptMax();
        } finally {
            console.warn = original;
        }
        // 键按「哪个旋钮 + 哪种处置」算：abc / 0 / 0.5 同属「非法」说一次，越界说一次，重置后一行。
        assert.equal(
            warnings.length,
            3,
            `非法与越界各应告警一次、重置后再打一行，实际 ${warnings.length} 行：${JSON.stringify(warnings)}`
        );
        assert.match(warnings.join('\n'), /VJ_UPLOAD_ATTEMPT_MAX=abc/);
        assert.match(warnings.join('\n'), /VJ_UPLOAD_ATTEMPT_MAX=1000000000 超出上界/);
        assert.match(warnings[2], /VJ_UPLOAD_ATTEMPT_MAX=0\.5/);
    });
});

describe('POST /api/images Images API streaming', { concurrency: false }, () => {
    beforeEach(async () => {
        const { resetUploadAttemptLimitForTests } = await import('./route');
        resetUploadAttemptLimitForTests();
    });

    it('rejects an oversized chunked multipart body without a content-length', async () => {
        const { POST } = await import('./route');
        // chunked：没有 Content-Length，头预检失效，只有流上计数能拦住。
        const encoder = new TextEncoder();
        const chunk = new Uint8Array(4 * 1024 * 1024).fill(0x61);
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let index = 0; index < 40; index += 1)
                    controller.enqueue(encoder.encode('x').length ? chunk : chunk);
                controller.close();
            }
        });
        const response = await POST(
            new NextRequest('http://localhost/api/images', {
                method: 'POST',
                headers: { 'content-type': 'multipart/form-data; boundary=x' },
                body,
                duplex: 'half'
            } as never)
        );
        assert.equal(response.status, 413);
        assert.equal((await response.json()).code, 'request_too_large');
    });

    it('rate-limits upload attempts before parsing the body', async () => {
        const { POST } = await import('./route');
        const attempt = () =>
            new NextRequest('http://localhost/api/images', {
                method: 'POST',
                headers: {
                    'x-forwarded-for': '198.51.100.77',
                    'content-type': 'multipart/form-data; boundary=x'
                },
                body: 'not-a-form'
            });
        for (let index = 1; index <= 30; index += 1) {
            assert.notEqual((await POST(attempt())).status, 429, `第 ${index} 次上传尝试应放行`);
        }
        const limited = await POST(attempt());
        assert.equal(limited.status, 429);
        assert.equal((await limited.json()).code, 'rate_limited');
    });

    it('rejects the 31st upload attempt without reading the body', async () => {
        process.env.APP_PASSWORD = 'page-access-code';
        const { POST } = await import('./route');
        let pulls = 0;
        const attempt = () => {
            pulls = 0;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    pulls += 1;
                    if (pulls > 200) {
                        controller.close();
                        return;
                    }
                    controller.enqueue(new Uint8Array(1024));
                }
            });
            return new NextRequest('http://localhost/api/images', {
                method: 'POST',
                headers: {
                    'x-forwarded-for': '198.51.100.88',
                    'content-type': 'multipart/form-data; boundary=x'
                },
                body,
                duplex: 'half'
            } as never);
        };

        for (let index = 1; index <= 30; index += 1) {
            assert.notEqual((await POST(attempt())).status, 429);
        }
        const limited = await POST(attempt());
        assert.equal(limited.status, 429);
        assert.equal((await limited.json()).retry_after_seconds >= 1, true);
        // 关键：超限请求在解析之前就被拒；ReadableStream 会预填一个 chunk，所以最多 1 次。
        assert.ok(pulls <= 1, `超限请求不应读取正文，实际 pull 了 ${pulls} 次`);
        delete process.env.APP_PASSWORD;
    });

    it('treats an empty VJ_UPLOAD_ATTEMPT_MAX as the default instead of disabling it', async () => {
        process.env.VJ_UPLOAD_ATTEMPT_MAX = '';
        const { POST, resetUploadAttemptLimitForTests } = await import('./route');
        resetUploadAttemptLimitForTests();
        const attempt = () =>
            new NextRequest('http://localhost/api/images', {
                method: 'POST',
                headers: {
                    'x-forwarded-for': '198.51.100.99',
                    'content-type': 'multipart/form-data; boundary=x'
                },
                body: 'not-a-form'
            });
        let limited = false;
        for (let index = 1; index <= 40; index += 1) {
            if ((await POST(attempt())).status === 429) {
                limited = true;
                break;
            }
        }
        // 空值若被当成 0，就等于静默关掉解析前防线。
        assert.equal(limited, true);
        delete process.env.VJ_UPLOAD_ATTEMPT_MAX;
    });

    it('rejects an oversized multipart body before parsing it', async () => {
        const { POST } = await import('./route');
        const response = await POST(
            new NextRequest('http://localhost/api/images', {
                method: 'POST',
                headers: {
                    'content-type': 'multipart/form-data; boundary=x',
                    'content-length': String(200 * 1024 * 1024)
                }
            })
        );
        assert.equal(response.status, 413);
        assert.equal((await response.json()).code, 'request_too_large');
    });

    it('normalizes OtokAPI image stream events into the stable client SSE contract', async () => {
        const { POST } = await import('./route');
        let upstreamBody = '';
        const upstream = await startStreamingImageUpstream(async (body) => {
            upstreamBody = body;
            return [
                {
                    event: 'image.generation.chunk',
                    data: { b64_json: 'partial-base64' }
                },
                {
                    event: 'image.generation.result',
                    data: {
                        data: [{ b64_json: PNG_BASE64 }],
                        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
                    }
                }
            ];
        });

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: true
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(response);
            assert.equal(events.length, 3);
            assert.equal(events[0].type, 'partial_image');
            assert.equal(events[0].b64_json, 'partial-base64');
            assert.equal(events[1].type, 'completed');
            assert.equal(events[1].b64_json, PNG_BASE64);
            assert.equal(events[1].output_format, 'png');
            assert.equal(events[2].type, 'done');
            assert.equal((events[2].images as Array<Record<string, unknown>>)[0].b64_json, undefined);

            const upstreamJson = JSON.parse(upstreamBody) as Record<string, unknown>;
            assert.equal(upstreamJson.stream, true);
            assert.equal(upstreamJson.partial_images, 2);
        } finally {
            await upstream.close();
        }
    });

    it('uses a non-streaming channel request mode when page auto streaming has no SSE channel', async () => {
        const { POST } = await import('./route');
        const upstreamBodies: string[] = [];
        let observedIdempotencyKey: string | string[] | undefined;
        const upstream = await startImagesJsonUpstream(async (body, _url, request) => {
            if (request.method === 'POST') {
                upstreamBodies.push(body);
                observedIdempotencyKey = request.headers['idempotency-key'];
            }
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'json-only';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';

        try {
            const response = await POST(
                imageFormRequest({
                    streamMode: 'auto'
                })
            );

            assert.equal(response.status, 200);
            assert.notEqual(response.headers.get('content-type'), 'text/event-stream');
            assert.equal(upstreamBodies.length, 1);
            const upstreamJson = JSON.parse(upstreamBodies[0] || '{}') as Record<string, unknown>;
            assert.equal(upstreamJson.stream, false);
            assert.equal(Object.hasOwn(upstreamJson, 'partial_images'), false);
            assert.equal(observedIdempotencyKey, 'client-route-stream');
        } finally {
            await upstream.close();
        }
    });

    it('passes force_request through page generation and lets upstream decide small sizes', async () => {
        const { POST } = await import('./route');
        const upstreamBodies: string[] = [];
        const upstream = await startImagesJsonUpstream(async (body, _url, request) => {
            if (request.method === 'POST') {
                upstreamBodies.push(body);
            }
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'json-force';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';

        try {
            const response = await POST(
                imageFormRequest({
                    streamMode: 'auto',
                    size: '512x512',
                    forceRequest: 'true',
                    clientRequestId: 'force-small-size'
                })
            );

            assert.equal(response.status, 200);
            assert.equal(upstreamBodies.length, 1);
            const upstreamJson = JSON.parse(upstreamBodies[0] || '{}') as Record<string, unknown>;
            assert.equal(upstreamJson.size, '512x512');
        } finally {
            await upstream.close();
        }
    });

    it('uses the lower-cost non-streaming channel request mode for page auto streaming by default', async () => {
        const { POST } = await import('./route');
        const upstreamBodies: string[] = [];
        const upstream = await startImagesJsonUpstream(async (body, _url, request) => {
            if (request.method === 'POST') {
                upstreamBodies.push(body);
            }
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'mixed';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream,images-sse';

        try {
            const response = await POST(
                imageFormRequest({
                    streamMode: 'auto'
                })
            );

            assert.equal(response.status, 200);
            assert.notEqual(response.headers.get('content-type'), 'text/event-stream');
            assert.equal(upstreamBodies.length, 1);
            const upstreamJson = JSON.parse(upstreamBodies[0] || '{}') as Record<string, unknown>;
            assert.equal(upstreamJson.stream, false);
            assert.equal(Object.hasOwn(upstreamJson, 'partial_images'), false);
        } finally {
            await upstream.close();
        }
    });

    it('does not downgrade an unavailable page SSE channel to a non-streaming request', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        let upstreamCalls = 0;
        const upstream = await startStreamingImageUpstream(async () => {
            upstreamCalls += 1;
            return [{ data: { data: [{ b64_json: PNG_BASE64 }] } }];
        });
        process.env.OPENAI_CHANNEL_1_ID = 'sse-marked-unavailable';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-sse';

        try {
            const state = getServerChannelState();
            state.streamingAvailability.markUnavailable({
                channelId: 'sse-marked-unavailable',
                imageBackend: 'images-api',
                streamingStrategy: 'force-sse',
                operation: 'generate',
                reason: 'test_mark'
            });

            const response = await POST(
                imageFormRequest({
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse'
                })
            );

            assert.equal(response.status, 503);
            assert.equal(upstreamCalls, 0);
        } finally {
            await upstream.close();
        }
    });

    it('tells the page that a cooling channel is worth retrying, with the wait window', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        process.env.OPENAI_CHANNEL_1_ID = 'cooling-channel';
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED = 'true';
        process.env.OPENAI_CHANNEL_FAILURE_COOLDOWN_MS = '60000';

        try {
            const state = getServerChannelState();
            const credential = state.config.credentials[0];
            assert.ok(credential);
            state.router?.reportFailure(credential, { scope: 'channel' });

            const response = await POST(imageFormRequest({ streamMode: 'non_stream', stream: false }));

            assert.equal(response.status, 503);
            const body = (await response.json()) as Record<string, unknown>;
            assert.equal(body.code, 'channel_unavailable');
            // 冷却会自己恢复：是可重试的，而且告诉客户端等多久。
            assert.equal(body.retryable, true);
            assert.ok(typeof body.retry_after_seconds === 'number' && (body.retry_after_seconds as number) > 0);
        } finally {
            delete process.env.OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED;
            delete process.env.OPENAI_CHANNEL_FAILURE_COOLDOWN_MS;
        }
    });

    it('routes automatic page SSE to a healthy channel when another SSE channel is marked unavailable', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        let markedChannelCalls = 0;
        let healthyChannelCalls = 0;
        const markedChannel = await startStreamingImageUpstream(async () => {
            markedChannelCalls += 1;
            return [{ data: { data: [{ b64_json: PNG_BASE64 }] } }];
        });
        const healthyChannel = await startStreamingImageUpstream(async () => {
            healthyChannelCalls += 1;
            return [{ data: { data: [{ b64_json: PNG_BASE64 }] } }];
        });
        process.env.OPENAI_ROUTING_STRATEGY = 'round_robin';
        process.env.OPENAI_CHANNEL_1_ID = 'marked-sse';
        process.env.OPENAI_CHANNEL_1_BASE_URL = markedChannel.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'marked-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-sse';
        process.env.OPENAI_CHANNEL_2_ID = 'healthy-sse';
        process.env.OPENAI_CHANNEL_2_BASE_URL = healthyChannel.baseUrl;
        process.env.OPENAI_CHANNEL_2_API_KEYS = 'healthy-key';
        process.env.OPENAI_CHANNEL_2_REQUEST_MODES = 'images-sse';
        const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
        resetServerChannelStateForTests();

        try {
            const state = getServerChannelState();
            state.streamingAvailability.markUnavailable({
                channelId: 'marked-sse',
                imageBackend: 'images-api',
                streamingStrategy: 'force-sse',
                operation: 'generate',
                reason: 'test_mark'
            });

            const response = await POST(
                imageFormRequest({
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse'
                })
            );

            assert.equal(response.status, 200);
            assert.equal(markedChannelCalls, 0);
            assert.equal(healthyChannelCalls, 1);
            await response.arrayBuffer();
        } finally {
            await Promise.all([markedChannel.close(), healthyChannel.close()]);
        }
    });

    it('routes mixed provider generate and edit counts to the eligible server channel', async () => {
        const { POST } = await import('./route');
        let firstCalls = 0;
        let secondCalls = 0;
        const first = await startImagesJsonUpstream(async (_body, _url, request) => {
            if (request.method === 'POST') firstCalls += 1;
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        const second = await startImagesJsonUpstream(async (_body, _url, request) => {
            if (request.method === 'POST') secondCalls += 1;
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'fixed-one';
        process.env.OPENAI_CHANNEL_1_BASE_URL = first.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'first-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';
        process.env.OPENAI_CHANNEL_1_PROVIDER_MANIFEST = JSON.stringify({
            id: 'fixed-one-provider',
            base_profile: 'openai-compatible',
            modes: { generate: { submit: { path: '/images/generations' } } },
            constraints: {
                generate_count: { min: 1, max: 1 },
                edit_count: { min: 1, max: 1 }
            }
        });
        process.env.OPENAI_CHANNEL_2_ID = 'fixed-two';
        process.env.OPENAI_CHANNEL_2_BASE_URL = second.baseUrl;
        process.env.OPENAI_CHANNEL_2_API_KEYS = 'second-key';
        process.env.OPENAI_CHANNEL_2_REQUEST_MODES = 'images-non-stream';
        process.env.OPENAI_CHANNEL_2_PROVIDER_MANIFEST = JSON.stringify({
            id: 'fixed-two-provider',
            base_profile: 'openai-compatible',
            modes: { generate: { submit: { path: '/images/generations' } } },
            constraints: {
                generate_count: { min: 2, max: 2 },
                edit_count: { min: 2, max: 2 }
            }
        });
        const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
        resetServerChannelStateForTests();

        try {
            const generate = await POST(
                imageFormRequest({
                    streamMode: 'non_stream',
                    n: '2',
                    clientRequestId: 'mixed-page-generate-two'
                })
            );
            assert.equal(generate.status, 200);

            const edit = await POST(
                imageFormRequest({
                    mode: 'edit',
                    streamMode: 'non_stream',
                    n: '2',
                    clientRequestId: 'mixed-page-edit-two'
                })
            );
            assert.equal(edit.status, 200);
            assert.equal(firstCalls, 0);
            assert.equal(secondCalls, 2);
        } finally {
            await Promise.all([first.close(), second.close()]);
        }
    });

    it('routes page requests to the channel that allows the requested model', async () => {
        const { POST } = await import('./route');
        let firstCalls = 0;
        let secondCalls = 0;
        const first = await startImagesJsonUpstream(async (_body, _url, request) => {
            if (request.method === 'POST') firstCalls += 1;
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        const second = await startImagesJsonUpstream(async (_body, _url, request) => {
            if (request.method === 'POST') secondCalls += 1;
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'model-one';
        process.env.OPENAI_CHANNEL_1_BASE_URL = first.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'first-key';
        process.env.OPENAI_CHANNEL_1_MODELS = 'gpt-image-1';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';
        process.env.OPENAI_CHANNEL_2_ID = 'model-two';
        process.env.OPENAI_CHANNEL_2_BASE_URL = second.baseUrl;
        process.env.OPENAI_CHANNEL_2_API_KEYS = 'second-key';
        process.env.OPENAI_CHANNEL_2_MODELS = 'custom-image-model';
        process.env.OPENAI_CHANNEL_2_REQUEST_MODES = 'images-non-stream';
        const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
        resetServerChannelStateForTests();

        try {
            const response = await POST(
                imageFormRequest({
                    model: 'custom-image-model',
                    streamMode: 'non_stream',
                    clientRequestId: 'model-routing-page'
                })
            );
            assert.equal(response.status, 200);
            assert.equal(firstCalls, 0);
            assert.equal(secondCalls, 1);
        } finally {
            await Promise.all([first.close(), second.close()]);
        }
    });

    it('routes automatic streaming to the mixed-channel credential that accepts partial_images', async () => {
        const { POST } = await import('./route');
        let firstCalls = 0;
        let secondCalls = 0;
        const first = await startStreamingImageUpstream(async () => {
            firstCalls += 1;
            return [
                {
                    event: 'image_generation.completed',
                    data: { type: 'image_generation.completed', b64_json: PNG_BASE64 }
                }
            ];
        });
        const second = await startStreamingImageUpstream(async () => {
            secondCalls += 1;
            return [
                {
                    event: 'image_generation.completed',
                    data: { type: 'image_generation.completed', b64_json: PNG_BASE64 }
                }
            ];
        });
        process.env.OPENAI_ROUTING_STRATEGY = 'round_robin';
        process.env.OPENAI_CHANNEL_1_ID = 'stream-one';
        process.env.OPENAI_CHANNEL_1_BASE_URL = first.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'first-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-sse';
        process.env.OPENAI_CHANNEL_1_PROVIDER_MANIFEST = JSON.stringify({
            id: 'stream-one-provider',
            base_profile: 'openai-compatible',
            modes: { generate: { submit: { path: '/images/generations' } } },
            constraints: { partial_images: { min: 1, max: 1 } }
        });
        process.env.OPENAI_CHANNEL_2_ID = 'stream-two';
        process.env.OPENAI_CHANNEL_2_BASE_URL = second.baseUrl;
        process.env.OPENAI_CHANNEL_2_API_KEYS = 'second-key';
        process.env.OPENAI_CHANNEL_2_REQUEST_MODES = 'images-sse';
        process.env.OPENAI_CHANNEL_2_PROVIDER_MANIFEST = JSON.stringify({
            id: 'stream-two-provider',
            base_profile: 'openai-compatible',
            modes: { generate: { submit: { path: '/images/generations' } } },
            constraints: { partial_images: { min: 2, max: 2 } }
        });
        const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
        resetServerChannelStateForTests();

        try {
            const response = await POST(
                imageFormRequest({
                    stream: true,
                    streamMode: 'auto',
                    imageStreamingStrategy: 'auto',
                    partialImages: '2',
                    clientRequestId: 'mixed-page-stream-partial-two'
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            await readSseEvents(response);
            assert.equal(firstCalls, 0);
            assert.equal(secondCalls, 1);
        } finally {
            await Promise.all([first.close(), second.close()]);
        }
    });

    it('retries accepted async image tasks with the same upstream idempotency key', async () => {
        const { POST } = await import('./route');
        const observedIdempotencyKeys: Array<string | string[] | undefined> = [];
        let upstreamCalls = 0;
        const upstream = await startImagesJsonUpstream(async (_body, _url, request) => {
            if (request.method !== 'POST') {
                return { data: [{ b64_json: PNG_BASE64 }] };
            }
            upstreamCalls += 1;
            observedIdempotencyKeys.push(request.headers['idempotency-key']);
            if (upstreamCalls === 1) {
                return {
                    object: 'image.task',
                    status: 'pending',
                    task_id: 'sync-gen-task',
                    poll_url: '/api/image-tasks?ids=sync-gen-task'
                };
            }
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'json-task';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';

        try {
            const response = await POST(
                imageFormRequest({
                    streamMode: 'auto',
                    clientRequestId: 'accepted-task-retry-key'
                })
            );

            assert.equal(response.status, 200);
            assert.notEqual(response.headers.get('content-type'), 'text/event-stream');
            assert.equal(upstreamCalls, 2);
            assert.deepEqual(observedIdempotencyKeys, ['accepted-task-retry-key', 'accepted-task-retry-key']);
        } finally {
            await upstream.close();
        }
    });

    it('retries accepted async edit tasks with the same upstream idempotency key', async () => {
        const { POST } = await import('./route');
        const observedIdempotencyKeys: Array<string | string[] | undefined> = [];
        let upstreamCalls = 0;
        const upstream = await startImagesJsonUpstream(async (_body, _url, request) => {
            if (request.method !== 'POST') {
                return { data: [{ b64_json: PNG_BASE64 }] };
            }
            upstreamCalls += 1;
            observedIdempotencyKeys.push(request.headers['idempotency-key']);
            if (upstreamCalls === 1) {
                return {
                    object: 'image.task',
                    status: 'pending',
                    task_id: 'sync-edit-task',
                    poll_url: '/api/image-tasks?ids=sync-edit-task'
                };
            }
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'json-edit-task';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';

        try {
            const response = await POST(
                imageFormRequest({
                    mode: 'edit',
                    streamMode: 'auto',
                    clientRequestId: 'accepted-edit-task-retry-key'
                })
            );

            assert.equal(response.status, 200);
            assert.notEqual(response.headers.get('content-type'), 'text/event-stream');
            assert.equal(upstreamCalls, 2);
            assert.deepEqual(observedIdempotencyKeys, ['accepted-edit-task-retry-key', 'accepted-edit-task-retry-key']);
        } finally {
            await upstream.close();
        }
    });

    it('fails explicit page stream requests instead of falling back to non-streaming request modes', async () => {
        const { POST } = await import('./route');
        const upstreamBodies: string[] = [];
        const upstream = await startImagesJsonUpstream(async (body, _url, request) => {
            if (request.method === 'POST') {
                upstreamBodies.push(body);
            }
            return { data: [{ b64_json: PNG_BASE64 }] };
        });
        process.env.OPENAI_CHANNEL_1_ID = 'json-only';
        process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
        process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
        process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';

        try {
            const response = await POST(
                imageFormRequest({
                    streamMode: 'stream',
                    imageStreamingStrategy: 'openai-sse'
                })
            );

            assert.equal(response.status, 503);
            const body = (await response.json()) as { error?: string };
            assert.match(body.error || '', /images-sse/);
            assert.equal(upstreamBodies.length, 0);
        } finally {
            await upstream.close();
        }
    });

    it('keeps the stable SSE contract for SDK-parsed multi-image results without partial events', async () => {
        const { POST } = await import('./route');
        const upstream = await startStreamingImageUpstream(async () => [
            {
                data: {
                    data: [{ b64_json: PNG_BASE64 }, { b64_json: PNG_BASE64 }]
                }
            }
        ]);

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: true
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(response);
            assert.deepEqual(
                events.map((event) => event.type),
                ['completed', 'completed', 'done']
            );
            assert.equal((events[2].images as Array<Record<string, unknown>>).length, 2);
        } finally {
            await upstream.close();
        }
    });

    it('normalizes JSON Images responses returned to stream requests into the stable SSE contract', async () => {
        const { POST } = await import('./route');
        let upstreamBody = '';
        const upstream = await startImagesJsonUpstream(async (body) => {
            if (!body) return { ok: true };
            upstreamBody = body;
            return { data: [{ b64_json: PNG_BASE64 }] };
        });

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: true,
                    imageStreamingStrategy: 'newapi-keepalive-sse'
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(response);
            assert.deepEqual(
                events.map((event) => event.type),
                ['completed', 'done']
            );
            assert.equal(events[0].b64_json, PNG_BASE64);
            assert.equal((events[1].images as Array<Record<string, unknown>>)[0].b64_json, undefined);

            const upstreamJson = JSON.parse(upstreamBody) as Record<string, unknown>;
            assert.equal(upstreamJson.stream, true);
            assert.equal(upstreamJson.partial_images, 2);
        } finally {
            await upstream.close();
        }
    });

    it('allows Matsca-compatible Images API streams to request four partial images', async () => {
        let upstreamBody = '';
        let upstreamAppId: string | string[] | undefined;
        let upstreamAppSecret: string | string[] | undefined;
        const upstream = await startStreamingImageUpstream(async (body, _url, request) => {
            upstreamBody = body;
            upstreamAppId = request.headers['x-app-id'];
            upstreamAppSecret = request.headers['x-app-secret'];
            return [
                {
                    event: 'image.generation.result',
                    data: {
                        data: [{ b64_json: PNG_BASE64 }]
                    }
                }
            ];
        });

        try {
            process.env.OPENAI_CHANNEL_1_ID = 'matsca';
            process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
            process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
            process.env.OPENAI_CHANNEL_1_UPSTREAM_PROFILE = 'matsca';
            process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream,images-sse';
            process.env.OPENAI_CHANNEL_1_MATSCA_APP_ID = 'app-id';
            process.env.OPENAI_CHANNEL_1_MATSCA_APP_SECRET = 'app-secret';
            process.env.OPENAI_CHANNEL_RECOVERY_PROBE_ENABLED = 'false';
            process.env.OPENAI_CHANNEL_REQUIRE_PROBE_FOR_RECOVERY = 'false';
            const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
            resetServerChannelStateForTests();
            const { POST } = await import('./route');

            const response = await POST(
                imageFormRequest({
                    stream: true,
                    partialImages: '4'
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            await readSseEvents(response);

            const upstreamJson = JSON.parse(upstreamBody) as Record<string, unknown>;
            assert.equal(upstreamJson.partial_images, 4);
            assert.equal(upstreamAppId, 'app-id');
            assert.equal(upstreamAppSecret, 'app-secret');
        } finally {
            await upstream.close();
        }
    });

    it('keeps same-credential page SSE requests queued until the active stream is released', async () => {
        const upstream = await startHangingImagesStreamUpstream();

        try {
            process.env.OPENAI_CHANNEL_1_ID = 'official';
            process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
            process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
            process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream,images-sse';
            process.env.OPENAI_CHANNEL_RECOVERY_PROBE_ENABLED = 'false';
            process.env.OPENAI_CHANNEL_REQUIRE_PROBE_FOR_RECOVERY = 'false';
            process.env.OPENAI_MAX_STREAMS_PER_CREDENTIAL = '1';
            process.env.OPENAI_CHANNEL_QUEUE_MAX_WAIT_MS = '1000';
            const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
            resetServerChannelStateForTests();
            const { POST } = await import('./route');

            const firstResponse = await POST(
                imageFormRequest({
                    stream: true,
                    clientRequestId: 'client-route-queue-1'
                })
            );
            await upstream.waitForStreamRequest();
            assert.equal(upstream.calls.length, 1);

            const secondPromise = POST(
                imageFormRequest({
                    stream: true,
                    clientRequestId: 'client-route-queue-2'
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 50));
            assert.equal(upstream.calls.length, 1);

            await firstResponse.body?.cancel();
            const secondResponse = await secondPromise;
            assert.equal(secondResponse.status, 200);
            assert.equal(secondResponse.headers.get('X-Channel-Queue-Queued'), 'true');
            assert.equal(upstream.calls.length, 2);
            await secondResponse.body?.cancel();
        } finally {
            await upstream.close();
        }
    });

    it('allows Matsca-compatible JSON generation fields through server channels', async () => {
        let upstreamBody = '';
        let upstreamAppId: string | string[] | undefined;
        let upstreamAppSecret: string | string[] | undefined;
        const upstream = await startImagesJsonUpstream(async (body, _url, request) => {
            if (request.method === 'POST' && request.url?.endsWith('/images/generations')) {
                upstreamBody = body;
                upstreamAppId = request.headers['x-app-id'];
                upstreamAppSecret = request.headers['x-app-secret'];
            }
            return {
                data: [{ b64_json: PNG_MATSCA_BASE64 }]
            };
        });

        try {
            process.env.OPENAI_CHANNEL_1_ID = 'matsca';
            process.env.OPENAI_CHANNEL_1_API_KEYS = 'test-key';
            process.env.OPENAI_CHANNEL_1_BASE_URL = upstream.baseUrl;
            process.env.OPENAI_CHANNEL_1_UPSTREAM_PROFILE = 'matsca';
            process.env.OPENAI_CHANNEL_1_REQUEST_MODES = 'images-non-stream';
            process.env.OPENAI_CHANNEL_1_MATSCA_APP_ID = 'app-id';
            process.env.OPENAI_CHANNEL_1_MATSCA_APP_SECRET = 'app-secret';
            process.env.OPENAI_CHANNEL_RECOVERY_PROBE_ENABLED = 'false';
            process.env.OPENAI_CHANNEL_REQUIRE_PROBE_FOR_RECOVERY = 'false';
            const { resetServerChannelStateForTests } = await import('@/lib/server-channel-router');
            resetServerChannelStateForTests();
            const { POST } = await import('./route');

            const response = await POST(
                imageFormRequest({
                    streamMode: 'non_stream',
                    n: '4',
                    size: '123x456',
                    background: 'transparent'
                })
            );

            assert.equal(response.status, 200);
            const upstreamJson = JSON.parse(upstreamBody) as Record<string, unknown>;
            assert.equal(upstreamJson.n, 4);
            assert.equal(upstreamJson.size, '123x456');
            assert.equal(upstreamJson.background, 'transparent');
            assert.equal(upstreamAppId, 'app-id');
            assert.equal(upstreamAppSecret, 'app-secret');
        } finally {
            await upstream.close();
        }
    });

    it('returns upstream diagnostics when JSON Images responses omit image data', async () => {
        const { POST } = await import('./route');
        const upstream = await startImagesJsonUpstream(async () => ({ data: [{ status: 'done' }] }));

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'non_stream'
                })
            );

            assert.equal(response.status, 502);
            const body = (await response.json()) as {
                error?: string;
                diagnostics?: { category?: string; structure?: unknown };
            };
            assert.match(body.error || '', /不是 OpenAI Images 格式/);
            assert.equal(body.diagnostics?.category, 'unknown_response_format');
            assert.equal(JSON.stringify(body.diagnostics).includes('test-key'), false);
        } finally {
            await upstream.close();
        }
    });

    it('falls back to the synchronous call when the upstream error body stalls', async () => {
        const { POST } = await import('./route');
        const upstream = await startStalledImagesErrorUpstream();
        const previousTimeout = process.env.IMAGE_UPSTREAM_TIMEOUT_MS;
        process.env.IMAGE_UPSTREAM_TIMEOUT_MS = '300';

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse',
                    clientRequestId: 'client-route-error-body-timeout'
                })
            );

            // 读错误体期间的内部超时不是用户取消：必须走同步回退拿到结果，
            // 不能返回 499 request_aborted（客户端根本没点取消）。
            assert.equal(response.status, 200);
            const body = (await response.json()) as { images?: Array<Record<string, unknown>> };
            assert.equal(typeof body.images?.[0]?.b64_json, 'string');
            assert.deepEqual(
                upstream.calls.map((call) => call.stream),
                [true, false]
            );
        } finally {
            if (previousTimeout === undefined) delete process.env.IMAGE_UPSTREAM_TIMEOUT_MS;
            else process.env.IMAGE_UPSTREAM_TIMEOUT_MS = previousTimeout;
            await upstream.close();
        }
    });

    it('falls back from force-sse auto streaming without a final image and skips streaming for the same mark', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        const upstream = await startImagesStreamFallbackUpstream();
        const otherUpstream = await startImagesStreamFallbackUpstream();

        try {
            const first = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse',
                    clientRequestId: 'client-route-auto-fallback-1'
                })
            );

            assert.equal(first.status, 200);
            assert.equal(first.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(first);
            assert.deepEqual(
                events.map((event) => event.type),
                ['partial_image', 'completed', 'done']
            );
            assert.equal(events[2].fallback_used, true);
            assert.deepEqual(
                upstream.calls.map((call) => call.stream),
                [true, false]
            );
            assert.equal(getServerChannelState().streamingAvailability.summary().mark_count, 1);

            const second = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse',
                    clientRequestId: 'client-route-auto-fallback-2'
                })
            );

            assert.equal(second.status, 200);
            assert.notEqual(second.headers.get('content-type'), 'text/event-stream');
            const body = (await second.json()) as { images?: Array<Record<string, unknown>> };
            assert.equal(body.images?.[0]?.b64_json, PNG_BASE64);
            assert.deepEqual(
                upstream.calls.map((call) => call.stream),
                [true, false, false]
            );

            const third = await POST(
                imageFormRequest({
                    apiBaseUrl: otherUpstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse',
                    clientRequestId: 'client-route-auto-fallback-3'
                })
            );

            assert.equal(third.status, 200);
            assert.equal(third.headers.get('content-type'), 'text/event-stream');
            await readSseEvents(third);
            assert.deepEqual(
                otherUpstream.calls.map((call) => call.stream),
                [true, false]
            );
        } finally {
            await upstream.close();
            await otherUpstream.close();
        }
    });

    it('retries accepted async image tasks after force-sse auto stream fallback with the same idempotency key', async () => {
        const { POST } = await import('./route');
        const upstream = await startImagesAcceptedTaskStreamFallbackUpstream();

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse',
                    clientRequestId: 'client-route-auto-fallback-task'
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(response);
            assert.deepEqual(
                events.map((event) => event.type),
                ['partial_image', 'completed', 'done']
            );
            assert.equal(events[2].fallback_used, true);
            assert.deepEqual(
                upstream.calls.map((call) => call.stream),
                [true, false, false]
            );
            assert.deepEqual(
                upstream.calls.map((call) => call.idempotencyKey),
                [
                    'client-route-auto-fallback-task',
                    'client-route-auto-fallback-task',
                    'client-route-auto-fallback-task'
                ]
            );
        } finally {
            await upstream.close();
        }
    });

    it('does not mark force-sse auto streaming unavailable when the page SSE request is aborted', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        const upstream = await startHangingImagesStreamUpstream();
        const abortController = new AbortController();

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'force-sse',
                    clientRequestId: 'client-route-auto-abort',
                    signal: abortController.signal
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const reader = response.body?.getReader();
            assert.ok(reader);
            await upstream.waitForStreamRequest();
            abortController.abort();
            await reader.cancel();
            await new Promise((resolve) => setTimeout(resolve, 25));

            assert.deepEqual(
                upstream.calls.map((call) => call.stream),
                [true]
            );
            assert.equal(getServerChannelState().streamingAvailability.summary().mark_count, 0);
        } finally {
            abortController.abort();
            await upstream.close();
        }
    });

    it('does not mark streaming unavailable when the stream is never created because the caller aborted', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        const upstream = await startHangingImagesStreamUpstream();
        const abortController = new AbortController();
        abortController.abort();

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    streamMode: 'auto',
                    imageStreamingStrategy: 'openai-sse',
                    clientRequestId: 'client-route-stream-abort-before-create',
                    signal: abortController.signal
                })
            );

            // 客户端在建立流之前就断开：既不该打标记，也不该再补一次非流式请求。
            assert.equal(response.status, 499);
            assert.equal(getServerChannelState().streamingAvailability.summary().mark_count, 0);
        } finally {
            abortController.abort();
            await upstream.close();
        }
    });

    it('logs one rejection line for repeated invalid parameters', async () => {
        process.env.APP_PASSWORD = 'page-access-code';
        const { POST } = await import('./route');
        const { appLogger } = await import('@/lib/app-logger');
        const originalWarn = appLogger.warn.bind(appLogger);
        let warnCalls = 0;
        appLogger.warn = (...args: Parameters<typeof appLogger.warn>) => {
            if (typeof args[0] === 'string' && args[0].includes('拒绝了请求')) warnCalls += 1;
            originalWarn(...args);
        };
        try {
            for (let index = 0; index < 6; index += 1) {
                // 合法 multipart + 非法 mode：readMode 在访问码校验之前抛错，落到外层 catch。
                const response = await POST(imageFormRequest({ mode: 'bogus-mode' as never }));
                assert.equal(response.status, 400);
            }
            // 参数校验在访问码校验之前：未鉴权客户端不能靠无效参数刷满日志环。
            assert.equal(warnCalls, 1);
        } finally {
            appLogger.warn = originalWarn;
            delete process.env.APP_PASSWORD;
        }
    });

    it('logs one failure line for unauthenticated upstream errors', async () => {
        delete process.env.APP_PASSWORD;
        const { POST, resetUploadAttemptLimitForTests } = await import('./route');
        resetUploadAttemptLimitForTests();
        const { appLogger } = await import('@/lib/app-logger');
        const originalError = appLogger.error.bind(appLogger);
        let errorCalls = 0;
        appLogger.error = (...args: Parameters<typeof appLogger.error>) => {
            if (typeof args[0] === 'string' && args[0].includes('处理失败')) errorCalls += 1;
            originalError(...args);
        };
        try {
            for (let index = 0; index < 5; index += 1) {
                // 未鉴权 + 请求自带 apiKey/不可达上游：制造 500，日志必须降噪。
                const response = await POST(
                    imageFormRequest({
                        apiBaseUrl: 'https://127.0.0.1:1',
                        apiKey: 'attacker-key',
                        stream: false
                    })
                );
                assert.ok(response.status >= 400);
            }
            assert.equal(errorCalls, 1);
        } finally {
            appLogger.error = originalError;
        }
    });

    it('keeps request-controlled model text out of the log message', async () => {
        const { POST } = await import('./route');
        const { appLogger } = await import('@/lib/app-logger');
        const originalInfo = appLogger.info.bind(appLogger);
        const messages: string[] = [];
        appLogger.info = (...args: Parameters<typeof appLogger.info>) => {
            if (typeof args[0] === 'string') messages.push(args[0]);
            originalInfo(...args);
        };
        const upstream = await startHangingImagesJsonUpstream();
        const abortController = new AbortController();
        try {
            const forgedModel = 'gpt-image-2\n[error] 伪造日志行\u001b[31m';
            const pending = POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: false,
                    model: forgedModel,
                    signal: abortController.signal
                })
            );
            await upstream.waitForRequest();
            // model 来自请求体：message 必须是静态文案，否则换行/ANSI 能在终端伪造日志行。
            const requestLog = messages.find((message) => message.includes('开始处理图片请求'));
            assert.ok(requestLog, '应记录一条开始处理日志');
            assert.equal(requestLog.includes('\n'), false);
            assert.equal(requestLog.includes('\u001b'), false);
            assert.equal(requestLog.includes('伪造日志行'), false);
            abortController.abort();
            await pending;
        } finally {
            appLogger.info = originalInfo;
            abortController.abort();
            await upstream.close();
        }
    });

    it('answers 499 instead of 500 when the caller cancels a non-streaming request', async () => {
        const { POST } = await import('./route');
        const { getServerChannelState } = await import('@/lib/server-channel-router');
        const upstream = await startHangingImagesJsonUpstream();
        const abortController = new AbortController();

        try {
            const pending = POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: false,
                    clientRequestId: 'client-route-cancelled-json',
                    signal: abortController.signal
                })
            );

            // 上游会一直挂着不回，等它收到请求再取消，模拟用户点「取消」。
            await upstream.waitForRequest();
            abortController.abort();
            const response = await pending;

            // 用户主动取消不是服务端故障：500 会在日志和监控里变成一条假故障。
            assert.equal(response.status, 499);
            const body = (await response.json()) as { code?: string };
            assert.equal(body.code, 'request_aborted');
            assert.equal(getServerChannelState().router?.getHealthSummary()?.unhealthyCredentialCount ?? 0, 0);
        } finally {
            abortController.abort();
            await upstream.close();
        }
    });

    it('returns an explicit SSE error when the upstream completed event has no image payload', async () => {
        const { POST } = await import('./route');
        const upstream = await startStreamingImageUpstream(async () => [
            {
                event: 'image.generation.result',
                data: {
                    data: [{ status: 'done' }]
                }
            }
        ]);

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: true
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(response);
            assert.equal(events.length, 1);
            assert.equal(events[0].type, 'error');
            assert.match(String(events[0].error), /b64_json/);
        } finally {
            await upstream.close();
        }
    });

    it('turns upstream stream failures into the stable SSE error contract', async () => {
        const { POST } = await import('./route');
        const upstream = await startStreamingImageUpstream(async () => [
            {
                event: 'image.generation.chunk',
                data: { b64_json: 'partial-before-failure' }
            },
            { abortAfter: true, data: { status: 'upstream connection closed' } }
        ]);

        try {
            const response = await POST(
                imageFormRequest({
                    apiBaseUrl: upstream.baseUrl,
                    apiKey: 'test-key',
                    stream: true
                })
            );

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'text/event-stream');
            const events = await readSseEvents(response);
            assert.deepEqual(
                events.map((event) => event.type),
                ['partial_image', 'error']
            );
            assert.match(String(events[1].error), /terminated|aborted|closed|stream/i);
        } finally {
            await upstream.close();
        }
    });
});

describe('upload attempt global bucket capacity', () => {
    it('同样是上限乘十，并共用十万封顶', () => {
        // 没有封顶时 VJ_UPLOAD_ATTEMPT_MAX=100000（readUploadAttemptMax 允许的值）会让
        // 单个全局键在 60 秒窗口里攒到 1,000,000 个时间戳，每一发上传都要 filter 整张数组。
        assert.equal(resolveUploadAttemptGlobalMax(30), 300);
        assert.equal(resolveUploadAttemptGlobalMax(100_000), 100_000);
        // 封顶恰好从 max = 10000 起生效：这一档以下仍是乘十，以上不再随来源上限增长。
        assert.equal(resolveUploadAttemptGlobalMax(9_999), 99_990);
        assert.equal(resolveUploadAttemptGlobalMax(10_000), 100_000);
        assert.equal(resolveUploadAttemptGlobalMax(10_001), 100_000);
    });
});
