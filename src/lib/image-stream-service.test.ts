import { readImageDimensions } from './agent-file-utils';
import { clearAppLogEntriesForTest, readAppLogEntries } from './app-logger';
import { createImageStreamResponse } from './image-stream-service';
import { readSseEvents, upstreamEvents } from './sse-test-utils';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC';
const CONVERTIBLE_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

function resolveActualCost() {
    return Promise.resolve({
        currency: 'usd-equivalent' as const,
        source: 'unavailable' as const,
        confidence: 'none' as const,
        upstreamProvider: 'unknown' as const,
        reason: 'test'
    });
}

const originalLogLevel = process.env.APP_LOG_LEVEL;
const originalInfo = console.info;

beforeEach(() => {
    process.env.APP_LOG_LEVEL = 'info';
    clearAppLogEntriesForTest();
    console.info = () => {};
});

afterEach(() => {
    clearAppLogEntriesForTest();
    if (originalLogLevel === undefined) {
        delete process.env.APP_LOG_LEVEL;
    } else {
        process.env.APP_LOG_LEVEL = originalLogLevel;
    }
    console.info = originalInfo;
});

async function startImageDownloadServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
    const server = http.createServer((request, response) => {
        if (request.url === '/partial.png') {
            const bytes = Buffer.from(PNG_BASE64, 'base64');
            response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(bytes.byteLength) });
            response.end(bytes);
            return;
        }
        if (request.url === '/oversized-partial.png') {
            response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(26 * 1024 * 1024) });
            response.end(Buffer.from(PNG_BASE64, 'base64'));
            return;
        }
        if (request.url === '/text-partial.txt') {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('not an image');
            return;
        }
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    };
}

async function waitForCondition(predicate: () => boolean, message: string) {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(message);
}

describe('createImageStreamResponse', () => {
    it('normalizes final streamed image bytes to the requested output format', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([{ data: [{ b64_json: CONVERTIBLE_PNG_BASE64 }] }]),
            modeLabel: '生成',
            outputFormat: 'webp',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);
        assert.equal(events[0].output_format, 'webp');
        assert.equal(Buffer.from(String(events[0].b64_json || ''), 'base64').toString('ascii', 8, 12), 'WEBP');
        // done 只带元数据：同一次响应里不再重复整批 base64。
        const doneImages = events[1].images as Array<Record<string, unknown>>;
        assert.equal(doneImages.length, 1);
        assert.equal(doneImages[0].filename, events[0].filename);
        assert.equal(doneImages[0].b64_json, undefined);
        assert.equal(events[1].image_count, 1);
    });

    it('normalizes same-aspect final streamed images to the requested dimensions', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([{ data: [{ b64_json: CONVERTIBLE_PNG_BASE64 }] }]),
            modeLabel: '生成',
            outputFormat: 'webp',
            targetDimensions: { width: 2, height: 2 },
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);
        const image = Buffer.from(String(events[0].b64_json || ''), 'base64');
        assert.deepEqual(readImageDimensions(image), { width: 2, height: 2 });
    });

    it('reports a dimension mismatch on the streamed completion event', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([{ data: [{ b64_json: CONVERTIBLE_PNG_BASE64 }] }]),
            modeLabel: '生成',
            outputFormat: 'webp',
            targetDimensions: { width: 2, height: 1 },
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);
        assert.deepEqual(
            events.map((event) => event.type),
            ['error']
        );
        assert.equal(events[0].code, 'image_dimension_mismatch');
    });

    it('emits the stable client SSE contract for normalized upstream image events', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([
                { b64_json: 'partial-base64' },
                {
                    data: [{ b64_json: PNG_BASE64 }],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
                }
            ]),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            clientRequestId: 'client-1',
            requestLogContext: { clientRequestId: 'client-1' },
            resolveActualCost,
            logProviderDiagnostics: false
        });

        assert.equal(response.headers.get('content-type'), 'text/event-stream');
        assert.equal(response.headers.get('x-client-request-id'), 'client-1');

        const events = await readSseEvents(response);
        assert.equal(events.length, 3);
        assert.deepEqual(events[0], {
            type: 'partial_image',
            index: 0,
            b64_json: 'partial-base64'
        });
        assert.equal(events[1].type, 'completed');
        assert.equal(events[1].index, 0);
        assert.equal(events[1].b64_json, PNG_BASE64);
        assert.equal(events[1].output_format, 'png');
        assert.equal(events[1].client_request_id, 'client-1');

        const doneEvent = events[2];
        assert.equal(doneEvent.type, 'done');
        assert.deepEqual(doneEvent.usage, { input_tokens: 1, output_tokens: 2, total_tokens: 3 });
        assert.equal(doneEvent.client_request_id, 'client-1');
        assert.equal(Array.isArray(doneEvent.images), true);
        // 图片字节只在 completed 事件里发一次；done 带元数据和张数，客户端按索引回填。
        assert.equal((doneEvent.images as Array<Record<string, unknown>>)[0].b64_json, undefined);
        assert.equal((doneEvent.images as Array<Record<string, unknown>>)[0].filename, events[1].filename);
        assert.equal(doneEvent.image_count, 1);
    });

    it('writes the normalized bytes to disk in fs storage mode', async () => {
        // 落盘必须用归一化之后的字节：流式路径刚刚解码过一次图（签名校验 + 转换），
        // 旧实现把 base64 再传进去、落盘时又解码一遍，等于对同一张图多解一次。
        const root = await mkdtemp(path.join(os.tmpdir(), 'vj-stream-fs-'));
        const previousRoot = process.env.WORKBENCH_ROOT;
        const previousOutputDir = process.env.IMAGE_OUTPUT_DIR;
        process.env.WORKBENCH_ROOT = root;
        process.env.IMAGE_OUTPUT_DIR = 'generated-images';
        try {
            const response = createImageStreamResponse({
                stream: upstreamEvents([{ data: [{ b64_json: CONVERTIBLE_PNG_BASE64 }] }]),
                modeLabel: '生成',
                outputFormat: 'webp',
                storageMode: 'fs',
                apiKey: 'test-key',
                model: 'gpt-image-2',
                startedAtMs: 1000,
                resolveActualCost,
                logProviderDiagnostics: false
            });
            const events = await readSseEvents(response);
            const filename = String(events[0].filename);
            const bytes = await readFile(path.join(root, 'generated-images', filename));
            assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP');
            assert.equal(Buffer.from(String(events[0].b64_json), 'base64').equals(bytes), true);
            assert.equal(events[0].path, `/api/image/${filename}`);
        } finally {
            if (previousRoot === undefined) delete process.env.WORKBENCH_ROOT;
            else process.env.WORKBENCH_ROOT = previousRoot;
            if (previousOutputDir === undefined) delete process.env.IMAGE_OUTPUT_DIR;
            else process.env.IMAGE_OUTPUT_DIR = previousOutputDir;
            await rm(root, { recursive: true, force: true });
        }
    });

    it('turns a short upstream image count into an error event instead of a silent success', async () => {
        // 请求 2 张、上游只回 1 张就正常结束：按成功下发会让用户以为两张都好了，
        // 既不报错也没有已完成张数提示。
        const response = createImageStreamResponse({
            stream: upstreamEvents([{ data: [{ b64_json: PNG_BASE64 }] }]),
            modeLabel: '编辑',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            expectedImageCount: 2,
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);
        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'error']
        );
        assert.match(String(events[1].error), /只返回了 1 张，请求了 2 张/);
    });

    it('emits done when the upstream delivered every requested image', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([{ data: [{ b64_json: PNG_BASE64 }] }, { data: [{ b64_json: PNG_BASE64 }] }]),
            modeLabel: '编辑',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            expectedImageCount: 2,
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);
        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'completed', 'done']
        );
        assert.equal(events[2].image_count, 2);
    });

    it('reports the completed image count when a later image fails', async () => {
        // 部分成功：前一张已经发 completed 并落盘，后一张失败时 error 事件
        // 必须告诉客户端已经到手几张，否则已付费的图会被静默丢弃。
        async function* failingStream() {
            yield { data: [{ b64_json: PNG_BASE64 }] };
            throw new Error('upstream died after the first image');
        }
        const response = createImageStreamResponse({
            stream: failingStream(),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);
        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'error']
        );
        assert.equal(events[1].partial_image_count, 1);
        assert.equal((events[1].images as Array<Record<string, unknown>>).length, 1);
        assert.equal((events[1].images as Array<Record<string, unknown>>)[0].b64_json, undefined);
    });

    it('can suppress provider dialect diagnostics for isolated stream tests', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([
                {
                    type: 'image.generation.result',
                    data: [{ b64_json: PNG_BASE64 }]
                },
                {
                    type: 'unknown.completed',
                    data: [{ status: 'done' }]
                }
            ]),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            clientRequestId: 'client-2',
            requestLogContext: { clientRequestId: 'client-2' },
            resolveActualCost,
            logProviderDiagnostics: false
        });

        await response.text();

        const logText = readAppLogEntries()
            .map((entry) => `${entry.message}\n${entry.context || ''}`)
            .join('\n');
        assert.equal(logText, '');
        assert.doesNotMatch(logText, new RegExp(PNG_BASE64));
    });

    it('materializes same-origin URL partial images before emitting client SSE', async () => {
        const downloadServer = await startImageDownloadServer();
        try {
            const response = createImageStreamResponse({
                stream: upstreamEvents([
                    {
                        type: 'agent.partial_image',
                        url: '/partial.png',
                        partial_image_index: 0
                    },
                    {
                        data: [{ b64_json: PNG_BASE64 }]
                    }
                ]),
                modeLabel: '生成',
                outputFormat: 'png',
                storageMode: 'indexeddb',
                apiBaseUrl: downloadServer.baseUrl,
                apiKey: 'test-key',
                model: 'gpt-image-2',
                startedAtMs: 1000,
                resolveActualCost
            });

            const events = await readSseEvents(response);

            assert.deepEqual(
                events.map((event) => event.type),
                ['partial_image', 'completed', 'done']
            );
            assert.equal(events[0].b64_json, PNG_BASE64);
        } finally {
            await downloadServer.close();
        }
    });

    it('skips URL partial images that cannot be safely materialized', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([
                {
                    type: 'agent.partial_image',
                    url: 'https://other.example.test/partial.png',
                    partial_image_index: 0
                },
                {
                    data: [{ b64_json: PNG_BASE64 }]
                }
            ]),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiBaseUrl: 'https://api.example.test/v1',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);

        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'done']
        );
    });

    it('skips unsafe same-origin URL partial downloads without emitting invalid client events', async () => {
        const downloadServer = await startImageDownloadServer();
        try {
            for (const imageUrl of ['/oversized-partial.png', '/text-partial.txt']) {
                const response = createImageStreamResponse({
                    stream: upstreamEvents([
                        {
                            type: 'agent.partial_image',
                            url: imageUrl,
                            partial_image_index: 0
                        },
                        {
                            data: [{ b64_json: PNG_BASE64 }]
                        }
                    ]),
                    modeLabel: '生成',
                    outputFormat: 'png',
                    storageMode: 'indexeddb',
                    apiBaseUrl: downloadServer.baseUrl,
                    apiKey: 'test-key',
                    model: 'gpt-image-2',
                    startedAtMs: 1000,
                    resolveActualCost,
                    logProviderDiagnostics: false
                });

                const events = await readSseEvents(response);
                assert.deepEqual(
                    events.map((event) => event.type),
                    ['completed', 'done']
                );
            }
        } finally {
            await downloadServer.close();
        }
    });

    it('materializes same-origin URL images returned by non-streaming fallback', async () => {
        const downloadServer = await startImageDownloadServer();
        async function* failingStream() {
            yield {
                type: 'agent.partial_image',
                b64_json: 'partial-before-fallback',
                partial_image_index: 0
            };
            throw new Error('stream failed before final image');
        }

        try {
            const response = createImageStreamResponse({
                stream: failingStream(),
                modeLabel: '生成',
                outputFormat: 'png',
                storageMode: 'indexeddb',
                apiBaseUrl: downloadServer.baseUrl,
                apiKey: 'test-key',
                model: 'gpt-image-2',
                startedAtMs: 1000,
                resolveActualCost,
                fallbackOnError: async () => ({
                    created: 1,
                    data: [{ url: '/partial.png' }]
                }),
                logProviderDiagnostics: false
            });

            const events = await readSseEvents(response);

            assert.deepEqual(
                events.map((event) => event.type),
                ['partial_image', 'completed', 'done']
            );
            assert.equal(events[1].b64_json, PNG_BASE64);
            assert.equal(events[2].fallback_used, true);
        } finally {
            await downloadServer.close();
        }
    });

    it('fails explicitly when the page SSE upstream stream stays idle past the configured interval', async () => {
        const originalTimeout = process.env.IMAGE_STREAM_DATA_INTERVAL_TIMEOUT_MS;
        process.env.IMAGE_STREAM_DATA_INTERVAL_TIMEOUT_MS = '1';
        let returnCalled = false;
        const stream: AsyncIterable<unknown> = {
            [Symbol.asyncIterator]() {
                return {
                    next: () => new Promise<IteratorResult<unknown>>(() => {}),
                    return: async () => {
                        returnCalled = true;
                        return { done: true, value: undefined };
                    }
                };
            }
        };

        try {
            const response = createImageStreamResponse({
                stream,
                modeLabel: '生成',
                outputFormat: 'png',
                storageMode: 'indexeddb',
                apiKey: 'test-key',
                model: 'gpt-image-2',
                startedAtMs: 1000,
                resolveActualCost,
                logProviderDiagnostics: false
            });

            const events = await readSseEvents(response);

            assert.deepEqual(
                events.map((event) => event.type),
                ['error']
            );
            assert.match(String(events[0].error), /图片流式上游超过 1ms 未返回数据/);
            assert.equal(events[0].status, 502);
            assert.equal(returnCalled, true);
        } finally {
            if (originalTimeout === undefined) {
                delete process.env.IMAGE_STREAM_DATA_INTERVAL_TIMEOUT_MS;
            } else {
                process.env.IMAGE_STREAM_DATA_INTERVAL_TIMEOUT_MS = originalTimeout;
            }
        }
    });

    it('reports an upstream timeout as an error event instead of a silent cancel', async () => {
        async function* timedOutStream() {
            yield {
                type: 'agent.partial_image',
                b64_json: 'partial',
                partial_image_index: 0
            };
            const error = new Error('上游流式响应超时。');
            error.name = 'ImagesApiStreamTimeoutError';
            throw error;
        }
        const response = createImageStreamResponse({
            stream: timedOutStream(),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });
        const events = await readSseEvents(response);
        // 超时不是用户取消：必须给客户端一个 error 事件，不能静默关流。
        assert.equal(events.at(-1)?.type, 'error');
    });

    it('redacts credentials from stream error events', async () => {
        async function* failingStream() {
            throw new Error('upstream rejected key sk-live-secret123456 with Bearer abcdefgh12345678');
        }
        const response = createImageStreamResponse({
            stream: failingStream(),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });
        const events = await readSseEvents(response);
        assert.deepEqual(
            events.map((event) => event.type),
            ['error']
        );
        const message = String(events[0].error);
        // 上游回显可能带 key 或 Bearer：流式错误事件与非流式路径一样要先脱敏。
        assert.equal(message.includes('sk-live-secret123456'), false);
        assert.equal(message.includes('abcdefgh12345678'), false);
        assert.match(message, /sk-\*\*\*/);
    });

    it('cancels the upstream iterator when the response body is cancelled', async () => {
        let returnCalled = false;
        let resolveNextStarted: (() => void) | undefined;
        const nextStarted = new Promise<void>((resolve) => {
            resolveNextStarted = resolve;
        });
        const stream: AsyncIterable<unknown> = {
            [Symbol.asyncIterator]() {
                return {
                    next: () => {
                        resolveNextStarted?.();
                        return new Promise<IteratorResult<unknown>>(() => {});
                    },
                    return: async () => {
                        returnCalled = true;
                        return { done: true, value: undefined };
                    }
                };
            }
        };

        const response = createImageStreamResponse({
            stream,
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        assert.ok(response.body);
        await nextStarted;
        const reader = response.body.getReader();
        await reader.cancel('client cancelled');
        await waitForCondition(() => returnCalled, 'expected upstream iterator return() to run after body cancel');
    });

    it('deduplicates repeated Responses final image items by item id', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([
                {
                    type: 'response.output_item.done',
                    item: { id: 'ig_repeat', type: 'image_generation_call', result: PNG_BASE64 }
                },
                {
                    type: 'response.completed',
                    response: {
                        output: [{ id: 'ig_repeat', type: 'image_generation_call', result: PNG_BASE64 }]
                    }
                }
            ]),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);

        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'done']
        );
        assert.equal((events[1].images as Array<Record<string, unknown>>).length, 1);
    });

    it('keeps separate Responses final items when their base64 payloads match', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([
                {
                    type: 'response.output_item.done',
                    item: { id: 'ig_same_payload_a', type: 'image_generation_call', result: PNG_BASE64 }
                },
                {
                    type: 'response.output_item.done',
                    item: { id: 'ig_same_payload_b', type: 'image_generation_call', result: PNG_BASE64 }
                }
            ]),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);

        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'completed', 'done']
        );
        assert.equal((events[2].images as Array<Record<string, unknown>>).length, 2);
    });

    it('deduplicates repeated Responses final image items within a single event', async () => {
        const response = createImageStreamResponse({
            stream: upstreamEvents([
                {
                    type: 'response.completed',
                    data: [],
                    response: {
                        output: [
                            { id: 'ig_repeat', type: 'image_generation_call', result: PNG_BASE64 },
                            { id: 'ig_repeat', type: 'image_generation_call', result: PNG_BASE64 }
                        ]
                    }
                }
            ]),
            modeLabel: '生成',
            outputFormat: 'png',
            storageMode: 'indexeddb',
            apiKey: 'test-key',
            model: 'gpt-image-2',
            startedAtMs: 1000,
            resolveActualCost,
            logProviderDiagnostics: false
        });

        const events = await readSseEvents(response);

        assert.deepEqual(
            events.map((event) => event.type),
            ['completed', 'done']
        );
        assert.equal((events[1].images as Array<Record<string, unknown>>).length, 1);
    });
});
