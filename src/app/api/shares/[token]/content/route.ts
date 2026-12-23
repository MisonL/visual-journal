import { readBoundedJsonBody } from '@/lib/bounded-json-body';
import { accessFailureKey, clearAccessFailure, isAccessBlocked, recordAccessFailure } from '@/lib/share-access-limit';
import {
    isAccessCodeDerivationBusy,
    isImageShareExpired,
    normalizeAccessCode,
    readImageShare,
    resolveRealShareContentPath,
    verifyImageShareAccess
} from '@/lib/share-store';
import fs from 'fs/promises';
import { NextResponse } from 'next/server';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

function mimeExtension(mimeType: string): string {
    if (mimeType === 'image/jpeg') return '.jpg';
    if (mimeType === 'image/webp') return '.webp';
    return '.png';
}

function sanitizeHeaderFilename(filename: string): string {
    const sanitized = filename
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '');
    return sanitized || 'shared-image';
}

function contentDispositionFilename(record: {
    accessCodeRequired: boolean;
    sourceFilename: string;
    mimeType: string;
}): string {
    if (record.accessCodeRequired) {
        return `shared-image${mimeExtension(record.mimeType)}`;
    }
    const sanitized = sanitizeHeaderFilename(record.sourceFilename);
    const stem = sanitized.replace(/\.[^.]+$/, '') || 'shared-image';
    return `${stem}${mimeExtension(record.mimeType)}`;
}

type AccessCodeReadResult = { accessCode?: string; tooLarge?: boolean };

async function readAccessCode(request: Request): Promise<AccessCodeReadResult> {
    const contentType = request.headers.get('content-type') || '';
    // HTTP 媒体类型大小写不敏感：Application/JSON 也要按 JSON 解析。
    if (!contentType.toLowerCase().includes('application/json')) return {};
    // 访问码 body 只有几十字节；无上限解析会让未鉴权的 POST 成为内存入口。
    const body = await readBoundedJsonBody(request, 4096);
    if (!body.ok) return body.reason === 'too_large' ? { tooLarge: true } : {};
    const parsed = (body.value ?? {}) as { accessCode?: unknown };
    return { accessCode: typeof parsed.accessCode === 'string' ? parsed.accessCode : undefined };
}

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
    return serveShareContent(request, params);
}

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
    return serveShareContent(request, params, { publicOnly: true });
}

function jsonError(code: string, message: string, status: number) {
    return NextResponse.json({ error: message, code }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function serveShareContent(
    request: Request,
    paramsPromise: Promise<{ token: string }>,
    options: { publicOnly?: boolean } = {}
) {
    const { token } = await paramsPromise;
    const failureKey = accessFailureKey(request, token);
    const accessCodeResult = options.publicOnly ? {} : await readAccessCode(request);
    if (accessCodeResult.tooLarge) {
        // body 大小判定不读状态库也不看分享是否存在，所以先于「分享不存在/已过期」的 404/410。
        // 已被限流的来源仍按 429 回答，别让超大 body 把状态码旁路成 413。
        // 读 body 也要时间：按判定当下的时刻算，别用进入路由时的快照。
        if (isAccessBlocked(failureKey, token, Date.now())) {
            return jsonError('share_rate_limited', '访问码尝试次数过多。', 429);
        }
        return jsonError('request_too_large', '请求正文过大。', 413);
    }
    // 计次判定必须和 verifyImageShareAccess 用同一个规范化口径，否则「算不算试过码」
    // 会和「真的去没去比对访问码」分叉：纯空白码在 store 里等于没填，就不该计一次失败。
    const accessCode = normalizeAccessCode(accessCodeResult.accessCode);
    const carriesAccessCode = accessCode !== undefined;

    // 带访问码的请求就是爆破入口，被封的来源不必再打状态库：判定放在读库之前，
    // 否则 429 洪水本身变成放大器。不带码的请求保留原有语义（分享不存在/已过期
    // 该返回 404/410，而不是把一个已经死掉的分享报成「尝试次数过多」）。
    if (carriesAccessCode && isAccessBlocked(failureKey, token, Date.now())) {
        return jsonError('share_rate_limited', '访问码尝试次数过多。', 429);
    }

    const record = await readImageShare(token);
    if (!record) {
        return jsonError('share_not_found', '分享不存在。', 404);
    }
    if (isImageShareExpired(record)) {
        return jsonError('share_expired', '分享已过期。', 410);
    }
    // 读库可能很慢：这里按当前时刻判定，别用进入路由时的快照。
    if (!carriesAccessCode && isAccessBlocked(failureKey, token, Date.now())) {
        return jsonError('share_rate_limited', '访问码尝试次数过多。', 429);
    }

    if (options.publicOnly && record.accessCodeRequired) {
        return jsonError('share_access_code_required', '该分享需要访问码。', 401);
    }
    let allowed = false;
    try {
        allowed = await verifyImageShareAccess(record, accessCode);
    } catch (error) {
        if (!isAccessCodeDerivationBusy(error)) throw error;
        // 派生排队已满：这是「现在太忙」，不是「码错了」。既不能记失败次数
        // （否则合法访客会因为别人刷接口被锁在门外），也不能让请求挂死。
        return jsonError('share_busy', '服务繁忙，请稍后重试。', 429);
    }
    if (!allowed) {
        // 只有真的试过访问码才计数。空 body、漏填访问码的普通请求也算失败的话，
        // 任何拿到 token 的人用空 POST 就能把全部合法访客锁在门外 15 分钟。
        // 排队可能占用数秒甚至更久：封禁窗口要按「判定完成」的时刻算。
        if (carriesAccessCode) {
            recordAccessFailure(failureKey, token, Date.now());
        }
        return jsonError('share_access_denied', '访问码无效。', 401);
    }
    clearAccessFailure(failureKey);

    // 分享图片上限 30MB，整份读进内存再回传，几个人同时打开就成倍放大。
    // 这里改为流式回传，只占一个文件描述符。
    let contentPath: string;
    try {
        // realpath 复核后再 stat / 建流：分享目录里的同名文件被换成指向
        // 目录外的符号链接时，读取会跟随链接逃出目录。
        contentPath = await resolveRealShareContentPath(record.contentFilename);
    } catch {
        // 分享记录还在但内容文件已被清理，属于分享内容缺失，不是服务端故障。
        return jsonError('share_content_missing', '分享内容已不可用。', 410);
    }
    let stat;
    try {
        stat = await fs.stat(contentPath);
    } catch {
        // 分享记录还在但内容文件已被清理，属于分享内容缺失，不是服务端故障。
        return jsonError('share_content_missing', '分享内容已不可用。', 410);
    }
    if (!stat.isFile()) {
        // 目录/FIFO 之类会建出一条空流或挂住响应：只允许普通文件。
        return jsonError('share_content_missing', '分享内容已不可用。', 410);
    }
    return new NextResponse(Readable.toWeb(createReadStream(contentPath)) as ReadableStream<Uint8Array>, {
        status: 200,
        headers: {
            'Content-Type': record.mimeType,
            'Content-Length': stat.size.toString(),
            'Cache-Control': 'private, no-store, no-cache, max-age=0, must-revalidate',
            Pragma: 'no-cache',
            Expires: '0',
            'Surrogate-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `inline; filename="${contentDispositionFilename(record)}"`
        }
    });
}
