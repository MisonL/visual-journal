import { hasSupportedImageMagic, writeFileAtomic } from './agent-file-utils';
import { classifyApiErrorCode } from './api-error-guidance';
import { redactErrorText } from './api-error-response';
import { appLogger } from './app-logger';
import { createImageResult, type StorageMode, type ValidOutputFormat } from './image-request-utils';
import { ImageDimensionMismatchError, normalizeImageBuffer, type RequestedImageDimensions } from './image-service';
import { normalizeUpstreamImageStreamEventWithDiagnostics } from './image-stream-events';
import type { UpstreamRequestHeaders } from './image-upstream-profile';
import { downloadSameOriginImageAsBase64 } from './image-url-result';
import { isUpstreamTimeoutError } from './images-api-stream';
import { readImageStreamDataIntervalTimeoutMs } from './openai-image-transport';
import { createBatchId, createImageFilename, resolveImageOutputDir } from './server-runtime';
import { withStreamDataIntervalTimeout } from './stream-data-interval-timeout';
import type { ActualCostDetails } from './upstream-cost/types';
import type OpenAI from 'openai';
import path from 'path';

type StreamingEvent = {
    type: 'partial_image' | 'completed' | 'error' | 'done';
    index?: number;
    partial_image_index?: number;
    partialImageIndex?: number;
    b64_json?: string;
    filename?: string;
    path?: string;
    output_format?: string;
    outputFormat?: string;
    usage?: OpenAI.Images.ImagesResponse['usage'];
    images?: Array<{
        filename: string;
        /** done 事件不回传 base64（completed 事件已经送过），只带元数据。 */
        b64_json?: string;
        path?: string;
        output_format: string;
        clientRequestId?: string;
    }>;
    image_count?: number;
    client_request_id?: string;
    clientRequestId?: string;
    actual_cost?: ActualCostDetails;
    actualCost?: ActualCostDetails;
    fallback_used?: boolean;
    fallbackUsed?: boolean;
    streaming_degraded?: boolean;
    streamingDegraded?: boolean;
    error?: string;
    code?: string;
    status?: number;
    expected_dimensions?: string;
    actual_dimensions?: string | null;
};

type CompletedImage = NonNullable<StreamingEvent['images']>[number];
type ImageUsage = OpenAI.Images.ImagesResponse['usage'];
type SseWriter = ReturnType<typeof createSseWriter>;

type ResolveStreamCostInput = {
    apiBaseUrl?: string;
    apiKey: string;
    upstreamProxyUrl?: string;
    upstreamHeaders?: UpstreamRequestHeaders;
    model: string;
    startedAtMs: number;
    expectedImageCount: number;
    requestLogContext?: { clientRequestId: string };
};

export type ImageStreamResponseOptions = {
    stream: AsyncIterable<unknown>;
    modeLabel: '生成' | '编辑';
    outputFormat: ValidOutputFormat;
    targetDimensions?: RequestedImageDimensions;
    storageMode: StorageMode;
    apiBaseUrl?: string;
    apiKey: string;
    upstreamProxyUrl?: string;
    upstreamHeaders?: UpstreamRequestHeaders;
    model: string;
    startedAtMs: number;
    abortSignal?: AbortSignal;
    clientRequestId?: string;
    requestLogContext?: { clientRequestId: string };
    resolveActualCost: (input: ResolveStreamCostInput) => Promise<ActualCostDetails>;
    /** 请求的图片数量：上游少返回时不再静默按成功处理（可选，未知时不校验）。 */
    expectedImageCount?: number;
    logProviderDiagnostics?: boolean;
    onError?: (error: unknown) => void;
    onStreamUnavailable?: (error: unknown, reason: string) => void;
    onStreamingDegraded?: (reason: string) => void;
    fallbackOnError?: (error: unknown) => Promise<OpenAI.Images.ImagesResponse>;
};

type StreamState = {
    completedImages: CompletedImage[];
    completedImageDedupeKeys: Set<string>;
    finalUsage?: ImageUsage;
    imageIndex: number;
    fallbackUsed: boolean;
    streamingDegraded: boolean;
};

type StreamRuntime = {
    options: ImageStreamResponseOptions;
    batchId: string;
    sse: SseWriter;
    state: StreamState;
};

type LinkedAbortController = {
    signal: AbortSignal;
    abort: (reason?: unknown) => void;
    cleanup: () => void;
};

function readErrorStatus(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    if ('status' in error && typeof error.status === 'number') return error.status;
    if ('statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
    return undefined;
}

function isClosedStreamControllerError(error: unknown): boolean {
    return error instanceof TypeError && /controller is already closed|invalid state/i.test(error.message);
}

function isAbortLikeError(error: unknown, abortSignal?: AbortSignal): boolean {
    if (abortSignal?.aborted) return true;
    if (typeof error !== 'object' || error === null) return false;
    const name = 'name' in error ? error.name : undefined;
    return name === 'AbortError' || name === 'CanceledError';
}

function createLinkedAbortController(parentSignal?: AbortSignal): LinkedAbortController {
    const controller = new AbortController();
    const abort = (reason?: unknown) => {
        try {
            controller.abort(reason);
        } catch {
            controller.abort();
        }
    };
    const parentAbort = () => abort(parentSignal?.reason);
    if (parentSignal?.aborted) {
        parentAbort();
    } else if (parentSignal) {
        parentSignal.addEventListener('abort', parentAbort, { once: true });
    }
    return {
        signal: controller.signal,
        abort,
        cleanup: () => {
            parentSignal?.removeEventListener('abort', parentAbort);
        }
    };
}

function createSseWriter(controller: ReadableStreamDefaultController<Uint8Array>, encoder: TextEncoder) {
    let isClosed = false;

    return {
        send(event: StreamingEvent): boolean {
            if (isClosed) return false;
            try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
                return true;
            } catch (error) {
                if (isClosedStreamControllerError(error)) {
                    isClosed = true;
                    return false;
                }
                throw error;
            }
        },
        close() {
            if (isClosed) return;
            isClosed = true;
            try {
                controller.close();
            } catch (error) {
                if (!isClosedStreamControllerError(error)) {
                    throw error;
                }
            }
        }
    };
}

function logProviderDialect(input: {
    modeLabel: ImageStreamResponseOptions['modeLabel'];
    enabled: boolean;
    requestLogContext?: { clientRequestId: string };
    providerDialect: string;
    upstreamEventType?: string;
    normalizedEventCount: number;
}) {
    if (!input.enabled) return;
    appLogger.info(`流式${input.modeLabel}上游事件诊断。`, {
        ...input.requestLogContext,
        providerDialect: input.providerDialect,
        normalizedEventCount: input.normalizedEventCount,
        ...(input.upstreamEventType ? { upstreamEventType: input.upstreamEventType } : {})
    });
}

async function createPartialStreamingEvent(input: {
    runtime: StreamRuntime;
    normalizedEvent: Extract<
        ReturnType<typeof normalizeUpstreamImageStreamEventWithDiagnostics>['events'][number],
        { type: 'partial_image' }
    >;
    imageIndex: number;
}): Promise<StreamingEvent | undefined> {
    const b64Json =
        input.normalizedEvent.b64Json ||
        (input.normalizedEvent.imageUrl
            ? await downloadOptionalPartialImage(input.runtime, input.normalizedEvent.imageUrl)
            : undefined);
    if (!b64Json) return undefined;
    return {
        type: 'partial_image',
        index: input.imageIndex,
        partial_image_index: input.normalizedEvent.partialImageIndex,
        partialImageIndex: input.normalizedEvent.partialImageIndex,
        b64_json: b64Json
    };
}

async function downloadOptionalPartialImage(runtime: StreamRuntime, imageUrl: string): Promise<string | undefined> {
    try {
        return await downloadSameOriginImageAsBase64({
            imageUrl,
            apiBaseUrl: runtime.options.apiBaseUrl,
            apiKey: runtime.options.apiKey,
            upstreamProxyUrl: runtime.options.upstreamProxyUrl,
            upstreamHeaders: runtime.options.upstreamHeaders,
            abortSignal: runtime.options.abortSignal
        });
    } catch (error) {
        if (runtime.options.logProviderDiagnostics ?? process.env.NODE_ENV !== 'test') {
            appLogger.warn(`流式${runtime.options.modeLabel}：跳过无法物化的预览图 URL。`, {
                ...runtime.options.requestLogContext,
                error: error instanceof Error ? error.message : String(error)
            });
        }
        return undefined;
    }
}

async function persistStreamedImage(input: { options: ImageStreamResponseOptions; filename: string; buffer: Buffer }) {
    if (input.options.storageMode !== 'fs') return;
    // 调用方刚把这张图解码过（签名校验 + 归一化），直接把字节写盘：
    // 再传 base64 进来等于对 4MB 的字符串多解码一次，白占 CPU 和一份峰值内存。
    const filepath = path.join(resolveImageOutputDir(), input.filename);
    await writeFileAtomic(filepath, input.buffer);
    appLogger.info(`流式${input.options.modeLabel}：已保存图片 ${input.filename}`, {
        ...input.options.requestLogContext,
        filenames: [input.filename]
    });
}

async function emitCompletedImage(
    runtime: StreamRuntime,
    normalizedEvent: Extract<
        ReturnType<typeof normalizeUpstreamImageStreamEventWithDiagnostics>['events'][number],
        { type: 'completed' }
    >
): Promise<boolean> {
    const b64Json =
        normalizedEvent.b64Json ||
        (normalizedEvent.imageUrl
            ? await downloadSameOriginImageAsBase64({
                  imageUrl: normalizedEvent.imageUrl,
                  apiBaseUrl: runtime.options.apiBaseUrl,
                  apiKey: runtime.options.apiKey,
                  upstreamProxyUrl: runtime.options.upstreamProxyUrl,
                  upstreamHeaders: runtime.options.upstreamHeaders,
                  abortSignal: runtime.options.abortSignal
              })
            : undefined);
    if (!b64Json) {
        throw new Error('流式图片完成事件缺少 b64_json。');
    }
    const decodedBuffer = Buffer.from(b64Json, 'base64');
    if (!hasSupportedImageMagic(decodedBuffer)) {
        throw new Error('流式图片完成事件的 base64 不是有效图片。');
    }
    const normalizedBuffer = await normalizeImageBuffer(
        decodedBuffer,
        runtime.options.outputFormat,
        runtime.options.targetDimensions
    );
    const normalizedB64Json = normalizedBuffer.toString('base64');
    const currentIndex = runtime.state.imageIndex;
    const filename = createImageFilename(runtime.batchId, currentIndex, runtime.options.outputFormat);
    await persistStreamedImage({ options: runtime.options, filename, buffer: normalizedBuffer });

    const imageData = createImageResult(
        filename,
        normalizedB64Json,
        runtime.options.outputFormat,
        runtime.options.storageMode
    );
    runtime.state.completedImages.push(imageData);

    const completedEvent: StreamingEvent = {
        type: 'completed',
        index: currentIndex,
        filename,
        b64_json: normalizedB64Json,
        path: runtime.options.storageMode === 'fs' ? `/api/image/${filename}` : undefined,
        output_format: runtime.options.outputFormat,
        outputFormat: runtime.options.outputFormat,
        client_request_id: runtime.options.clientRequestId,
        clientRequestId: runtime.options.clientRequestId
    };
    if (!runtime.sse.send(completedEvent)) return false;
    runtime.state.imageIndex++;
    if (normalizedEvent.usage) {
        runtime.state.finalUsage = normalizedEvent.usage;
    }
    return true;
}

async function emitNormalizedEvent(
    runtime: StreamRuntime,
    normalizedEvent: ReturnType<typeof normalizeUpstreamImageStreamEventWithDiagnostics>['events'][number]
): Promise<boolean> {
    if (normalizedEvent.type === 'partial_image') {
        const partialEvent = await createPartialStreamingEvent({
            runtime,
            normalizedEvent,
            imageIndex: runtime.state.imageIndex
        });
        return partialEvent ? runtime.sse.send(partialEvent) : true;
    }
    return emitCompletedImage(runtime, normalizedEvent);
}

async function consumeUpstreamStream(runtime: StreamRuntime): Promise<boolean> {
    const stream = withStreamDataIntervalTimeout(
        runtime.options.stream,
        readImageStreamDataIntervalTimeoutMs(),
        runtime.options.abortSignal
    );
    for await (const event of stream) {
        const diagnostics = normalizeUpstreamImageStreamEventWithDiagnostics(event);
        if (diagnostics.providerDialect === 'sdk_parsed_fallback' && !runtime.state.streamingDegraded) {
            runtime.state.streamingDegraded = true;
            runtime.options.onStreamingDegraded?.('json_final_fallback');
        }
        logProviderDialect({
            modeLabel: runtime.options.modeLabel,
            enabled: runtime.options.logProviderDiagnostics ?? process.env.NODE_ENV !== 'test',
            requestLogContext: runtime.options.requestLogContext,
            providerDialect: diagnostics.providerDialect,
            upstreamEventType: diagnostics.upstreamEventType,
            normalizedEventCount: diagnostics.events.length
        });
        for (const normalizedEvent of diagnostics.events) {
            if (normalizedEvent.type === 'completed') {
                if (!normalizedEvent.dedupeKey) {
                    if (!(await emitNormalizedEvent(runtime, normalizedEvent))) return false;
                    continue;
                }
                if (!runtime.state.completedImageDedupeKeys.has(normalizedEvent.dedupeKey)) {
                    if (!(await emitNormalizedEvent(runtime, normalizedEvent))) return false;
                    runtime.state.completedImageDedupeKeys.add(normalizedEvent.dedupeKey);
                    continue;
                }
                if (normalizedEvent.usage) {
                    runtime.state.finalUsage = normalizedEvent.usage;
                }
                continue;
            }
            if (!(await emitNormalizedEvent(runtime, normalizedEvent))) return false;
        }
    }
    return true;
}

async function emitFallbackImages(runtime: StreamRuntime, result: OpenAI.Images.ImagesResponse): Promise<boolean> {
    if (!Array.isArray(result.data) || result.data.length === 0) {
        throw new Error('非流式回退未返回图片数据。');
    }
    runtime.state.fallbackUsed = true;
    for (const [index, image] of result.data.entries()) {
        const b64Json =
            image.b64_json ||
            (image.url
                ? await downloadSameOriginImageAsBase64({
                      imageUrl: image.url,
                      apiBaseUrl: runtime.options.apiBaseUrl,
                      apiKey: runtime.options.apiKey,
                      upstreamProxyUrl: runtime.options.upstreamProxyUrl,
                      upstreamHeaders: runtime.options.upstreamHeaders,
                      abortSignal: runtime.options.abortSignal
                  })
                : undefined);
        if (!b64Json) {
            throw new Error(`非流式回退第 ${index} 个图片缺少 b64_json 或 url。`);
        }
        const emitted = await emitCompletedImage(runtime, {
            type: 'completed',
            b64Json,
            usage: index === result.data.length - 1 ? result.usage : undefined
        });
        if (!emitted) return false;
    }
    if (result.usage) {
        runtime.state.finalUsage = result.usage;
    }
    return true;
}

async function emitDoneEvent(runtime: StreamRuntime): Promise<boolean> {
    if (runtime.state.completedImages.length === 0) {
        throw new Error('流式图片响应未返回最终图片 b64_json。');
    }
    const expected = runtime.options.expectedImageCount;
    if (expected && runtime.state.completedImages.length < expected) {
        // 上游只回了一部分就正常结束：按成功下发会让用户以为 n 张都好了，
        // 实际既没有结果也没有报错。少图必须走错误路径（带已收到的张数）。
        throw new Error(`流式图片响应只返回了 ${runtime.state.completedImages.length} 张，请求了 ${expected} 张。`);
    }

    const actualCost = await runtime.options.resolveActualCost({
        apiBaseUrl: runtime.options.apiBaseUrl,
        apiKey: runtime.options.apiKey,
        upstreamProxyUrl: runtime.options.upstreamProxyUrl,
        model: runtime.options.model,
        startedAtMs: runtime.options.startedAtMs,
        expectedImageCount: runtime.state.completedImages.length,
        requestLogContext: runtime.options.requestLogContext
    });

    return runtime.sse.send({
        type: 'done',
        // 每张图的 b64 已经在 completed 事件里发过一次，done 再整批发一遍会让
        // 批量流的传输量和浏览器侧 JSON 解析内存翻倍（4 张 4K 图约多 8MB）。
        images: runtime.state.completedImages.map((image) => ({
            filename: image.filename,
            path: image.path,
            output_format: image.output_format,
            ...(image.clientRequestId ? { clientRequestId: image.clientRequestId } : {})
        })),
        image_count: runtime.state.completedImages.length,
        usage: runtime.state.finalUsage,
        actual_cost: actualCost,
        actualCost,
        ...(runtime.state.fallbackUsed ? { fallback_used: true, fallbackUsed: true } : {}),
        ...(runtime.state.streamingDegraded ? { streaming_degraded: true, streamingDegraded: true } : {}),
        client_request_id: runtime.options.clientRequestId,
        clientRequestId: runtime.options.clientRequestId
    });
}

function emitErrorEvent(runtime: StreamRuntime, error: unknown): boolean {
    runtime.options.onError?.(error);
    appLogger.error(`流式${runtime.options.modeLabel}失败：`, {
        ...runtime.options.requestLogContext,
        error: error instanceof Error ? error.message : String(error)
    });
    const status = readErrorStatus(error);
    const rawMessage =
        error instanceof Error
            ? error.message
            : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
              ? error.message
              : '流式处理失败';
    const rawCode =
        typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
            ? error.code
            : undefined;
    const code = classifyApiErrorCode(rawCode, rawMessage);
    // 上游错误体可能带 key、Bearer 或绝对路径：和非流式路径一样先脱敏再下发。
    const safeMessage = redactErrorText(rawMessage);
    const dimensionError = error instanceof ImageDimensionMismatchError ? error : undefined;
    const completedCount = runtime.state.completedImages.length;
    return runtime.sse.send({
        type: 'error',
        error: safeMessage,
        // 部分成功后失败：告诉客户端已经到手几张（并附元数据），
        // 不然它只能把已付费的前几张一起丢掉。
        ...(completedCount > 0 ? { partial_image_count: completedCount } : {}),
        ...(completedCount > 0
            ? {
                  images: runtime.state.completedImages.map((image) => ({
                      filename: image.filename,
                      path: image.path,
                      output_format: image.output_format,
                      ...(image.clientRequestId ? { clientRequestId: image.clientRequestId } : {})
                  }))
              }
            : {}),
        ...(code || dimensionError ? { code: dimensionError?.code || code } : {}),
        ...(dimensionError
            ? {
                  expected_dimensions: `${dimensionError.expected.width}x${dimensionError.expected.height}`,
                  actual_dimensions:
                      dimensionError.actual.width !== null && dimensionError.actual.height !== null
                          ? `${dimensionError.actual.width}x${dimensionError.actual.height}`
                          : null
              }
            : {}),
        ...(status ? { status } : {})
    });
}

export function createImageStreamResponse(options: ImageStreamResponseOptions): Response {
    const encoder = new TextEncoder();
    const batchId = createBatchId();
    const linkedAbort = createLinkedAbortController(options.abortSignal);
    const runtimeOptions: ImageStreamResponseOptions = {
        ...options,
        abortSignal: linkedAbort.signal
    };
    const readableStream = new ReadableStream({
        async start(controller) {
            const sse = createSseWriter(controller, encoder);
            const runtime: StreamRuntime = {
                options: runtimeOptions,
                batchId,
                sse,
                state: {
                    completedImages: [],
                    completedImageDedupeKeys: new Set(),
                    imageIndex: 0,
                    fallbackUsed: false,
                    streamingDegraded: false
                }
            };
            try {
                if (!(await consumeUpstreamStream(runtime))) return;
                if (!(await emitDoneEvent(runtime))) return;
                sse.close();
            } catch (error) {
                // 内部超时也会以 AbortError 的形状出现，但它不是用户取消：
                // 当成取消会不发 error/done 直接关流，客户端只能干等。
                if (isAbortLikeError(error, runtimeOptions.abortSignal) && !isUpstreamTimeoutError(error)) {
                    sse.close();
                    return;
                }
                if (runtime.state.completedImages.length === 0 && runtimeOptions.fallbackOnError) {
                    runtime.options.onStreamUnavailable?.(error, 'stream_error_without_final_image');
                    try {
                        if (!(await emitFallbackImages(runtime, await runtimeOptions.fallbackOnError(error)))) return;
                        if (!(await emitDoneEvent(runtime))) return;
                        sse.close();
                        return;
                    } catch (fallbackError) {
                        if (!emitErrorEvent(runtime, fallbackError)) return;
                        sse.close();
                        return;
                    }
                }
                if (!emitErrorEvent(runtime, error)) return;
                sse.close();
            } finally {
                linkedAbort.cleanup();
            }
        },
        cancel(reason) {
            linkedAbort.abort(reason);
            linkedAbort.cleanup();
        }
    });

    return new Response(readableStream, {
        headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            ...(options.clientRequestId ? { 'X-Client-Request-Id': options.clientRequestId } : {})
        }
    });
}
