import { readBoundedFormData } from '@/lib/bounded-form-data';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { rejectOversizedRequestBody } from '@/lib/request-body-limit';
import { isCrossSiteRequest } from '@/lib/same-origin-guard';
import { verifyAccessToken } from '@/lib/server-runtime';
import { shareCreationQuotaExceeded, tryConsumeShareCreationQuota } from '@/lib/share-creation-quota';
import { createImageShare, isAccessCodeDerivationBusy } from '@/lib/share-store';
import { NextRequest, NextResponse } from 'next/server';

const MAX_SHARE_IMAGE_BYTES = 30 * 1024 * 1024;
const MIN_ACCESS_CODE_LENGTH = 8;
const MAX_ACCESS_CODE_LENGTH = 128;
const MAX_SOURCE_FILENAME_LENGTH = 200;
const SOURCE_FILENAME_PATTERN = /^[^\x00-\x1f\x7f\\/]+$/u;

function detectImageMimeType(buffer: Buffer): string | undefined {
    if (
        buffer.length >= 24 &&
        buffer[0] === 0x89 &&
        buffer.toString('ascii', 1, 4) === 'PNG' &&
        buffer.toString('ascii', 12, 16) === 'IHDR'
    ) {
        return 'image/png';
    }
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
        return 'image/jpeg';
    }
    if (
        buffer.length >= 30 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return 'image/webp';
    }
    return undefined;
}

function jsonError(code: string, message: string, status: number, retryAfterSeconds?: number) {
    // 429 带上秒数：页面只读 body 字段（与生成/上传限流同形状）。
    return NextResponse.json(
        retryAfterSeconds === undefined
            ? { error: message, code }
            : { error: message, code, retry_after_seconds: retryAfterSeconds },
        retryAfterSeconds === undefined ? { status } : { status, headers: { 'Retry-After': String(retryAfterSeconds) } }
    );
}

function parseExpiry(value: FormDataEntryValue | null): number | null | undefined {
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
    const minutes = Number(value);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60 * 24 * 30) return undefined;
    return minutes;
}

function resolveShareUrl(request: Request, token: string): string {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    const apiPath = '/api/shares';
    const basePath = pathname.endsWith(apiPath) ? pathname.slice(0, -apiPath.length) : '';
    return `${basePath}/share/${encodeURIComponent(token)}`;
}

function isUploadedImage(value: FormDataEntryValue | null): value is File {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as Blob).arrayBuffer === 'function' &&
        typeof (value as Blob).size === 'number'
    );
}

function parseAccessCode(value: FormDataEntryValue | null): string | undefined | null {
    if (value === null) return undefined;
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.length < MIN_ACCESS_CODE_LENGTH || trimmed.length > MAX_ACCESS_CODE_LENGTH) return null;
    return trimmed;
}

function parseSourceFilename(value: FormDataEntryValue | null, fallback: string): string | null {
    if (value !== null && typeof value !== 'string') return null;
    const candidate = value?.trim() || fallback.trim();
    if (!candidate || candidate.length > MAX_SOURCE_FILENAME_LENGTH || !SOURCE_FILENAME_PATTERN.test(candidate)) {
        return null;
    }
    return candidate;
}

function verifyShareCreator(request: NextRequest) {
    const appPassword = process.env.APP_PASSWORD?.trim();
    if (!appPassword) return undefined;
    const accessToken = request.cookies.get('gptImageAccess')?.value;
    if (verifyAccessToken(accessToken, appPassword)) return undefined;
    const code = accessToken ? PAGE_PASSWORD_AUTH_ERROR_CODES.invalid : PAGE_PASSWORD_AUTH_ERROR_CODES.missing;
    return jsonError(code, '未授权：无效的访问令牌。', 401);
}

export async function POST(request: NextRequest) {
    // 分享是 multipart 简单请求，跨站页面不触发预检就能提交、往磁盘写 ≤30MB。
    // 浏览器一定带 Origin，脚本和 Agent 不带，所以按来源拒绝不会影响脚本用法。
    if (isCrossSiteRequest(request)) {
        return jsonError('cross_site_blocked', '未授权：不允许跨站来源发起的分享。', 403);
    }

    const authError = verifyShareCreator(request);
    if (authError) return authError;

    // 单图上限 30MB：先按 Content-Length 快拒，避免未解析完就被塞满内存。
    const oversizedBody = rejectOversizedRequestBody(request, MAX_SHARE_IMAGE_BYTES + 1 * 1024 * 1024);
    if (oversizedBody) return oversizedBody;

    // 配额预检（不扣额）：已满就先 429，别让 chunked 大正文被整份解析；扣额在解析成功后做。
    const quotaExceeded = shareCreationQuotaExceeded(request);
    if (quotaExceeded) {
        return jsonError('rate_limited', '分享创建过于频繁，请稍后再试。', 429, quotaExceeded.retryAfterSeconds);
    }

    // 头预检已在上面；这里再做流上计数，堵住 chunked 无长度头的路径。
    const boundedForm = await readBoundedFormData(request, MAX_SHARE_IMAGE_BYTES + 1 * 1024 * 1024);
    if (!boundedForm.ok) {
        if (boundedForm.reason === 'too_large') {
            return jsonError('request_too_large', '请求正文过大。', 413);
        }
        return jsonError('invalid_form_data', '分享请求格式无效。', 400);
    }
    const form = boundedForm.value;

    // 每次分享会落一个最大 30MB 的文件，没有配额就能被循环调用写爆磁盘。
    // Agent 产物转分享走的是另一条路由，共用同一个配额桶。
    const quotaConsumed = tryConsumeShareCreationQuota(request);
    if (quotaConsumed) {
        return jsonError('rate_limited', '分享创建过于频繁，请稍后再试。', 429, quotaConsumed.retryAfterSeconds);
    }

    const image = form.get('image');
    if (!isUploadedImage(image)) {
        return jsonError('image_required', '分享图片必填。', 400);
    }
    if (image.size <= 0 || image.size > MAX_SHARE_IMAGE_BYTES) {
        return jsonError('invalid_image_size', '分享图片大小无效。', 400);
    }

    const sourceFilenameValue = form.get('sourceFilename');
    const fallbackFilename = typeof image.name === 'string' && image.name.trim() ? image.name : 'shared-image.png';
    const sourceFilename = parseSourceFilename(sourceFilenameValue, fallbackFilename);
    if (sourceFilename === null) {
        return jsonError('invalid_source_filename', '分享文件名无效。', 400);
    }
    const expiresInMinutes = parseExpiry(form.get('expiresInMinutes'));
    if (expiresInMinutes === undefined) {
        return jsonError('invalid_expiry', '分享有效期无效。', 400);
    }

    const accessCode = parseAccessCode(form.get('accessCode'));
    if (accessCode === null) {
        return jsonError('invalid_access_code', '访问码长度无效。', 400);
    }

    const imageBuffer = Buffer.from(await image.arrayBuffer());
    const detectedMimeType = detectImageMimeType(imageBuffer);
    if (!detectedMimeType) {
        return jsonError('invalid_image_content', '分享图片内容不是有效的 PNG、JPEG 或 WebP 文件。', 400);
    }

    let record;
    try {
        record = await createImageShare({
            imageBuffer,
            sourceFilename,
            mimeType: detectedMimeType,
            accessCode,
            expiresInMinutes
        });
    } catch (error) {
        if (!isAccessCodeDerivationBusy(error)) throw error;
        // 慢哈希排队已满：这是「现在太忙，稍后再试」，不是服务端故障。
        return jsonError('share_busy', '服务繁忙，请稍后重试。', 429, 5);
    }
    return NextResponse.json(
        {
            token: record.token,
            url: resolveShareUrl(request, record.token),
            expiresAt: record.expiresAt ?? null,
            accessCodeRequired: record.accessCodeRequired
        },
        { status: 201 }
    );
}
