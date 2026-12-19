import { readPlainHttpApiBaseUrlAllowlist } from './image-request-utils';
import { mergeUpstreamHeadersWithFixed, type UpstreamRequestHeaders } from './image-upstream-profile';
import { fetchOpenAIUpstream, readImageUpstreamTimeoutMs } from './openai-image-transport';
import type OpenAI from 'openai';

export class ImagesApiStreamError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = 'ImagesApiStreamError';
        this.status = status;
    }
}

/** 内部超时（响应头/读流预算）抛出的错误：与用户取消区分开。 */
export class ImagesApiStreamTimeoutError extends Error {
    constructor() {
        super('上游流式响应超时。');
        this.name = 'ImagesApiStreamTimeoutError';
    }
}

export function isUpstreamTimeoutError(error: unknown): boolean {
    return (
        error instanceof ImagesApiStreamTimeoutError ||
        (typeof error === 'object' &&
            error !== null &&
            'name' in error &&
            (error as { name?: unknown }).name === 'ImagesApiStreamTimeoutError')
    );
}

type ImagesApiStreamInput = {
    apiBaseUrl?: string;
    apiKey: string;
    upstreamProxyUrl?: string;
    upstreamHeaders?: UpstreamRequestHeaders;
    idempotencyKey?: string;
    abortSignal?: AbortSignal;
    timeoutMs?: number;
    params: OpenAI.Images.ImageGenerateParamsStreaming;
};

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

async function* tagUpstreamTimeout<T>(
    source: AsyncIterable<T>,
    abortContext: Pick<ImagesApiStreamAbortContext, 'timedOut'>
): AsyncIterable<T> {
    try {
        for await (const item of source) {
            yield item;
        }
    } catch (error) {
        // 内部超时在底层表现为 AbortError；包成专属错误，调用方才能区分
        // 「用户取消」和「上游超时」，后者要走错误/回退路径而不是静默关流。
        if (abortContext.timedOut()) throw new ImagesApiStreamTimeoutError();
        throw error;
    }
}

type ImagesApiStreamAbortContext = {
    signal: AbortSignal;
    cleanup: () => void;
    timedOut: () => boolean;
};

function buildImagesGenerateUrl(apiBaseUrl: string | undefined): string {
    const normalizedBase = (apiBaseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
    return `${normalizedBase}/images/generations`;
}

function createAbortContext(
    input: Pick<ImagesApiStreamInput, 'abortSignal' | 'timeoutMs'>
): ImagesApiStreamAbortContext {
    const { abortSignal } = input;
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    const onTimeout = () => {
        timedOut = true;
        abort();
    };
    const timeoutMs = input.timeoutMs ?? readImageUpstreamTimeoutMs();
    const timeout = timeoutMs > 0 ? setTimeout(onTimeout, timeoutMs) : undefined;
    if (abortSignal?.aborted) {
        abort();
    } else {
        abortSignal?.addEventListener('abort', abort, { once: true });
    }
    let cleanedUp = false;
    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        cleanup: () => {
            if (cleanedUp) return;
            cleanedUp = true;
            if (timeout) clearTimeout(timeout);
            abortSignal?.removeEventListener('abort', abort);
        }
    };
}

function readErrorMessage(body: unknown): string | undefined {
    if (!body || typeof body !== 'object') return undefined;
    const { error, message: rootMessage } = body as Record<string, unknown>;
    if (error && typeof error === 'object') {
        const { message } = error as Record<string, unknown>;
        if (typeof message === 'string' && message.trim()) return message.trim();
    }
    return typeof rootMessage === 'string' && rootMessage.trim() ? rootMessage.trim() : undefined;
}

// 上游错误体由上游（可被用户配置）决定：不设上限时一个恶意的错误响应
// 就能把整段响应读进内存并写进日志。
export const MAX_UPSTREAM_ERROR_BODY_BYTES = 8 * 1024;

async function readCappedResponseText(response: Response): Promise<string> {
    const body = response.body;
    if (!body) return '';
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < MAX_UPSTREAM_ERROR_BODY_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const remaining = MAX_UPSTREAM_ERROR_BODY_BYTES - total;
            const piece = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            chunks.push(piece);
            total += piece.byteLength;
            if (piece.byteLength < value.byteLength) break;
        }
    } finally {
        // 读到上限后主动取消，剩下的响应体不再下载。
        await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function readResponseError(response: Response): Promise<ImagesApiStreamError> {
    const { status } = response;
    const contentType = response.headers.get('content-type') || '';
    const text = await readCappedResponseText(response);
    let message = text.trim();
    if (contentType.includes('application/json') && text.trim()) {
        try {
            message = readErrorMessage(JSON.parse(text)) || message;
        } catch {
            // Keep the raw text when an upstream mislabeled a non-JSON error.
        }
    }
    return new ImagesApiStreamError(message || `Images API stream request failed with HTTP ${status}.`, status);
}

function parseSseDataPayload(raw: string): unknown | undefined {
    const normalized = raw.trim();
    if (!normalized || normalized === '[DONE]') return undefined;
    return JSON.parse(normalized);
}

async function* readEventStream(response: Response, cleanup: () => void): AsyncIterable<unknown> {
    if (!response.body) {
        cleanup();
        return;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += value;
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() || '';
            for (const part of parts) {
                const payload = readSseChunk(part);
                if (payload !== undefined) yield payload;
            }
        }
        const payload = readSseChunk(buffer);
        if (payload !== undefined) yield payload;
    } finally {
        try {
            await reader.cancel();
        } catch {
            // The reader may already be closed after a normal stream completion.
        }
        reader.releaseLock();
        cleanup();
    }
}

function readSseChunk(chunk: string): unknown | undefined {
    if (!chunk.trim()) return undefined;
    const dataLines = chunk
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trimStart());
    if (dataLines.length === 0) return undefined;
    return parseSseDataPayload(dataLines.join('\n'));
}

export async function createImagesApiGenerateStream(input: ImagesApiStreamInput): Promise<AsyncIterable<unknown>> {
    const { abortSignal, apiBaseUrl, apiKey, idempotencyKey, params, upstreamHeaders, upstreamProxyUrl } = input;
    const abortContext = createAbortContext({ abortSignal, timeoutMs: input.timeoutMs });
    let response: Response;
    try {
        response = await fetchOpenAIUpstream(
            buildImagesGenerateUrl(apiBaseUrl),
            {
                method: 'POST',
                headers: mergeUpstreamHeadersWithFixed(upstreamHeaders, {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream, application/json',
                    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
                }),
                signal: abortContext.signal,
                body: JSON.stringify(params)
            },
            upstreamProxyUrl,
            undefined,
            {
                baseURL: apiBaseUrl,
                allowedPlainHttpBaseUrls: readPlainHttpApiBaseUrlAllowlist(
                    process.env.OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS
                )
            }
        );
    } catch (error) {
        abortContext.cleanup();
        if (abortContext.timedOut()) throw new ImagesApiStreamTimeoutError();
        throw error;
    }
    if (!response.ok) {
        try {
            throw await readResponseError(response);
        } catch (error) {
            // 读非 2xx 错误体时内部超时也会触发 AbortError：不能把它当用户取消，
            // 否则生成调用会跳过同步回退、最终返回 499（客户端其实没取消）。
            if (abortContext.timedOut()) throw new ImagesApiStreamTimeoutError();
            throw error;
        } finally {
            abortContext.cleanup();
        }
    }
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream')) {
        return tagUpstreamTimeout(readEventStream(response, abortContext.cleanup), abortContext);
    }
    try {
        const body = await response.json();
        return (async function* imagesJsonAsFinalEvent() {
            yield body;
        })();
    } catch (error) {
        if (abortContext.timedOut()) throw new ImagesApiStreamTimeoutError();
        throw error;
    } finally {
        abortContext.cleanup();
    }
}
