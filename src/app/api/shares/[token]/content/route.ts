import { readBoundedJsonBody } from '@/lib/bounded-json-body';
import { readTrustedProxyHops, resolveClientKey } from '@/lib/request-rate-limit';
import {
    isImageShareExpired,
    readImageShare,
    resolveRealShareContentPath,
    verifyImageShareAccess
} from '@/lib/share-store';
import fs from 'fs/promises';
import { NextResponse } from 'next/server';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

const MAX_ACCESS_FAILURES = 10;
const ACCESS_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_ACCESS_FAILURE_TOKENS = 1000;
// token 全局桶：直连部署（无反代写 X-Forwarded-For）下客户端可以每请求换一个伪造 IP，
// token|来源 桶拦不住；用 10 倍宽的全局上限兜底，同时把「锁死所有访问者」的
// DoS 门槛从 10 次抬高到 100 次。
const MAX_ACCESS_FAILURES_PER_TOKEN = 100;

type AccessFailureState = {
    count: number;
    firstFailedAt: number;
    blockedUntil?: number;
};

const accessFailures = new Map<string, AccessFailureState>();
const tokenAccessFailures = new Map<string, AccessFailureState>();

function jsonError(code: string, message: string, status: number) {
    return NextResponse.json({ error: message, code }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

/**
 * 失败计数按「分享 + 来源」分桶。
 *
 * 只按 token 计数的话，任何人试错 10 次就能让合法访问者被锁在门外 15 分钟；
 * 但只按来源计数的话，无反代部署下客户端可以伪造 X-Forwarded-For 每请求换桶。
 * 所以两个桶都记：来源桶拦爆破，token 全局桶（宽 10 倍）兜底伪造。
 */
function accessFailureKey(request: Request, token: string): string {
    return `${token}|${resolveClientKey(request.headers, readTrustedProxyHops())}`;
}

function isAccessBlocked(failureKey: string, token: string, now: number): boolean {
    pruneExpiredAccessFailures(now);
    const clientState = accessFailures.get(failureKey);
    if (clientState) {
        if (clientState.blockedUntil && clientState.blockedUntil > now) return true;
        if (clientState.blockedUntil && clientState.blockedUntil <= now) accessFailures.delete(failureKey);
    }
    const tokenState = tokenAccessFailures.get(token);
    if (tokenState) {
        if (tokenState.blockedUntil && tokenState.blockedUntil > now) return true;
        if (tokenState.blockedUntil && tokenState.blockedUntil <= now) tokenAccessFailures.delete(token);
    }
    return false;
}

function bumpFailureBucket(
    bucket: Map<string, AccessFailureState>,
    key: string,
    now: number,
    maxFailures: number,
    evictOldest?: () => void
) {
    const current = bucket.get(key);
    const state =
        current && now - current.firstFailedAt <= ACCESS_FAILURE_WINDOW_MS ? current : { count: 0, firstFailedAt: now };
    state.count += 1;
    if (state.count >= maxFailures) {
        state.blockedUntil = now + ACCESS_FAILURE_WINDOW_MS;
    }
    bucket.delete(key);
    bucket.set(key, state);
    evictOldest?.();
}

function recordAccessFailure(failureKey: string, token: string, now: number) {
    pruneExpiredAccessFailures(now);
    bumpFailureBucket(accessFailures, failureKey, now, MAX_ACCESS_FAILURES, trimAccessFailures);
    bumpFailureBucket(tokenAccessFailures, token, now, MAX_ACCESS_FAILURES_PER_TOKEN);
}

function clearAccessFailure(failureKey: string) {
    // 只清来源桶：token 全局桶如果也清，直连部署下攻击者可以「99 次失败后
    // 用正确码成功一次」重置计数——正确码不外泄时这条路径不存在，保留累积更稳。
    accessFailures.delete(failureKey);
}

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

function pruneExpiredAccessFailures(now: number) {
    for (const bucket of [accessFailures, tokenAccessFailures]) {
        for (const [key, state] of bucket) {
            const blocked = Boolean(state.blockedUntil && state.blockedUntil > now);
            const withinWindow = now - state.firstFailedAt <= ACCESS_FAILURE_WINDOW_MS;
            if (!blocked && !withinWindow) {
                bucket.delete(key);
            }
        }
    }
}

function trimAccessFailures() {
    while (accessFailures.size > MAX_TRACKED_ACCESS_FAILURE_TOKENS) {
        const oldestToken = accessFailures.keys().next().value;
        if (!oldestToken) return;
        accessFailures.delete(oldestToken);
    }
}

type AccessCodeReadResult = { accessCode?: string; tooLarge?: boolean };

async function readAccessCode(request: Request): Promise<AccessCodeReadResult> {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return {};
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

async function serveShareContent(
    request: Request,
    paramsPromise: Promise<{ token: string }>,
    options: { publicOnly?: boolean } = {}
) {
    const { token } = await paramsPromise;
    const record = await readImageShare(token);
    if (!record) {
        return jsonError('share_not_found', '分享不存在。', 404);
    }
    if (isImageShareExpired(record)) {
        return jsonError('share_expired', '分享已过期。', 410);
    }

    const now = Date.now();
    const failureKey = accessFailureKey(request, token);
    if (isAccessBlocked(failureKey, token, now)) {
        return jsonError('share_rate_limited', '访问码尝试次数过多。', 429);
    }

    if (options.publicOnly && record.accessCodeRequired) {
        return jsonError('share_access_code_required', '该分享需要访问码。', 401);
    }

    const accessCodeResult = options.publicOnly ? {} : await readAccessCode(request);
    if (accessCodeResult.tooLarge) {
        return jsonError('request_too_large', '请求正文过大。', 413);
    }
    const accessCode = accessCodeResult.accessCode;
    if (!(await verifyImageShareAccess(record, accessCode))) {
        recordAccessFailure(failureKey, token, now);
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
