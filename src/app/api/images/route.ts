import { classifyApiErrorCode } from '@/lib/api-error-guidance';
import { redactErrorText } from '@/lib/api-error-response';
import { appLogger } from '@/lib/app-logger';
import { clearAuthAttempts, enforceAuthAttemptLimit, recordAuthFailure } from '@/lib/auth-attempt-limit';
import { readBoundedFormData } from '@/lib/bounded-form-data';
import { ChannelCapacityLease, ChannelCapacityQueueError } from '@/lib/channel-capacity-queue';
import {
    getEffectiveChannelRequestModes,
    isStreamingChannelRequestMode,
    resolveChannelRequestMode,
    type ChannelRequestMode
} from '@/lib/channel-request-mode';
import {
    isChannelCredentialRequestModeHealthy,
    isModelUnavailableForAllCredentials,
    type ChannelCredential,
    resolveEffectiveCredential
} from '@/lib/channel-router';
import { resetConfigWarningsForTests, shown, warnConfigOnce } from '@/lib/config-warning';
import { enforceGenerationRateLimit } from '@/lib/generation-rate-limit';
import { MAX_IMAGE_MULTIPART_BODY_BYTES } from '@/lib/image-request-limits';
import {
    RequestValidationError,
    assertSafeApiOverride,
    readCount,
    readBackground,
    readImageFiles,
    readMaskFile,
    readMode,
    readModel,
    readPlainHttpApiBaseUrlAllowlist,
    readRequiredText,
    readSize,
    readStorageMode,
    validateApiBaseUrl
} from '@/lib/image-request-utils';
import type { ImageMode } from '@/lib/image-request-utils';
import { handleEditImageMode, handleGenerateImageMode } from '@/lib/image-route-mode-handlers';
import {
    assertResponsesImageBackendAllowed,
    attachAccessCookie,
    describeInvalidImagesResponse,
    ensureOutputDirExists,
    inspectInvalidImagesResponse,
    inspectUpstreamError,
    readClientRequestId,
    reportServerCredentialFailure,
    resolveRequestActualCostSafely,
    type AccessCookie,
    type RequestLogContext,
    type UpstreamResponseDiagnostics
} from '@/lib/image-route-support';
import { readRetryAfterSecondsHeader } from '@/lib/image-service';
import {
    ImageDimensionMismatchError,
    InvalidOpenAiImagesResponseError,
    MissingOpenAiImageDataError,
    persistedImageToLegacyResponse,
    persistOpenAiImages
} from '@/lib/image-service';
import {
    clampIntegerToRange,
    getImageBackendCompatibility,
    isIntegerWithinRange,
    mergeUpstreamHeadersWithFixed,
    readImageUpstreamProfile,
    type PartialImagesCount
} from '@/lib/image-upstream-profile';
import {
    readImageGenerationBackend,
    readImageStreamMode,
    readImageStreamingStrategy,
    resolveImageStreamEnabled,
    type ImageGenerationBackend,
    type ImageStreamMode,
    type ImageStreamingStrategy
} from '@/lib/image-upstream-strategy';
import { createLogThrottle } from '@/lib/log-throttle';
import { createOpenAIImageClientOptions } from '@/lib/openai-image-transport';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { rejectOversizedRequestBody } from '@/lib/request-body-limit';
import {
    RequestRateWindow,
    readTrustedProxyHops,
    resolveClientKey,
    resolveWriteGlobalBucketMax
} from '@/lib/request-rate-limit';
import { isCrossSiteRequest } from '@/lib/same-origin-guard';
import { getServerChannelState } from '@/lib/server-channel-router';
import { buildAccessCookie, readAffinityKey, verifyPasswordHash } from '@/lib/server-runtime';
import { isAbortLikeStreamError } from '@/lib/streaming-availability';
import type { StreamingAvailabilityKey, StreamingOperation } from '@/lib/streaming-availability';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import OpenAI from 'openai';

type StreamResolutionInput = {
    streamMode: ImageStreamMode;
    imageBackend: ImageGenerationBackend;
    streamingStrategy: ImageStreamingStrategy;
    operation: StreamingOperation;
    selectedCredential?: ChannelCredential;
    sourceId?: string;
    forceNonStream?: boolean;
};

type StreamResolution = {
    availabilityKey: StreamingAvailabilityKey;
    streamEnabled: boolean;
    streamFallbackEnabled: boolean;
    streamingMarkedUnavailable: boolean;
};

type ChannelRequestModePlan = {
    preferred: ChannelRequestMode;
    fallback?: ChannelRequestMode;
    candidates: readonly ChannelRequestMode[];
};

type PageChannelSelection = {
    selectedCredential?: ChannelCredential;
    requestMode: ChannelRequestMode;
    forcedNonStream: boolean;
    fallbackApplied: boolean;
};

function readErrorStatus(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    if ('status' in error && typeof error.status === 'number') return error.status;
    if ('statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
    return undefined;
}

function readErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    if ('code' in error && typeof error.code === 'string') return error.code;
    if ('error' in error && typeof error.error === 'object' && error.error !== null) {
        const nested = error.error as Record<string, unknown>;
        return typeof nested.code === 'string' ? nested.code : undefined;
    }
    return undefined;
}

function toPartialImagesCount(value: number): PartialImagesCount {
    if (value === 0 || value === 1 || value === 2 || value === 3 || value === 4) return value;
    throw new RequestValidationError('partial_images 必须在 0 到 4 之间。');
}

function readOptionalPositiveCount(formData: FormData, field: string): number | undefined {
    const value = formData.get(field);
    if (value === null) return undefined;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        throw new RequestValidationError(`${field} 必须是整数。`);
    }
    const count = Number(value);
    if (!Number.isSafeInteger(count) || count < 1) {
        throw new RequestValidationError(`${field} 必须是正整数。`);
    }
    return count;
}

function readOptionalInteger(formData: FormData, field: string): number | undefined {
    const value = formData.get(field);
    if (value === null) return undefined;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        throw new RequestValidationError(`${field} 必须是整数。`);
    }
    const count = Number(value);
    if (!Number.isSafeInteger(count)) {
        throw new RequestValidationError(`${field} 必须是整数。`);
    }
    return count;
}

function readOptionalPartialImages(formData: FormData): number | undefined {
    const value = readOptionalInteger(formData, 'partial_images');
    return value === undefined ? undefined : toPartialImagesCount(value);
}

function isPageCredentialEligible(input: {
    credential: ChannelCredential;
    requestMode?: ChannelRequestMode;
    mode: ImageMode;
    imageBackend: ImageGenerationBackend;
    formData: FormData;
    model: ReturnType<typeof readModel>;
    forceRequest: boolean;
    streamMode: ImageStreamMode;
    streamingStrategy: ImageStreamingStrategy;
    requestedImageCount?: number;
    requestedPartialImages?: number;
}): boolean {
    if (!input.requestMode) return true;
    if (
        input.credential.models !== undefined &&
        input.credential.models.length > 0 &&
        !input.credential.models.includes(input.model)
    ) {
        return false;
    }
    if (
        input.streamMode === 'auto' &&
        isStreamingChannelRequestMode(input.requestMode) &&
        getServerChannelState().streamingAvailability.isUnavailable({
            channelId: input.credential.channelId,
            imageBackend: input.imageBackend,
            streamingStrategy: input.streamingStrategy,
            operation: input.mode
        })
    ) {
        return false;
    }
    const upstreamProfile =
        input.credential.providerProfile ||
        readImageUpstreamProfile({
            explicitProfile: input.credential.upstreamProfile,
            channelId: input.credential.channelId,
            baseUrl: input.credential.baseUrl
        });
    const validatePartialImages = isStreamingChannelRequestMode(input.requestMode);
    const compatibility = getImageBackendCompatibility(upstreamProfile, input.mode, input.imageBackend, undefined, {
        validatePartialImages
    });
    const imageCountRange = compatibility.imageCountRange;
    if (!compatibility.compatible || !imageCountRange) return false;
    if (input.requestedImageCount !== undefined && !isIntegerWithinRange(input.requestedImageCount, imageCountRange)) {
        return false;
    }
    if (validatePartialImages) {
        const partialImagesRange = compatibility.partialImagesRange;
        if (
            !partialImagesRange ||
            (input.requestedPartialImages !== undefined &&
                !isIntegerWithinRange(input.requestedPartialImages, partialImagesRange))
        ) {
            return false;
        }
    }
    try {
        if (input.mode === 'generate') {
            readBackground(input.formData, input.model, upstreamProfile, { forceRequest: input.forceRequest });
            readSize(input.formData, 'size', '1024x1024', input.model, upstreamProfile, {
                forceRequest: input.forceRequest
            });
        } else {
            readSize(input.formData, 'size', 'auto', input.model, upstreamProfile, {
                forceRequest: input.forceRequest
            });
            readImageFiles(input.formData, upstreamProfile);
            readMaskFile(input.formData, upstreamProfile);
        }
        return true;
    } catch (error) {
        if (error instanceof RequestValidationError) return false;
        throw error;
    }
}

function validatePageInputAgainstConfiguredProfiles(input: {
    credentials: readonly ChannelCredential[];
    formData: FormData;
    mode: ImageMode;
    imageBackend: ImageGenerationBackend;
    model: ReturnType<typeof readModel>;
    forceRequest: boolean;
    requestedImageCount?: number;
    requestedPartialImages?: number;
    requestModes: readonly ChannelRequestMode[];
}): void {
    let firstValidationError: RequestValidationError | undefined;
    let hasHealthyRequestMode = false;
    const router = getServerChannelState().router;
    for (const credential of input.credentials) {
        if (credential.models !== undefined && credential.models.length > 0 && !credential.models.includes(input.model))
            continue;
        const profile =
            credential.providerProfile ||
            readImageUpstreamProfile({
                explicitProfile: credential.upstreamProfile,
                channelId: credential.channelId,
                baseUrl: credential.baseUrl
            });
        const requestModes = input.requestModes.filter((requestMode) =>
            getEffectiveChannelRequestModes(credential).includes(requestMode)
        );
        if (requestModes.length === 0) continue;
        for (const requestMode of requestModes) {
            if (!isChannelCredentialRequestModeHealthy(router, credential, requestMode)) continue;
            hasHealthyRequestMode = true;
            try {
                const validatePartialImages = isStreamingChannelRequestMode(requestMode);
                const compatibility = getImageBackendCompatibility(profile, input.mode, input.imageBackend, undefined, {
                    validatePartialImages
                });
                const imageCountRange = compatibility.imageCountRange;
                if (!compatibility.compatible || !imageCountRange) {
                    throw new RequestValidationError(
                        compatibility.errors.map((error) => error.message).join(' ') ||
                            '当前图片后端没有可用的图片数量约束。',
                        422
                    );
                }
                if (
                    input.requestedImageCount !== undefined &&
                    !isIntegerWithinRange(input.requestedImageCount, imageCountRange)
                ) {
                    throw new RequestValidationError(
                        imageCountRange.allowedValues
                            ? `n 必须是以下值之一：${imageCountRange.allowedValues.join(', ')}。`
                            : `n 必须在 ${imageCountRange.min} 到 ${imageCountRange.max} 之间。`,
                        422
                    );
                }
                if (validatePartialImages) {
                    const partialImagesRange = compatibility.partialImagesRange;
                    if (
                        !partialImagesRange ||
                        (input.requestedPartialImages !== undefined &&
                            !isIntegerWithinRange(input.requestedPartialImages, partialImagesRange))
                    ) {
                        throw new RequestValidationError(
                            partialImagesRange
                                ? partialImagesRange.allowedValues
                                    ? `partial_images 必须是以下值之一：${partialImagesRange.allowedValues.join(', ')}。`
                                    : `partial_images 必须在 ${partialImagesRange.min} 到 ${partialImagesRange.max} 之间。`
                                : '当前图片后端没有可用的 partial_images 约束。',
                            422
                        );
                    }
                }
                if (input.mode === 'generate') {
                    readBackground(input.formData, input.model, profile, { forceRequest: input.forceRequest });
                    readSize(input.formData, 'size', '1024x1024', input.model, profile, {
                        forceRequest: input.forceRequest
                    });
                } else {
                    readSize(input.formData, 'size', 'auto', input.model, profile, {
                        forceRequest: input.forceRequest
                    });
                    readImageFiles(input.formData, profile);
                    readMaskFile(input.formData, profile);
                }
                return;
            } catch (error) {
                if (!(error instanceof RequestValidationError)) throw error;
                firstValidationError ??= error;
            }
        }
    }
    if (hasHealthyRequestMode && firstValidationError) throw firstValidationError;
}

function createAvailabilityKey(input: StreamResolutionInput): StreamingAvailabilityKey {
    return {
        channelId: input.selectedCredential?.channelId,
        sourceId: input.selectedCredential ? undefined : input.sourceId,
        imageBackend: input.imageBackend,
        streamingStrategy: input.streamingStrategy,
        operation: input.operation
    };
}

function createAvailabilitySourceId(input: {
    selectedCredential?: ChannelCredential;
    baseUrl?: string;
}): string | undefined {
    if (input.selectedCredential) return undefined;
    const normalized = normalizeAvailabilityBaseUrl(input.baseUrl);
    const digest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
    return `upstream:${digest}`;
}

function normalizeAvailabilityBaseUrl(baseUrl: string | undefined): string {
    const rawValue = baseUrl && baseUrl.trim() ? baseUrl.trim() : 'https://api.openai.com/v1';
    try {
        const parsed = new URL(rawValue);
        const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
        return `${parsed.protocol}//${parsed.host}${pathname}`.toLowerCase();
    } catch {
        return 'invalid-upstream';
    }
}

function resolvePageStream(input: StreamResolutionInput): StreamResolution {
    const availabilityKey = createAvailabilityKey(input);
    const streamingAvailability = getServerChannelState().streamingAvailability;
    if (input.forceNonStream) {
        return {
            availabilityKey,
            streamEnabled: false,
            streamFallbackEnabled: false,
            streamingMarkedUnavailable: streamingAvailability.isUnavailable(availabilityKey)
        };
    }
    if (input.streamMode === 'non_stream') {
        return {
            availabilityKey,
            streamEnabled: false,
            streamFallbackEnabled: false,
            streamingMarkedUnavailable: streamingAvailability.isUnavailable(availabilityKey)
        };
    }

    if (input.streamMode === 'auto' && input.streamingStrategy === 'off') {
        return {
            availabilityKey,
            streamEnabled: false,
            streamFallbackEnabled: false,
            streamingMarkedUnavailable: streamingAvailability.isUnavailable(availabilityKey)
        };
    }

    if (input.streamMode === 'auto' && streamingAvailability.isUnavailable(availabilityKey)) {
        return {
            availabilityKey,
            streamEnabled: false,
            streamFallbackEnabled: false,
            streamingMarkedUnavailable: true
        };
    }

    return {
        availabilityKey,
        streamEnabled: resolveImageStreamEnabled({
            imageBackend: input.imageBackend,
            requestedStream: true,
            streamingStrategy: input.streamingStrategy
        }),
        streamFallbackEnabled: input.streamMode === 'auto',
        streamingMarkedUnavailable: false
    };
}

function resolvePageChannelRequestModePlan(input: {
    streamMode: ImageStreamMode;
    imageBackend: ImageGenerationBackend;
    streamingStrategy: ImageStreamingStrategy;
}): ChannelRequestModePlan {
    if (input.streamMode === 'non_stream') {
        const preferred = resolveChannelRequestMode({ imageBackend: input.imageBackend, streamEnabled: false });
        return {
            preferred,
            candidates: [preferred]
        };
    }
    if (input.streamMode === 'auto' && input.streamingStrategy === 'off') {
        const preferred = resolveChannelRequestMode({ imageBackend: input.imageBackend, streamEnabled: false });
        return {
            preferred,
            candidates: [preferred]
        };
    }
    const preferred = resolveChannelRequestMode({
        imageBackend: input.imageBackend,
        streamEnabled: resolveImageStreamEnabled({
            imageBackend: input.imageBackend,
            requestedStream: true,
            streamingStrategy: input.streamingStrategy
        })
    });
    if (input.streamMode !== 'auto' || !isStreamingChannelRequestMode(preferred)) {
        return { preferred, candidates: [preferred] };
    }
    if (input.streamingStrategy !== 'auto') {
        return { preferred, candidates: [preferred] };
    }
    const fallback = resolveChannelRequestMode({ imageBackend: input.imageBackend, streamEnabled: false });
    return {
        preferred: fallback,
        fallback: preferred,
        candidates: [fallback, preferred]
    };
}

function selectPageServerCredential(input: {
    router: NonNullable<ReturnType<typeof getServerChannelState>['router']>;
    affinityKey: string;
    plan: ChannelRequestModePlan;
    isEligible?: (credential: ChannelCredential, requestMode?: ChannelRequestMode) => boolean;
}): PageChannelSelection {
    if (input.plan.candidates.length > 1) {
        const selection = input.router.selectWithRequestModes({
            affinityKey: input.affinityKey,
            requestModes: input.plan.candidates,
            isEligible: input.isEligible
        });
        return {
            selectedCredential: selection.credential,
            requestMode: selection.requestMode,
            forcedNonStream: !isStreamingChannelRequestMode(selection.requestMode),
            fallbackApplied: selection.requestMode !== selection.preferredRequestMode
        };
    }
    try {
        return {
            selectedCredential: input.router.select({
                affinityKey: input.affinityKey,
                requestMode: input.plan.preferred,
                isEligible: input.isEligible
            }),
            requestMode: input.plan.preferred,
            forcedNonStream: !isStreamingChannelRequestMode(input.plan.preferred),
            fallbackApplied: false
        };
    } catch (error) {
        if (!input.plan.fallback || !(error instanceof RequestValidationError)) {
            throw error;
        }
        return {
            selectedCredential: input.router.select({
                affinityKey: input.affinityKey,
                requestMode: input.plan.fallback,
                isEligible: input.isEligible
            }),
            requestMode: input.plan.fallback,
            forcedNonStream: true,
            fallbackApplied: true
        };
    }
}

function markStreamingUnavailable(input: {
    key: StreamingAvailabilityKey;
    error?: unknown;
    reason: string;
    status?: number;
    abortSignal?: AbortSignal;
}) {
    // 用户取消 / 客户端断开不是渠道缺陷，不该把渠道的流式能力停掉。
    if (isAbortLikeStreamError(input.error, input.abortSignal)) return;
    const status = input.status ?? readErrorStatus(input.error);
    getServerChannelState().streamingAvailability.markUnavailable({
        ...input.key,
        reason: input.reason,
        ...(status !== undefined ? { status } : {}),
        ...(readErrorCode(input.error) ? { code: readErrorCode(input.error) } : {})
    });
}

function appendChannelQueueHeaders(response: Response, lease: ChannelCapacityLease | undefined): Response {
    if (!lease) return response;
    const headers = new Headers(response.headers);
    headers.set('X-Channel-Queue-Wait-Ms', String(lease.waitMs));
    headers.set('X-Channel-Queue-Queued', lease.queued ? 'true' : 'false');
    headers.set('X-Channel-Queue-Capacity', String(lease.capacity));
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}

/** 从上游错误的 Retry-After 头（秒数或 HTTP 日期）读等待时间。 */
function readRetryAfterSecondsFromError(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const headers = 'headers' in error ? (error as { headers?: unknown }).headers : undefined;
    let raw: string | null | undefined;
    if (headers instanceof Headers) {
        raw = headers.get('retry-after');
    } else if (
        typeof headers === 'object' &&
        headers !== null &&
        'get' in headers &&
        typeof (headers as { get?: unknown }).get === 'function'
    ) {
        raw = (headers as { get: (name: string) => string | null }).get('retry-after');
    }
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const seconds = readRetryAfterSecondsHeader(trimmed);
    if (seconds !== undefined) return seconds;
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
        const diff = Math.ceil((dateMs - Date.now()) / 1000);
        return diff > 0 ? diff : undefined;
    }
    return undefined;
}

/** abort 在不同 SDK 里名字不一样，统一在这里认。 */
function isAbortLikeRequestError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false;
    const name = 'name' in error ? error.name : undefined;
    if (name === 'AbortError' || name === 'APIUserAbortError' || name === 'CanceledError') return true;
    const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
    return /\brequest was aborted\b/i.test(message);
}

function releaseChannelLeaseAfterResponse(response: Response, lease: ChannelCapacityLease): Response {
    if (!response.body) {
        const responseWithHeaders = appendChannelQueueHeaders(response, lease);
        lease.release();
        return responseWithHeaders;
    }

    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const result = await reader.read();
                if (result.done) {
                    lease.release();
                    controller.close();
                    return;
                }
                controller.enqueue(result.value);
            } catch (error) {
                lease.release();
                controller.error(error);
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } finally {
                lease.release();
            }
        }
    });
    return appendChannelQueueHeaders(
        new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers
        }),
        lease
    );
}

function reportPersistDiagnosticsFailure(input: {
    credential?: ChannelCredential;
    diagnostics: UpstreamResponseDiagnostics;
    requestMode?: ChannelRequestMode;
    model?: string;
}) {
    if (input.diagnostics.category !== 'responses_disabled') return;
    reportServerCredentialFailure(
        input.credential,
        {
            status: 403,
            error: { message: 'Image generation is not enabled for this group' }
        },
        input.requestMode,
        input.model
    );
}

function readBooleanAlias(formData: FormData, ...fields: string[]): boolean | undefined {
    for (const field of fields) {
        const value = formData.get(field);
        if (value === null || value === '') continue;
        if (typeof value !== 'string') {
            throw new RequestValidationError(`${field} 必须是 true 或 false。`);
        }
        if (value === 'true') return true;
        if (value === 'false') return false;
        throw new RequestValidationError(`${field} 必须是 true 或 false。`);
    }
    return undefined;
}

// 解析前的「上传尝试」双桶：密码在 multipart 正文里，解析前无法验身份，
// 没有密码的正文会白白解析最多 101MB。这个桶不占生成额度，只约束上传频率
//（正常用户每分钟几张图，30 次足够；伪造 XFF 由全局桶兜底）。
let requestLogThrottle = createLogThrottle();

function warnMissingPasswordHash(): void {
    if (!requestLogThrottle.shouldLog('missing-hash')) return;
    appLogger.warn('收到缺少访问码哈希的图片请求，已按未鉴权处理（同类日志每分钟最多一条）。');
}

export const DEFAULT_UPLOAD_ATTEMPT_MAX = 30;

export function readUploadAttemptMax(): number {
    // 空值按「未设置走默认」处理（与其它 VJ_* 变量一致），不能让一个空行静默关掉防线。
    const raw = process.env.VJ_UPLOAD_ATTEMPT_MAX?.trim();
    if (!raw) return DEFAULT_UPLOAD_ATTEMPT_MAX;
    const parsed = Number(raw);
    // 判据与另两个额度旋钮同档：必须是**正整数**。`95f9c78` 之前只挡「非数字/负数」，于是
    // `VJ_UPLOAD_ATTEMPT_MAX=0` 与 `0.5` 会原样落到窗口容量：窗口对 max=0 是每发都超限，
    // 结果所有上传静默 429——一个手滑就把上传接口关死，而且一声不吭。
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
        warnConfigOnce(
            'upload-attempt:invalid',
            `[upload-attempt] 配置 VJ_UPLOAD_ATTEMPT_MAX=${shown(raw)} 不是正整数，按 ${DEFAULT_UPLOAD_ATTEMPT_MAX} 处理`
        );
        return DEFAULT_UPLOAD_ATTEMPT_MAX;
    }
    // 越界往「更宽但仍有界」夹，不按未配回落（回落等于把求宽松的调用方反向收紧），
    // 但不封顶的话 `1e9` 就是「尝试次数不设上限」，这个桶也就名存实亡了。
    if (parsed > 100_000) {
        warnConfigOnce(
            'upload-attempt:cap',
            `[upload-attempt] 配置 VJ_UPLOAD_ATTEMPT_MAX=${shown(raw)} 超出上界 100000，按 100000 处理`
        );
        return 100_000;
    }
    return parsed;
}
export function resolveUploadAttemptGlobalMax(max: number): number {
    // 全局桶仍是「上限 × 10」，但与写/生成侧走同一个封顶函数：来源上限本身允许到
    // 100000（见 readUploadAttemptMax 的夹取），不封顶就是单个全局键在 60 秒窗口里
    // 攒 1,000,000 个时间戳，每一发上传都要 filter 整张数组。封顶从 max = 10000 起生效
    // （10000 -> 100000，10001 仍是 100000，9999 -> 99990），再往上加来源上限只放大来源桶。
    return Math.max(1, resolveWriteGlobalBucketMax(max));
}

const UPLOAD_ATTEMPT_WINDOW_MS = 60_000;
const UPLOAD_ATTEMPT_GLOBAL_KEY = 'upload:__global__';
let uploadAttemptWindow: RequestRateWindow | null = null;
let uploadAttemptGlobalWindow: RequestRateWindow | null = null;
let uploadAttemptWindowMax = -1;

function enforceUploadAttemptLimit(request: Request): NextResponse | null {
    const max = readUploadAttemptMax();
    // max 变了就重建窗口：读取函数每次请求都读 env，窗口不跟会让人以为改配置没用。
    if (uploadAttemptWindowMax !== max) {
        uploadAttemptWindowMax = max;
        uploadAttemptWindow = null;
        uploadAttemptGlobalWindow = null;
    }
    uploadAttemptWindow ??= new RequestRateWindow({
        max: Math.max(1, max),
        windowMs: UPLOAD_ATTEMPT_WINDOW_MS
    });
    uploadAttemptGlobalWindow ??= new RequestRateWindow({
        max: resolveUploadAttemptGlobalMax(max),
        windowMs: UPLOAD_ATTEMPT_WINDOW_MS
    });
    const reject = (retryAfterSeconds: number) =>
        NextResponse.json(
            {
                error: '上传过于频繁，请稍后再试。',
                code: 'rate_limited',
                // 页面只读 body 里的秒数（Retry-After 头不一定被 fetch 读取），两边保持一致。
                retry_after_seconds: retryAfterSeconds
            },
            { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
        );
    // 全局预检：已打满时不扣来源槽；伪造 XFF 每次都是新来源，仍会走到全局扣减。
    // 这里没有「上限为 0 就整条关闭」的退路：readUploadAttemptMax 把 0/负数/小数都判为非法并
    // 回落默认 30（`.env.example` 的 VJ_UPLOAD_ATTEMPT_MAX 段写了 `0` 不是关闭开关），所以 max 恒 ≥ 1。
    const globalPrecheck = uploadAttemptGlobalWindow.wouldExceed(UPLOAD_ATTEMPT_GLOBAL_KEY);
    if (globalPrecheck.blocked) return reject(globalPrecheck.retryAfterSeconds);
    const decision = uploadAttemptWindow.consume(resolveClientKey(request.headers, readTrustedProxyHops()));
    if (!decision.allowed) return reject(decision.retryAfterSeconds);
    const globalDecision = uploadAttemptGlobalWindow.consume(UPLOAD_ATTEMPT_GLOBAL_KEY);
    return globalDecision.allowed ? null : reject(globalDecision.retryAfterSeconds);
}

/** 测试用：丢弃缓存的上传尝试窗口与日志降噪状态，避免用例之间互相压制。 */
export function resetUploadAttemptLimitForTests(): void {
    uploadAttemptWindow = null;
    uploadAttemptGlobalWindow = null;
    uploadAttemptWindowMax = -1;
    requestLogThrottle = createLogThrottle();
    // 去重状态也要跟着清：否则「只告警一次」在用例之间依赖声明顺序。
    resetConfigWarningsForTests();
}

export async function POST(request: NextRequest) {
    let selectedServerCredential: ChannelCredential | undefined;
    let selectedServerRequestMode: ChannelRequestMode | undefined;
    let channelLease: ChannelCapacityLease | undefined;
    let clientRequestId: string | undefined;
    let requestLogContext: RequestLogContext | undefined;
    let accessCookie: AccessCookie | undefined;
    // 只有通过访问码校验的调用方才算可信：未设访问码的部署里，任何人都能
    // 用无效上游地址制造 500，日志必须对它降噪（真实故障仍要留痕，见下方 catch）。
    let authenticatedCaller = false;
    let selectedModel: string | undefined;
    try {
        const serverChannelState = getServerChannelState();
        const serverChannelRouter = serverChannelState.router;
        const contentType = request.headers.get('content-type') || '';
        if (
            !contentType.includes('multipart/form-data') &&
            !contentType.includes('application/x-www-form-urlencoded')
        ) {
            return NextResponse.json({ error: '请求正文无效：必须是 multipart/form-data。' }, { status: 400 });
        }
        // 鉴权/跨站/体积是纯请求头判断，全部前置到 multipart 解析之前：
        // 未授权的超大正文不该先被整份读进内存。
        const oversizedBody = rejectOversizedRequestBody(request, MAX_IMAGE_MULTIPART_BODY_BYTES);
        if (oversizedBody) return oversizedBody;
        const appPassword = process.env.APP_PASSWORD?.trim();
        // 未设访问码时，本机端口对任意网页都是开放的：跨站 multipart 请求
        // 不触发预检，也能把上游额度刷掉。这里至少拦住其它站点的来源。
        if (!appPassword && isCrossSiteRequest(request)) {
            if (requestLogThrottle.shouldLog('cross-site')) {
                appLogger.warn('拒绝跨站来源的图片请求（同类日志每分钟最多一条）。', requestLogContext);
            }
            return NextResponse.json(
                { error: '未授权：不允许跨站来源发起的请求。', code: PAGE_PASSWORD_AUTH_ERROR_CODES.missing },
                { status: 403 }
            );
        }
        // 解析前的上传频率桶：与访问码/生成额度都无关，只防止「无凭据正文」被无限解析。
        const uploadRateLimited = enforceUploadAttemptLimit(request);
        if (uploadRateLimited) return uploadRateLimited;

        let earlyRateLimited: NextResponse | null = null;
        if (appPassword) {
            // 已经超限的客户端直接 429，不进入正文解析。
            const authRateLimited = enforceAuthAttemptLimit(request);
            if (authRateLimited) return authRateLimited;
        } else {
            // 没有访问码时请求方无法先证明身份：把生成限流前置到解析之前，
            // 否则未鉴权客户端可以无限次推送接近上限的正文（每请求有界、聚合无界）。
            earlyRateLimited = enforceGenerationRateLimit(request, 'page');
            if (earlyRateLimited) return earlyRateLimited;
        }

        // 头预检之后还有一层流上计数：chunked 没有 Content-Length，光看头挡不住。
        const boundedForm = await readBoundedFormData(request, MAX_IMAGE_MULTIPART_BODY_BYTES);
        if (!boundedForm.ok) {
            if (boundedForm.reason === 'too_large') {
                return NextResponse.json({ error: '请求正文过大。', code: 'request_too_large' }, { status: 413 });
            }
            return NextResponse.json({ error: '请求正文无效：必须是 multipart/form-data。' }, { status: 400 });
        }
        const formData = boundedForm.value;
        clientRequestId = readClientRequestId(formData);
        const upstreamIdempotencyKey = clientRequestId || crypto.randomUUID();
        requestLogContext = clientRequestId ? { clientRequestId } : undefined;
        const requestApiKey = String(formData.get('apiKey') || '').trim();
        const requestApiBaseUrl = String(formData.get('apiBaseUrl') || '').trim();
        const allowedPlainHttpBaseUrls = readPlainHttpApiBaseUrlAllowlist(
            process.env.OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS
        );
        assertSafeApiOverride(requestApiKey, requestApiBaseUrl, {
            upstreamProxyConfigured: Boolean(process.env.OPENAI_UPSTREAM_PROXY_URL?.trim())
        });
        validateApiBaseUrl(requestApiBaseUrl, { allowedPlainHttpBaseUrls });
        const streamMode = readImageStreamMode(formData, process.env);
        const imageBackend = readImageGenerationBackend(formData, process.env);
        const streamingStrategy = readImageStreamingStrategy(formData, process.env);
        const mode = readMode(formData);
        const model = readModel(formData);
        selectedModel = model;
        const forceRequest = readBooleanAlias(formData, 'force_request', 'forceRequest') === true;
        const requestedImageCount = readOptionalPositiveCount(formData, 'n');
        const requestedPartialImages = readOptionalPartialImages(formData);
        const requestModePlan = resolvePageChannelRequestModePlan({ streamMode, imageBackend, streamingStrategy });
        if (appPassword) {
            // 访问码校验失败要计入登录限流，否则这里会成为无限试码的入口。
            const clientPasswordHash = formData.get('passwordHash');
            if (typeof clientPasswordHash !== 'string' || !clientPasswordHash) {
                // 缺哈希是「没带凭据」而不是「猜错了」：按 warn 记一次，避免攻击者用
                // 无效请求刷满 300 条日志环、挤掉真正的运维日志。
                warnMissingPasswordHash();
                return NextResponse.json(
                    { error: '未授权：缺少访问码哈希。', code: PAGE_PASSWORD_AUTH_ERROR_CODES.missing },
                    { status: 401 }
                );
            }
            if (!verifyPasswordHash(clientPasswordHash, appPassword)) {
                recordAuthFailure(request);
                appLogger.error('访问码哈希无效。', requestLogContext);
                return NextResponse.json(
                    { error: '未授权：访问码无效。', code: PAGE_PASSWORD_AUTH_ERROR_CODES.invalid },
                    { status: 401 }
                );
            }
            clearAuthAttempts(request);
            authenticatedCaller = true;
            accessCookie = buildAccessCookie(appPassword, request.headers);
        }

        // 通过访问码校验之后再计数：未授权的垃圾请求不进计费额度，
        // 否则一个没有码的人就能把同 IP 真正用户挡在门外。
        // 无访问码部署上面已经前置计过一次，这里不再重复计数。
        if (appPassword) {
            const rateLimited = enforceGenerationRateLimit(request, 'page');
            if (rateLimited) return rateLimited;
        }

        if (!requestApiKey && serverChannelRouter) {
            if (isModelUnavailableForAllCredentials(serverChannelState.config.credentials, model)) {
                throw new RequestValidationError(
                    `当前没有支持模型 ${model} 的健康渠道凭证。请调整 OPENAI_CHANNEL_N_MODELS。`,
                    503,
                    undefined,
                    'channel_unavailable'
                );
            }
            validatePageInputAgainstConfiguredProfiles({
                credentials: serverChannelState.config.credentials,
                formData,
                mode,
                imageBackend,
                model,
                forceRequest,
                requestedImageCount,
                requestedPartialImages,
                requestModes: requestModePlan.candidates
            });
        }
        const channelSelection =
            requestApiKey || !serverChannelRouter
                ? {
                      selectedCredential: undefined,
                      requestMode: requestModePlan.preferred,
                      forcedNonStream: !isStreamingChannelRequestMode(requestModePlan.preferred),
                      fallbackApplied: false
                  }
                : selectPageServerCredential({
                      router: serverChannelRouter,
                      affinityKey: readAffinityKey(request.headers),
                      plan: requestModePlan,
                      isEligible: (credential, requestMode) =>
                          isPageCredentialEligible({
                              credential,
                              requestMode,
                              mode,
                              imageBackend,
                              formData,
                              model,
                              forceRequest,
                              streamMode,
                              streamingStrategy,
                              requestedImageCount,
                              requestedPartialImages
                          })
                  });
        selectedServerCredential = channelSelection.selectedCredential;
        selectedServerRequestMode = channelSelection.requestMode;
        const {
            apiKey: effectiveApiKey,
            baseUrl: effectiveApiBaseUrl,
            upstreamProxyUrl: effectiveUpstreamProxyUrl,
            upstreamProfile: effectiveUpstreamProfileId,
            providerProfile,
            upstreamHeaders,
            selectedCredential
        } = resolveEffectiveCredential({
            requestApiKey,
            requestApiBaseUrl,
            legacyBaseUrl: process.env.OPENAI_API_BASE_URL,
            legacyUpstreamProxyUrl: process.env.OPENAI_UPSTREAM_PROXY_URL,
            selectedCredential: selectedServerCredential
        });
        validateApiBaseUrl(effectiveApiBaseUrl || '', { allowedPlainHttpBaseUrls });

        if (!effectiveApiKey) {
            if (requestLogThrottle.shouldLog('missing-api-key')) {
                appLogger.error(
                    '未设置 OPENAI_API_KEY，且请求未提供 API Key（同类日志每分钟最多一条）。',
                    requestLogContext
                );
            }
            return NextResponse.json(
                { error: '请在 API 设置中填写 API Key，或配置 OPENAI_API_KEY 环境变量。' },
                { status: 400 }
            );
        }
        if (selectedCredential) {
            appLogger.info(
                `已选择 API 渠道：${selectedCredential.channelId}，凭证：${selectedCredential.id}，策略：server`,
                {
                    ...requestLogContext,
                    channelRequestMode: channelSelection.requestMode,
                    channelRequestModeFallbackApplied: channelSelection.fallbackApplied
                }
            );
        }

        const openai = new OpenAI(
            createOpenAIImageClientOptions({
                apiKey: effectiveApiKey,
                baseURL: effectiveApiBaseUrl || undefined,
                upstreamProxyUrl: effectiveUpstreamProxyUrl,
                allowedPlainHttpBaseUrls,
                defaultHeaders: mergeUpstreamHeadersWithFixed(upstreamHeaders, {})
            })
        );
        const upstreamProfile =
            providerProfile ||
            readImageUpstreamProfile({
                explicitProfile: effectiveUpstreamProfileId,
                channelId: selectedCredential?.channelId,
                baseUrl: effectiveApiBaseUrl
            });

        const effectiveStorageMode = readStorageMode(process.env);
        appLogger.info(`实际图片存储模式：${effectiveStorageMode}`, requestLogContext);

        if (effectiveStorageMode === 'fs') {
            await ensureOutputDirExists();
        }

        const prompt = readRequiredText(formData, 'prompt');
        const upstreamStartedAtMs = Date.now();

        // 请求数据只进 context（持久化走 JSON.stringify、console 走 util.inspect，都会转义），
        // 不拼进 message：否则 model 里的换行/ANSI 能在终端伪造日志行。
        // 提示词正文不落日志（可能含用户内容），只记长度。
        appLogger.info('开始处理图片请求。', { ...requestLogContext, mode, model });
        appLogger.debug('图片请求参数摘要。', {
            ...requestLogContext,
            mode,
            model,
            promptLength: prompt ? prompt.length : 0
        });

        assertResponsesImageBackendAllowed({ imageBackend, mode });
        const streamResolution = resolvePageStream({
            streamMode,
            imageBackend,
            streamingStrategy,
            operation: mode,
            selectedCredential,
            sourceId: createAvailabilitySourceId({
                selectedCredential,
                baseUrl: effectiveApiBaseUrl
            }),
            forceNonStream: channelSelection.forcedNonStream
        });
        const backendCompatibility = getImageBackendCompatibility(upstreamProfile, mode, imageBackend, undefined, {
            validatePartialImages: streamResolution.streamEnabled
        });
        if (!backendCompatibility.compatible) {
            throw new RequestValidationError(backendCompatibility.errors.map((error) => error.message).join(' '), 422);
        }
        const partialImagesCount = streamResolution.streamEnabled
            ? (() => {
                  const partialImagesRange = backendCompatibility.partialImagesRange;
                  if (!partialImagesRange) {
                      throw new RequestValidationError('当前图片后端没有可用的 partial_images 约束。', 422);
                  }
                  return toPartialImagesCount(
                      readCount(
                          formData,
                          'partial_images',
                          clampIntegerToRange(2, partialImagesRange),
                          partialImagesRange.min,
                          partialImagesRange.max,
                          partialImagesRange
                      )
                  );
              })()
            : toPartialImagesCount(requestedPartialImages ?? 2);
        appLogger.info('图片上游兼容策略。', {
            ...requestLogContext,
            imageBackend,
            streamingStrategy,
            streamMode,
            streamEnabled: streamResolution.streamEnabled,
            streamFallbackEnabled: streamResolution.streamFallbackEnabled,
            streamingMarkedUnavailable: streamResolution.streamingMarkedUnavailable,
            channelRequestMode: channelSelection.requestMode,
            channelRequestModeFallbackApplied: channelSelection.fallbackApplied,
            upstreamProfile: upstreamProfile.id,
            upstreamExtraHeaders: Boolean(upstreamHeaders)
        });

        if (selectedCredential) {
            channelLease = await serverChannelState.channelCapacityQueue.acquire(selectedCredential.id, {
                signal: request.signal
            });
            appLogger.info('渠道凭证并发容量已获取。', {
                ...requestLogContext,
                channelId: selectedCredential.channelId,
                credentialId: selectedCredential.id,
                queued: channelLease.queued,
                waitMs: channelLease.waitMs,
                queueCapacity: channelLease.capacity,
                queuedCount: channelLease.queuedCount
            });
        }

        const modeResult =
            mode === 'generate'
                ? await handleGenerateImageMode({
                      formData,
                      openai,
                      model,
                      prompt,
                      streamEnabled: streamResolution.streamEnabled,
                      partialImagesCount,
                      upstreamProfile,
                      upstreamHeaders,
                      imageBackend,
                      storageMode: effectiveStorageMode,
                      apiBaseUrl: effectiveApiBaseUrl,
                      apiKey: effectiveApiKey,
                      upstreamProxyUrl: effectiveUpstreamProxyUrl,
                      startedAtMs: upstreamStartedAtMs,
                      upstreamIdempotencyKey,
                      clientRequestId,
                      requestLogContext,
                      selectedCredential,
                      channelRequestMode: channelSelection.requestMode,
                      accessCookie,
                      forceRequest,
                      abortSignal: request.signal,
                      streamFallbackEnabled: streamResolution.streamFallbackEnabled,
                      onStreamUnavailable: (error, reason) =>
                          markStreamingUnavailable({
                              key: streamResolution.availabilityKey,
                              error,
                              reason,
                              abortSignal: request.signal
                          }),
                      onStreamingDegraded: (reason) =>
                          markStreamingUnavailable({
                              key: streamResolution.availabilityKey,
                              reason,
                              status: 200
                          })
                  })
                : await handleEditImageMode({
                      formData,
                      openai,
                      model,
                      prompt,
                      streamEnabled: streamResolution.streamEnabled,
                      partialImagesCount,
                      upstreamProfile,
                      upstreamHeaders,
                      imageBackend,
                      storageMode: effectiveStorageMode,
                      apiBaseUrl: effectiveApiBaseUrl,
                      apiKey: effectiveApiKey,
                      upstreamProxyUrl: effectiveUpstreamProxyUrl,
                      startedAtMs: upstreamStartedAtMs,
                      upstreamIdempotencyKey,
                      clientRequestId,
                      requestLogContext,
                      selectedCredential,
                      channelRequestMode: channelSelection.requestMode,
                      accessCookie,
                      forceRequest,
                      abortSignal: request.signal,
                      streamFallbackEnabled: streamResolution.streamFallbackEnabled,
                      onStreamUnavailable: (error, reason) =>
                          markStreamingUnavailable({
                              key: streamResolution.availabilityKey,
                              error,
                              reason,
                              abortSignal: request.signal
                          }),
                      onStreamingDegraded: (reason) =>
                          markStreamingUnavailable({
                              key: streamResolution.availabilityKey,
                              reason,
                              status: 200
                          })
                  });
        if (modeResult instanceof Response) {
            if (!channelLease) return modeResult;
            const response = releaseChannelLeaseAfterResponse(modeResult, channelLease);
            channelLease = undefined;
            return response;
        }
        const { result, outputFormat: responseOutputFormat, targetDimensions: responseTargetDimensions } = modeResult;

        appLogger.info('OpenAI API 调用成功。', requestLogContext);

        try {
            const savedImages = await persistOpenAiImages({
                result,
                outputFormat: responseOutputFormat,
                storageMode: effectiveStorageMode,
                includeBase64: true,
                normalizeOutputFormat: true,
                targetDimensions: responseTargetDimensions,
                apiBaseUrl: effectiveApiBaseUrl,
                apiKey: effectiveApiKey,
                upstreamProxyUrl: effectiveUpstreamProxyUrl,
                upstreamHeaders,
                abortSignal: request.signal
            });
            const savedImagesData = savedImages.map((image) => ({
                ...persistedImageToLegacyResponse(image),
                ...(clientRequestId ? { clientRequestId } : {})
            }));
            const actualCost = await resolveRequestActualCostSafely({
                apiBaseUrl: effectiveApiBaseUrl,
                apiKey: effectiveApiKey,
                upstreamProxyUrl: effectiveUpstreamProxyUrl,
                model,
                startedAtMs: upstreamStartedAtMs,
                expectedImageCount: savedImagesData.length,
                requestLogContext
            });

            appLogger.info(`所有图片已处理。模式：${effectiveStorageMode}`, {
                ...requestLogContext,
                filenames: savedImagesData.map((image) => image.filename)
            });

            const response = attachAccessCookie(
                NextResponse.json({ images: savedImagesData, usage: result.usage, actualCost, clientRequestId }),
                accessCookie
            );
            const responseWithHeaders = appendChannelQueueHeaders(response, channelLease);
            channelLease?.release();
            channelLease = undefined;
            return responseWithHeaders;
        } catch (persistError) {
            if (persistError instanceof ImageDimensionMismatchError) {
                const response = NextResponse.json(
                    {
                        error: persistError.message,
                        code: persistError.code,
                        expected_dimensions: `${persistError.expected.width}x${persistError.expected.height}`,
                        actual_dimensions:
                            persistError.actual.width !== null && persistError.actual.height !== null
                                ? `${persistError.actual.width}x${persistError.actual.height}`
                                : null
                    },
                    { status: persistError.status }
                );
                const responseWithHeaders = appendChannelQueueHeaders(response, channelLease);
                channelLease?.release();
                channelLease = undefined;
                return responseWithHeaders;
            }
            if (persistError instanceof MissingOpenAiImageDataError) {
                const invalidResult = persistError.result;
                const diagnostics = inspectInvalidImagesResponse(invalidResult);
                appLogger.error(`第 ${persistError.index} 个图片数据缺少 b64_json。`, {
                    upstreamDiagnostics: diagnostics,
                    ...requestLogContext
                });
                reportPersistDiagnosticsFailure({
                    credential: selectedCredential,
                    diagnostics,
                    requestMode: selectedServerRequestMode,
                    model
                });
                const response = NextResponse.json(
                    { error: describeInvalidImagesResponse(invalidResult), diagnostics },
                    { status: 502 }
                );
                const responseWithHeaders = appendChannelQueueHeaders(response, channelLease);
                channelLease?.release();
                channelLease = undefined;
                return responseWithHeaders;
            }
            if (!(persistError instanceof InvalidOpenAiImagesResponseError)) {
                throw persistError;
            }
            const invalidResult: unknown = persistError.result;
            const diagnostics = inspectInvalidImagesResponse(invalidResult);
            appLogger.error('OpenAI API 返回的数据无效或为空：', {
                type: typeof invalidResult,
                upstreamDiagnostics: diagnostics,
                ...requestLogContext
            });
            reportPersistDiagnosticsFailure({
                credential: selectedCredential,
                diagnostics,
                requestMode: selectedServerRequestMode,
                model
            });
            const response = NextResponse.json(
                { error: describeInvalidImagesResponse(invalidResult), diagnostics },
                { status: 502 }
            );
            const responseWithHeaders = appendChannelQueueHeaders(response, channelLease);
            channelLease?.release();
            channelLease = undefined;
            return responseWithHeaders;
        }
    } catch (error: unknown) {
        channelLease?.release();
        channelLease = undefined;
        // 用户点「取消」时上游调用会以 abort 结束。这是正常操作，
        // 不是服务端故障：既不该记成 error，也不该拿去判断渠道健康。
        if (request.signal.aborted || isAbortLikeRequestError(error)) {
            appLogger.debug('/api/images 请求已取消。', requestLogContext);
            return NextResponse.json({ error: '请求已取消。', code: 'request_aborted' }, { status: 499 });
        }
        reportServerCredentialFailure(selectedServerCredential, error, selectedServerRequestMode, selectedModel);
        const upstreamDiagnostics = inspectUpstreamError(error);

        let errorMessage = '发生未知错误。';
        let errorCode: string | undefined;
        let status = 500;

        let retryAfterSeconds: number | undefined;
        if (error instanceof RequestValidationError) {
            errorMessage = error.message;
            errorCode = classifyApiErrorCode(readErrorCode(error), errorMessage) || 'validation_error';
            status = error.status;
            const hinted = error.details?.retry_after_seconds;
            if (typeof hinted === 'number' && Number.isFinite(hinted) && hinted > 0) {
                retryAfterSeconds = Math.ceil(hinted);
            }
        } else if (error instanceof Error) {
            errorMessage = redactErrorText(error.message);
            errorCode = classifyApiErrorCode(readErrorCode(error), errorMessage);
            // 上游 429 一般把等待时间放在 Retry-After 头里：SDK 把它挂在 error.headers 上，
            // 以前只认 details.retry_after_seconds，页面侧拿不到秒数。
            retryAfterSeconds = readRetryAfterSecondsFromError(error) ?? retryAfterSeconds;
            const loweredErrorMessage = errorMessage.toLowerCase();
            if (loweredErrorMessage.includes('<!doctype html') || loweredErrorMessage.includes('<html')) {
                errorMessage = describeInvalidImagesResponse(errorMessage);
            }
            if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
                status = error.status;
            }
        } else if (typeof error === 'object' && error !== null) {
            retryAfterSeconds = readRetryAfterSecondsFromError(error) ?? retryAfterSeconds;
            if ('message' in error && typeof error.message === 'string') {
                // 非 Error 对象也要走同一套脱敏，别让上游把密钥/绝对路径带出去。
                errorMessage = redactErrorText(error.message);
            }
            if ('status' in error && typeof error.status === 'number') {
                status = error.status;
            }
            errorCode = classifyApiErrorCode(readErrorCode(error), errorMessage);
        }

        if (upstreamDiagnostics?.category === 'html_response') {
            errorCode = 'upstream_unavailable';
            // A successful or error HTML page is a protocol mismatch at the
            // upstream boundary, not a server-internal failure. Keep the
            // page contract aligned with Agent errors and return 502.
            status = 502;
            errorMessage =
                upstreamDiagnostics.diagnostic_hint ||
                '上游返回了无法解析的 HTML 内容，请确认 API URL 是兼容接口根地址。';
        }

        // 客户端输错参数不是服务端故障。原来一律按 error 记，
        // 日志里全是「缺少 prompt」「mode 无效」，真正的故障反而淹没了。
        const logContext = {
            ...requestLogContext,
            status,
            error: errorMessage,
            ...(upstreamDiagnostics ? { upstreamDiagnostics } : {})
        };
        if (status >= 500) {
            // 已鉴权的调用方出故障要保持逐条可见；未鉴权（含未设访问码的部署）的
            // 500 可能只是拿无效上游地址刷日志，按分钟降噪。
            if (authenticatedCaller || requestLogThrottle.shouldLog('failed-request')) {
                appLogger.error(
                    authenticatedCaller
                        ? '/api/images 处理失败：'
                        : '/api/images 处理失败（未鉴权，同类日志每分钟最多一条）：',
                    logContext
                );
            }
        } else if (requestLogThrottle.shouldLog('rejected-request')) {
            // 参数校验发生在访问码校验之前：未鉴权客户端可以用无效参数把这条
            // 拒绝日志刷满 300 条日志环（上传桶 300/min 正好等于环容量），
            // 所以按分钟降噪；详细信息仍在 context 里，首条不丢。
            appLogger.warn('/api/images 拒绝了请求（同类日志每分钟最多一条）：', logContext);
        }

        return NextResponse.json(
            {
                error: errorMessage,
                ...(errorCode ? { code: errorCode } : {}),
                // 渠道冷却会自己恢复，是可重试的；上游额度耗尽则不是。
                ...(errorCode === 'upstream_quota_exhausted' ? { retryable: false } : {}),
                // 队列错误以错误对象自带的 retryable 为准：超时可重试，客户端主动取消不可重试。
                ...(errorCode === 'channel_unavailable' || String(errorCode ?? '').startsWith('channel_capacity_queue')
                    ? { retryable: error instanceof ChannelCapacityQueueError ? error.retryable : true }
                    : {}),
                // retry_after_seconds 只配对可重试的错误：不可重试的错误给等待头
                // 会让客户端白白等完再重试一次注定失败的请求。
                ...(retryAfterSeconds !== undefined &&
                (errorCode === 'channel_unavailable' ||
                    String(errorCode ?? '').startsWith('channel_capacity_queue') ||
                    errorCode === 'upstream_rate_limited')
                    ? { retry_after_seconds: retryAfterSeconds }
                    : {}),
                ...(upstreamDiagnostics ? { diagnostics: upstreamDiagnostics } : {})
            },
            { status }
        );
    }
}
