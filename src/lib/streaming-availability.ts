import type { ImageGenerationBackend, ImageStreamingStrategy } from './image-upstream-strategy';

export type StreamingOperation = 'generate' | 'edit';

export type StreamingAvailabilityKey = {
    channelId?: string;
    sourceId?: string;
    imageBackend: ImageGenerationBackend;
    streamingStrategy: ImageStreamingStrategy;
    operation: StreamingOperation;
};

export type StreamingAvailabilityMark = StreamingAvailabilityKey & {
    date: string;
    at: number;
    reason: string;
    status?: number;
    code?: string;
};

export type StreamingAvailabilitySummary = {
    reset_date: string;
    mark_count: number;
    active_marks: Array<{
        channel_id: string;
        source_id?: string;
        image_backend: ImageGenerationBackend;
        streaming_strategy: ImageStreamingStrategy;
        operation: StreamingOperation;
        reason: string;
        at: number;
        status?: number;
        code?: string;
    }>;
};

type RegistryOptions = {
    now?: () => Date;
    /** 单条标记的有效期；默认 15 分钟，避免一次抖动把渠道停到当天结束。 */
    markTtlMs?: number;
};

const DEFAULT_MARK_TTL_MS = 15 * 60 * 1000;

const FALLBACK_CHANNEL_ID = 'request-override';

export function createStreamingAvailabilityRegistry(options: RegistryOptions = {}) {
    const now = options.now || (() => new Date());
    const markTtlMs = options.markTtlMs && options.markTtlMs > 0 ? options.markTtlMs : DEFAULT_MARK_TTL_MS;
    let currentDate = readLocalDate(now());
    const marks = new Map<string, StreamingAvailabilityMark>();

    // 跨天清空 + 单条过期清理：一次 5xx 抖动或一次用户取消不该让渠道停到当天结束。
    function resetIfNewDay() {
        const date = now();
        const nextDate = readLocalDate(date);
        if (nextDate !== currentDate) {
            currentDate = nextDate;
            marks.clear();
            return;
        }
        const cutoff = date.getTime() - markTtlMs;
        for (const [key, mark] of marks) {
            if (mark.at <= cutoff) marks.delete(key);
        }
    }

    function buildMarkKey(input: StreamingAvailabilityKey): string {
        return [
            input.channelId || input.sourceId || FALLBACK_CHANNEL_ID,
            input.imageBackend,
            input.streamingStrategy,
            input.operation
        ].join('|');
    }

    return {
        isUnavailable(input: StreamingAvailabilityKey): boolean {
            resetIfNewDay();
            return marks.has(buildMarkKey(input));
        },
        markUnavailable(
            input: StreamingAvailabilityKey & { reason: string; status?: number; code?: string }
        ): StreamingAvailabilityMark {
            resetIfNewDay();
            const mark: StreamingAvailabilityMark = {
                channelId: input.channelId,
                sourceId: input.sourceId,
                imageBackend: input.imageBackend,
                streamingStrategy: input.streamingStrategy,
                operation: input.operation,
                date: currentDate,
                at: now().getTime(),
                reason: input.reason,
                ...(input.status !== undefined ? { status: input.status } : {}),
                ...(input.code !== undefined ? { code: input.code } : {})
            };
            marks.set(buildMarkKey(input), mark);
            return mark;
        },
        summary(): StreamingAvailabilitySummary {
            resetIfNewDay();
            return {
                reset_date: currentDate,
                mark_count: marks.size,
                active_marks: Array.from(marks.values()).map((mark) => ({
                    channel_id: mark.channelId || FALLBACK_CHANNEL_ID,
                    ...(mark.sourceId ? { source_id: mark.sourceId } : {}),
                    image_backend: mark.imageBackend,
                    streaming_strategy: mark.streamingStrategy,
                    operation: mark.operation,
                    reason: mark.reason,
                    at: mark.at,
                    ...(mark.status !== undefined ? { status: mark.status } : {}),
                    ...(mark.code !== undefined ? { code: mark.code } : {})
                }))
            };
        }
    };
}

function readLocalDate(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * 客户端主动取消不该被当成「这个渠道的流式能力坏了」——它既不是渠道的问题，
 * 也会让同进程的其他用户在整个有效期里失去流式进度。
 */
export function isAbortLikeStreamError(error: unknown, abortSignal?: AbortSignal): boolean {
    if (abortSignal?.aborted) return true;
    if (typeof error !== 'object' || error === null) return false;
    const name = 'name' in error ? (error as { name?: unknown }).name : undefined;
    return name === 'AbortError' || name === 'CanceledError';
}
