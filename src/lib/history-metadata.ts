import { formatBatchPromptHistory, readBatchPromptLines } from './batch-prompts';
import { calculateApiCost, isGptImage2Model, type CostDetails, type GptImageModel } from './cost-utils';
import { getPresetDimensions, isProviderDefinedCustomModel, validatePositiveIntegerImageSize } from './size-utils';
import type { ApiImageResponseItem } from './streaming-batch';
import type { ActualCostDetails } from './upstream-cost/resolve';
import type { EditingFormData } from '@/components/editing-form';
import type { GenerationFormData } from '@/components/generation-form';

export type HistoryImage = {
    filename: string;
    clientRequestId?: string;
};

export type ResultFeedbackValue = 'usable' | 'needs_revision';

export type ResultFeedback = {
    value: ResultFeedbackValue;
    updatedAt: number;
    note?: string;
};

export const RESULT_FEEDBACK_NOTE_MAX_LENGTH = 500;

export type HistoryMetadata = {
    id?: string;
    timestamp: number;
    images: HistoryImage[];
    status?: 'completed' | 'failed';
    failureMessage?: string;
    storageModeUsed?: 'fs' | 'indexeddb';
    durationMs: number;
    quality: GenerationFormData['quality'];
    background: GenerationFormData['background'];
    moderation: GenerationFormData['moderation'];
    prompt: string;
    mode: 'generate' | 'edit';
    costDetails: CostDetails | null;
    actualCostDetails?: ActualCostDetails;
    output_format?: GenerationFormData['output_format'];
    model?: GptImageModel;
    size?: string;
    image_backend?: GenerationFormData['image_backend'];
    streaming_strategy?: GenerationFormData['streaming_strategy'];
    responsesModel?: string;
    thinking?: GenerationFormData['thinking'];
    promptOptimization?: GenerationFormData['promptOptimization'];
    forceWeb?: boolean;
    enableParallelBatch?: boolean;
    clientRequestIds?: string[];
    resultFeedback?: ResultFeedback;
};

export type RequestMode = HistoryMetadata['mode'];

export function createHistoryEntryId(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return `history-${globalThis.crypto.randomUUID()}`;
    }
    return `history-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function getHistoryEntryId(
    item: Pick<HistoryMetadata, 'id' | 'timestamp' | 'images' | 'mode' | 'prompt' | 'clientRequestIds'>
): string {
    if (typeof item.id === 'string' && item.id.trim().length > 0) return item.id.trim();
    return `legacy-${encodeURIComponent(
        JSON.stringify({
            timestamp: item.timestamp,
            mode: item.mode,
            prompt: item.prompt,
            images: item.images.map((image) => [image.filename, image.clientRequestId ?? '']),
            clientRequestIds: item.clientRequestIds ?? []
        })
    )}`;
}

export function isSameHistoryEntry(left: HistoryMetadata, right: HistoryMetadata): boolean {
    return getHistoryEntryId(left) === getHistoryEntryId(right);
}

/**
 * 历史记录存在 localStorage（约 5MB 上限），而单条 prompt 最长 32000 字符。
 * 攒够几百条就会超限，而原来的写入是 try/catch 吞掉异常——用户不会收到
 * 任何提示，最新的记录直接不再保存。
 *
 * 这里按字节预算裁剪：仍然保留最新的条目（列表本来就是新的在前），
 * 只是把装不下的旧记录留在内存里，不再往存储里塞。
 */
export const HISTORY_STORAGE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * IndexedDB 里的历史预算。比 localStorage 时代的 2MB 宽得多，
 * 只作为配额兜底，正常使用不会触发裁剪。
 */
export const HISTORY_INDEXEDDB_MAX_BYTES = 16 * 1024 * 1024;

export function buildHistoryStoragePayload(
    history: HistoryMetadata[],
    maxBytes = HISTORY_STORAGE_MAX_BYTES
): { payload: string; kept: HistoryMetadata[]; keptCount: number; droppedCount: number } {
    const payload = JSON.stringify(history);
    if (payload.length <= maxBytes) {
        return { payload, kept: history, keptCount: history.length, droppedCount: 0 };
    }

    const kept: HistoryMetadata[] = [];
    let size = 2; // "[]"
    for (const item of history) {
        const itemJson = JSON.stringify(item);
        const cost = itemJson.length + (kept.length > 0 ? 1 : 0);
        // 最新的那条哪怕自己就超预算也要保留，否则用户会看不到刚生成的图。
        if (size + cost > maxBytes && kept.length > 0) break;
        kept.push(item);
        size += cost;
    }

    return {
        payload: JSON.stringify(kept),
        kept,
        keptCount: kept.length,
        droppedCount: history.length - kept.length
    };
}

/**
 * 插到内存里的历史同样按字节预算裁剪。
 *
 * 只在写入 localStorage 时裁剪是不够的：界面还留着那些条目，而它们的图会被
 * IndexedDB 的孤儿回收删掉，变成一排打不开的缩略图。内存和存储必须用同一套规则。
 */
export function trimHistoryForStorage(
    history: HistoryMetadata[],
    maxBytes = HISTORY_STORAGE_MAX_BYTES
): HistoryMetadata[] {
    return buildHistoryStoragePayload(history, maxBytes).kept;
}

/**
 * 和 trimHistoryForStorage 一样裁剪，但把「丢了几条」也带出来。
 * 被丢掉的历史对应的图片随后会被当作孤儿清理，所以这件事必须让用户看得见。
 */
export function trimHistoryForStorageWithDrops(
    history: HistoryMetadata[],
    maxBytes = HISTORY_STORAGE_MAX_BYTES
): { kept: HistoryMetadata[]; droppedCount: number } {
    const { kept, droppedCount } = buildHistoryStoragePayload(history, maxBytes);
    return { kept, droppedCount };
}

export function normalizeHistoryEntries(history: HistoryMetadata[]): HistoryMetadata[] {
    const usedIds = new Set<string>();
    return history.map((item) => {
        const existingId = typeof item.id === 'string' ? item.id.trim() : '';
        let id = existingId;
        while (!id || usedIds.has(id)) {
            id = createHistoryEntryId();
        }
        usedIds.add(id);
        return item.id === id ? item : { ...item, id };
    });
}

export function uniqueStrings(values: Array<string | undefined>): string[] {
    return Array.from(
        new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0))
    );
}

export function resolveHistoryImageClientRequestId(item: HistoryMetadata, imageIndex: number): string | undefined {
    const imageRequestId = item.images[imageIndex]?.clientRequestId;
    if (imageRequestId) return imageRequestId;
    if (!item.clientRequestIds || item.clientRequestIds.length === 0) return undefined;
    if (item.clientRequestIds.length === item.images.length) return item.clientRequestIds[imageIndex];
    if (item.images.length === 1) return item.clientRequestIds[0];
    return undefined;
}

export function updateHistoryResultFeedback(input: {
    history: HistoryMetadata[];
    item: HistoryMetadata;
    value: ResultFeedbackValue;
    updatedAt?: number;
    note?: string;
}): HistoryMetadata[] {
    const hasNoteInput = Object.prototype.hasOwnProperty.call(input, 'note');
    const updatedAt = input.updatedAt ?? Date.now();
    return input.history.map((item) => {
        if (!isSameHistoryEntry(item, input.item)) return item;
        const rawNote = hasNoteInput ? input.note : item.resultFeedback?.note;
        const note = normalizeResultFeedbackNote(rawNote);
        return {
            ...item,
            resultFeedback: {
                value: input.value,
                updatedAt,
                ...(note ? { note } : {})
            }
        };
    });
}

function normalizeResultFeedbackNote(note: string | undefined): string | undefined {
    if (note === undefined || note.length === 0) return undefined;
    return note.slice(0, RESULT_FEEDBACK_NOTE_MAX_LENGTH);
}

export function isFailedHistoryItem(item: HistoryMetadata): boolean {
    return item.status === 'failed';
}

export function readHistoryImageCountSelection(count: number): number | null {
    return [1, 2, 4, 8].includes(count) ? count : null;
}

function matchPresetFromAnyModel(rawSize: string): Exclude<GenerationFormData['size'], 'auto' | 'custom'> | null {
    const presets: Array<Exclude<GenerationFormData['size'], 'auto' | 'custom'>> = ['square', 'landscape', 'portrait'];
    const models: GptImageModel[] = [
        'gpt-image-2.6-flare',
        'gpt-image-2.6-sunburst',
        'gpt-image-2.5',
        'gpt-image-2.5-flare',
        'gpt-image-2.5-sunburst',
        'gpt-image-2',
        'gpt-image-2-1k',
        'gpt-image-1.5',
        'gpt-image-1',
        'gpt-image-1-mini'
    ];
    return (
        presets.find((preset) =>
            models.some((candidateModel) => rawSize === getPresetDimensions(preset, candidateModel))
        ) ?? null
    );
}

export function readHistorySizeSelection(
    item: HistoryMetadata,
    model: GptImageModel
): {
    size: GenerationFormData['size'];
    customWidth: number | null;
    customHeight: number | null;
    restored: boolean;
} {
    const rawSize = item.size;
    if (!rawSize || rawSize === 'auto') {
        return { size: 'auto', customWidth: null, customHeight: null, restored: Boolean(rawSize) };
    }

    const presets: Array<Exclude<GenerationFormData['size'], 'auto' | 'custom'>> = ['square', 'landscape', 'portrait'];
    if (isProviderDefinedCustomModel(model)) {
        if (presets.includes(rawSize as (typeof presets)[number])) {
            return { size: rawSize as (typeof presets)[number], customWidth: null, customHeight: null, restored: true };
        }
        const customMatch = /^(\d+)x(\d+)$/.exec(rawSize);
        if (customMatch) {
            const customWidth = Number(customMatch[1]);
            const customHeight = Number(customMatch[2]);
            if (validatePositiveIntegerImageSize(customWidth, customHeight).valid) {
                return {
                    size: 'custom',
                    customWidth,
                    customHeight,
                    restored: true
                };
            }
        }
        return { size: 'auto', customWidth: null, customHeight: null, restored: false };
    }
    const matchedPreset = presets.find(
        (preset) => rawSize === preset || rawSize === getPresetDimensions(preset, model)
    );
    if (matchedPreset) {
        return { size: matchedPreset, customWidth: null, customHeight: null, restored: true };
    }

    const crossModelPreset = matchPresetFromAnyModel(rawSize);
    if (crossModelPreset) {
        return { size: crossModelPreset, customWidth: null, customHeight: null, restored: true };
    }

    const customMatch = /^(\d+)x(\d+)$/.exec(rawSize);
    if (customMatch && isGptImage2Model(model)) {
        const customWidth = Number(customMatch[1]);
        const customHeight = Number(customMatch[2]);
        if (
            Number.isSafeInteger(customWidth) &&
            Number.isSafeInteger(customHeight) &&
            customWidth > 0 &&
            customHeight > 0
        ) {
            return {
                size: 'custom',
                customWidth,
                customHeight,
                restored: true
            };
        }
    }

    return { size: 'auto', customWidth: null, customHeight: null, restored: false };
}

export function buildHistoryGenerationFormData(
    item: HistoryMetadata,
    fallback: GenerationFormData
): GenerationFormData {
    const nextModel = item.model ?? fallback.model;
    const sizeSelection = readHistorySizeSelection(item, nextModel);
    const outputFormat = item.output_format ?? fallback.output_format;

    if (isFailedHistoryItem(item)) {
        const failedBatchPrompts = readBatchPromptLines(item.prompt);
        return {
            ...fallback,
            prompt: failedBatchPrompts[0] ?? item.prompt,
            size: sizeSelection.size,
            customWidth: sizeSelection.customWidth ?? fallback.customWidth,
            customHeight: sizeSelection.customHeight ?? fallback.customHeight,
            quality: item.quality,
            output_format: outputFormat,
            ...(outputFormat === 'jpeg' || outputFormat === 'webp'
                ? { output_compression: fallback.output_compression }
                : {}),
            background: item.background,
            moderation: item.moderation,
            model: nextModel,
            image_backend: item.image_backend ?? 'server-default',
            streaming_strategy: item.streaming_strategy ?? 'server-default',
            responsesModel: item.responsesModel ?? '',
            thinking: item.thinking ?? 'server-default',
            promptOptimization: item.promptOptimization ?? 'server-default',
            forceWeb: item.forceWeb === true,
            enableParallelBatch: item.enableParallelBatch === true,
            batchPrompts: failedBatchPrompts.length > 1 ? failedBatchPrompts : undefined
        };
    }

    const imageCount = readHistoryImageCountSelection(item.images.length);

    return {
        ...fallback,
        prompt: item.prompt,
        n: imageCount ?? fallback.n,
        size: sizeSelection.size,
        customWidth: sizeSelection.customWidth ?? fallback.customWidth,
        customHeight: sizeSelection.customHeight ?? fallback.customHeight,
        quality: item.quality,
        output_format: outputFormat,
        ...(outputFormat === 'jpeg' || outputFormat === 'webp'
            ? { output_compression: fallback.output_compression }
            : {}),
        background: item.background,
        moderation: item.moderation,
        model: nextModel,
        image_backend: item.image_backend ?? 'server-default',
        streaming_strategy: item.streaming_strategy ?? 'server-default',
        responsesModel: item.responsesModel ?? '',
        thinking: item.thinking ?? 'server-default',
        promptOptimization: item.promptOptimization ?? 'server-default',
        forceWeb: item.forceWeb === true,
        enableParallelBatch: item.enableParallelBatch === true,
        batchPrompts: undefined
    };
}

function getRequestModel(formData: GenerationFormData | EditingFormData, requestMode: RequestMode): GptImageModel {
    return requestMode === 'generate' ? (formData as GenerationFormData).model : (formData as EditingFormData).model;
}

function getRequestSize(formData: GenerationFormData | EditingFormData, requestMode: RequestMode): string {
    const currentModel = getRequestModel(formData, requestMode);
    if (formData.size === 'custom') {
        return `${formData.customWidth}x${formData.customHeight}`;
    }
    return getPresetDimensions(formData.size, currentModel) ?? formData.size;
}

function getRequestPrompt(formData: GenerationFormData | EditingFormData, requestMode: RequestMode): string {
    if (requestMode === 'generate') {
        const genData = formData as GenerationFormData;
        return genData.batchPrompts && genData.batchPrompts.length > 0
            ? formatBatchPromptHistory(genData.batchPrompts)
            : genData.prompt;
    }
    return formData.prompt;
}

export function buildCompletedHistoryEntry(input: {
    images: ApiImageResponseItem[];
    usage: unknown;
    actualCost: ActualCostDetails | undefined;
    durationMs: number;
    formData: GenerationFormData | EditingFormData;
    requestMode: RequestMode;
    storageMode: 'fs' | 'indexeddb';
    promptOverride?: string;
}): HistoryMetadata {
    const clientRequestIds = uniqueStrings(input.images.map((img) => img.clientRequestId));
    const currentModel = getRequestModel(input.formData, input.requestMode);
    const costDetails = calculateApiCost(input.usage as Parameters<typeof calculateApiCost>[0], currentModel);
    return {
        id: createHistoryEntryId(),
        timestamp: Date.now(),
        images: input.images.map((img) => ({
            filename: img.filename,
            ...(img.clientRequestId ? { clientRequestId: img.clientRequestId } : {})
        })),
        storageModeUsed: input.storageMode,
        durationMs: input.durationMs,
        quality: input.formData.quality,
        background: input.requestMode === 'generate' ? (input.formData as GenerationFormData).background : 'auto',
        moderation: input.formData.moderation,
        output_format: input.formData.output_format,
        prompt: input.promptOverride ?? getRequestPrompt(input.formData, input.requestMode),
        mode: input.requestMode,
        costDetails,
        ...(input.actualCost
            ? {
                  actualCostDetails: {
                      ...input.actualCost,
                      ...(costDetails ? { estimatedUsd: costDetails.estimated_cost_usd } : {})
                  }
              }
            : {}),
        model: currentModel,
        size: getRequestSize(input.formData, input.requestMode),
        image_backend: input.formData.image_backend,
        streaming_strategy: input.formData.streaming_strategy,
        responsesModel: input.formData.responsesModel,
        thinking: input.formData.thinking,
        promptOptimization: input.formData.promptOptimization,
        forceWeb: input.formData.forceWeb === true,
        enableParallelBatch: input.formData.enableParallelBatch === true,
        ...(clientRequestIds.length > 0 ? { clientRequestIds } : {})
    };
}

export function buildFailedHistoryEntry(input: {
    message: string;
    durationMs: number;
    formData: GenerationFormData | EditingFormData;
    requestMode: RequestMode;
    storageMode: 'fs' | 'indexeddb';
}): HistoryMetadata {
    return {
        id: createHistoryEntryId(),
        timestamp: Date.now(),
        images: [],
        status: 'failed',
        failureMessage: input.message,
        storageModeUsed: input.storageMode,
        durationMs: input.durationMs,
        quality: input.formData.quality,
        background: input.requestMode === 'generate' ? (input.formData as GenerationFormData).background : 'auto',
        moderation: input.formData.moderation,
        output_format: input.formData.output_format,
        prompt: getRequestPrompt(input.formData, input.requestMode),
        mode: input.requestMode,
        costDetails: null,
        model: getRequestModel(input.formData, input.requestMode),
        size: getRequestSize(input.formData, input.requestMode),
        image_backend: input.formData.image_backend,
        streaming_strategy: input.formData.streaming_strategy,
        responsesModel: input.formData.responsesModel,
        thinking: input.formData.thinking,
        promptOptimization: input.formData.promptOptimization,
        forceWeb: input.formData.forceWeb === true,
        enableParallelBatch: input.formData.enableParallelBatch === true
    };
}
