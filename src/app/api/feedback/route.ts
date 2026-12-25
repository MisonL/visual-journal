import { appLogger } from '@/lib/app-logger';
import { MAX_MUTATION_JSON_BODY_BYTES, readBoundedJsonBody } from '@/lib/bounded-json-body';
import {
    feedbackRecordToResponse,
    getFeedbackStore,
    normalizeFeedbackDeletedAt,
    normalizeFeedbackNote,
    normalizeFeedbackTargetId,
    normalizeFeedbackTargetType,
    normalizeFeedbackUpdatedAt,
    normalizeFeedbackValue,
    type FeedbackRecord,
    type FeedbackTarget
} from '@/lib/feedback-store';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { consumeWriteRateLimit } from '@/lib/request-rate-limit';
import { isCrossSiteRequest } from '@/lib/same-origin-guard';
import { verifyAccessToken } from '@/lib/server-runtime';
import { NextRequest, NextResponse } from 'next/server';

const MAX_FEEDBACK_TARGETS = 20;

function jsonError(code: string, message: string, status: number, retryAfterSeconds?: number) {
    return NextResponse.json(
        { error: message, code, ...(retryAfterSeconds ? { retry_after_seconds: retryAfterSeconds } : {}) },
        { status, headers: retryAfterSeconds ? { 'retry-after': String(retryAfterSeconds) } : undefined }
    );
}

function verifyFeedbackWriter(request: NextRequest) {
    const appPassword = process.env.APP_PASSWORD?.trim();
    if (!appPassword) return undefined;
    const accessToken = request.cookies.get('gptImageAccess')?.value;
    if (verifyAccessToken(accessToken, appPassword)) return undefined;
    const code = accessToken ? PAGE_PASSWORD_AUTH_ERROR_CODES.invalid : PAGE_PASSWORD_AUTH_ERROR_CODES.missing;
    return jsonError(code, '未授权：无效的访问令牌。', 401);
}

function readBodyObject(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('反馈请求体必须是 JSON 对象。');
    }
    return value as Record<string, unknown>;
}

function readTargets(value: unknown): FeedbackTarget[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FEEDBACK_TARGETS) {
        throw new TypeError('反馈目标数量无效。');
    }
    const targets = new Map<string, FeedbackTarget>();
    for (const target of value) {
        const object = readBodyObject(target);
        const targetType = normalizeFeedbackTargetType(object.type ?? object.targetType ?? object.target_type);
        if (targetType !== 'page_request') {
            throw new TypeError('页面反馈只能写入 page_request 目标。');
        }
        const targetId = normalizeFeedbackTargetId(object.id ?? object.targetId ?? object.target_id);
        targets.set(`${targetType}:${targetId}`, { targetType, targetId });
    }
    return Array.from(targets.values());
}

function buildRecords(body: Record<string, unknown>, now = new Date()): FeedbackRecord[] {
    const value = normalizeFeedbackValue(body.value);
    const note = normalizeFeedbackNote(body.note);
    const updatedAt = normalizeFeedbackUpdatedAt(body.updatedAt ?? body.updated_at, now);
    return readTargets(body.targets).map((target) => ({
        ...target,
        value,
        source: 'webui',
        updatedAt,
        ...(note ? { note } : {})
    }));
}

export async function PUT(request: NextRequest) {
    // 与 /api/image-delete、/api/image-retention 同口径：反馈写的是同一张表，此前没有同源守卫，未配 APP_PASSWORD 时
    // 任意第三方页面一发跨站 POST 就能改评分。无 Origin 的非浏览器调用方按同源放行。
    if (isCrossSiteRequest(request)) {
        return jsonError('cross_site_forbidden', '未授权：不允许跨站来源发起的请求。', 403);
    }

    const authError = verifyFeedbackWriter(request);
    if (authError) return authError;

    // 这两个写接口此前没有任何请求速率上限：同源脚本一个循环就能把 feedback 表打爆
    // （未配 APP_PASSWORD 时连鉴权都没有）。放在鉴权之后计数，是为了不让第三方页面拿
    // 受害者来源把额度白耗掉——被拒的请求不该消耗被拒者的额度。
    const rate = consumeWriteRateLimit(request.headers, 'feedback');
    if (rate) {
        return jsonError('rate_limited', '请求过于频繁，请稍后再试。', 429, rate.retryAfterSeconds);
    }

    const parsedBody = await readBoundedJsonBody(request, MAX_MUTATION_JSON_BODY_BYTES);
    if (!parsedBody.ok) {
        return jsonError(
            parsedBody.reason === 'too_large' ? 'request_too_large' : 'invalid_feedback_request',
            parsedBody.reason === 'too_large' ? '请求正文过大。' : '反馈请求格式无效。',
            parsedBody.reason === 'too_large' ? 413 : 400
        );
    }
    let records: FeedbackRecord[];
    try {
        records = buildRecords(readBodyObject(parsedBody.value));
    } catch (error) {
        const message = error instanceof Error ? error.message : '反馈请求格式无效。';
        return jsonError('invalid_feedback_request', message, 400);
    }

    try {
        const store = await getFeedbackStore();
        await store.upsertFeedbackBatch(records);
        appLogger.info('结果反馈已写入服务端状态。', {
            clientRequestId: records[0]?.targetId,
            feedbackTargets: records.map((record) => `${record.targetType}:${record.targetId}`),
            feedbackValue: records[0]?.value
        });
        return NextResponse.json({ feedback: records.map(feedbackRecordToResponse) });
    } catch (error) {
        appLogger.error('结果反馈写入失败。', error);
        return jsonError('feedback_persist_failed', '结果反馈写入失败。', 500);
    }
}

export async function DELETE(request: NextRequest) {
    if (isCrossSiteRequest(request)) {
        return jsonError('cross_site_forbidden', '未授权：不允许跨站来源发起的请求。', 403);
    }

    const authError = verifyFeedbackWriter(request);
    if (authError) return authError;

    // 计数放在鉴权之后，理由同 PUT。
    const rate = consumeWriteRateLimit(request.headers, 'feedback');
    if (rate) {
        return jsonError('rate_limited', '请求过于频繁，请稍后再试。', 429, rate.retryAfterSeconds);
    }

    let targets: FeedbackTarget[];
    let deletedAt: string | undefined;
    const parsedBody = await readBoundedJsonBody(request, MAX_MUTATION_JSON_BODY_BYTES);
    if (!parsedBody.ok) {
        return jsonError(
            parsedBody.reason === 'too_large' ? 'request_too_large' : 'invalid_feedback_delete_request',
            parsedBody.reason === 'too_large' ? '请求正文过大。' : '反馈删除请求格式无效。',
            parsedBody.reason === 'too_large' ? 413 : 400
        );
    }
    try {
        const body = readBodyObject(parsedBody.value);
        targets = readTargets(body.targets);
        deletedAt = normalizeFeedbackDeletedAt(body.deletedAt ?? body.deleted_at);
    } catch (error) {
        const message = error instanceof Error ? error.message : '反馈删除请求格式无效。';
        return jsonError('invalid_feedback_delete_request', message, 400);
    }

    try {
        const store = await getFeedbackStore();
        const deleted = await store.deleteFeedbackByTargets(targets, deletedAt ? { deletedAt } : undefined);
        appLogger.info('结果反馈已从服务端状态删除。', {
            feedbackTargets: targets.map((target) => `${target.targetType}:${target.targetId}`),
            ...(deletedAt ? { feedbackDeletedAt: deletedAt } : {}),
            deleted
        });
        return NextResponse.json({ deleted, targets, ...(deletedAt ? { deleted_at: deletedAt } : {}) });
    } catch (error) {
        appLogger.error('结果反馈删除失败。', error);
        return jsonError('feedback_delete_failed', '结果反馈删除失败。', 500);
    }
}
