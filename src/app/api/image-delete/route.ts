import { appLogger } from '@/lib/app-logger';
import { clearAuthAttempts, enforceAuthAttemptLimit, recordAuthFailure } from '@/lib/auth-attempt-limit';
import { readBoundedJsonBody } from '@/lib/bounded-json-body';
import { isGeneratedImageFilename, isValidImageFilename } from '@/lib/image-request-utils';
import { createLogThrottle } from '@/lib/log-throttle';
import { consumeWriteRateLimit } from '@/lib/request-rate-limit';
import { isCrossSiteRequest } from '@/lib/same-origin-guard';
import { resolveImageOutputDir, verifyPasswordHash } from '@/lib/server-runtime';
import { withWebuiImageFilenameLock } from '@/lib/webui-image-retention-lock';
import { getWebuiImageRetentionStore } from '@/lib/webui-image-retention-store';
import fs from 'fs/promises';
import { NextRequest, NextResponse } from 'next/server';
import path from 'path';

type DeleteRequestBody = {
    filenames: string[];
    passwordHash?: string;
};

type FileDeletionResult = {
    filename: string;
    success: boolean;
    fileDeleted?: boolean;
    fileAbsent?: boolean;
    markerRemoved?: boolean;
    error?: string;
};

export const MAX_DELETE_BATCH_SIZE = 100;

const requestLogThrottle = createLogThrottle();

export async function POST(request: NextRequest) {
    // 删除不可恢复：任何其它站点的页面都不许触发，即使当前没设访问码。
    // 未设访问码时本机端口对任意网页开放，跨站简单请求不触发预检。
    // 跨站守卫比 /api/images 更严（那边只在未配置密码时拦）：删除不可恢复，
    // 从严不误伤合法自建页面——本仓库自带页面全部同源调用。
    // 跨站守卫必须在计数之前：否则任意第三方页面一发 POST（简单请求不触发预检）都能先扣掉
    // 受害者自己的额度再被 403，把「零副作用的拒绝」变成「有副作用的拒绝」。
    if (isCrossSiteRequest(request)) {
        if (requestLogThrottle.shouldLog('cross-site')) {
            appLogger.warn('拒绝跨站来源的图片删除请求（同类日志每分钟最多一条）。');
        }
        return NextResponse.json({ error: '未授权：不允许跨站来源发起的请求。' }, { status: 403 });
    }
    // 到这里才是「同源、且愿意为它计数」的请求。此前这条路径只有 enforceAuthAttemptLimit，
    // 它只记失败次数——每次成功都不计数，循环调用能不限速地批量 unlink。
    const rate = consumeWriteRateLimit(request.headers, 'image-delete');
    if (rate) {
        return NextResponse.json(
            { error: '请求过于频繁，请稍后再试。', retry_after_seconds: rate.retryAfterSeconds },
            { status: 429, headers: { 'retry-after': String(rate.retryAfterSeconds) } }
        );
    }

    const parsedBody = await readBoundedJsonBody(request);
    if (!parsedBody.ok) {
        if (parsedBody.reason === 'too_large') {
            return NextResponse.json({ error: '请求正文过大。' }, { status: 413 });
        }
        if (requestLogThrottle.shouldLog('bad-body')) {
            appLogger.error('解析 /api/image-delete 请求正文失败（同类日志每分钟最多一条）。');
        }
        return NextResponse.json({ error: '请求正文无效：必须是 JSON。' }, { status: 400 });
    }
    const requestBody = parsedBody.value as DeleteRequestBody;
    // null 是合法 JSON：不校验对象形状的话下面的 .passwordHash / 解构会抛 TypeError，
    // 在配置了访问码的部署里由 400 退化成未捕获 500。
    if (requestBody === null || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
        return NextResponse.json({ error: '请求正文无效：必须是 JSON 对象。' }, { status: 400 });
    }

    const appPassword = process.env.APP_PASSWORD?.trim();
    if (appPassword) {
        // 访问码是共享口令、只有一层 SHA-256：所有校验入口都要计失败次数，
        // 否则换个接口就能无限次试码。
        const rateLimited = enforceAuthAttemptLimit(request);
        if (rateLimited) return rateLimited;
        const clientPasswordHash = requestBody.passwordHash;

        if (!clientPasswordHash) {
            if (requestLogThrottle.shouldLog('missing-hash')) {
                appLogger.error('删除操作缺少访问码哈希（同类日志每分钟最多一条）。');
            }
            return NextResponse.json({ error: '未授权：缺少访问码哈希。' }, { status: 401 });
        }
        if (!verifyPasswordHash(clientPasswordHash, appPassword)) {
            recordAuthFailure(request);
            appLogger.error('删除操作的访问码哈希无效。');
            return NextResponse.json({ error: '未授权：访问码无效。' }, { status: 401 });
        }
        clearAuthAttempts(request);
    }

    const { filenames } = requestBody;

    if (!Array.isArray(filenames) || filenames.some((fn) => typeof fn !== 'string')) {
        return NextResponse.json({ error: 'filenames 无效：必须是字符串数组。' }, { status: 400 });
    }

    if (filenames.length > MAX_DELETE_BATCH_SIZE) {
        return NextResponse.json(
            { error: `filenames 数量超过上限：单次最多删除 ${MAX_DELETE_BATCH_SIZE} 个文件。` },
            { status: 400 }
        );
    }

    if (filenames.length === 0) {
        return NextResponse.json({ message: '未提供要删除的文件名。', results: [] }, { status: 200 });
    }

    const outputDir = resolveImageOutputDir();
    const deletionResults: FileDeletionResult[] = [];

    for (const filename of filenames) {
        if (!isValidImageFilename(filename)) {
            // 文件名来自请求体：不进 message（可注入换行/ANSI），只放截断后的 context；
            // 每次请求最多 100 个名字，日志要按分钟降噪，否则几个请求就能冲掉日志环。
            if (requestLogThrottle.shouldLog('invalid-filename')) {
                appLogger.warn('删除操作收到无效文件名（同类日志每分钟最多一条）。', {
                    filename: filename.slice(0, 120)
                });
            }
            deletionResults.push({ filename, success: false, error: '文件名格式无效。' });
            continue;
        }
        deletionResults.push(
            await withWebuiImageFilenameLock(
                filename,
                async () => await deleteImageAndRetentionMarker(filename, outputDir)
            )
        );
    }

    const allSucceeded = deletionResults.every((r) => r.success);

    return NextResponse.json(
        {
            message: allSucceeded ? '所有文件已删除。' : '部分文件未能完整删除或清理自动清理保护。',
            results: deletionResults
        },
        { status: allSucceeded ? 200 : 207 } // 部分失败时返回 207 Multi-Status。
    );
}

async function deleteImageAndRetentionMarker(filename: string, outputDir: string): Promise<FileDeletionResult> {
    const filepath = path.join(outputDir, filename);
    let fileDeleted = false;

    try {
        await fs.unlink(filepath);
        fileDeleted = true;
    } catch (error) {
        if (!isMissingFileError(error)) {
            appLogger.error(`删除图片失败 ${filepath}：`, error);
            return { filename, success: false, error: '删除文件失败。' };
        }
    }

    // 清理保护名单只登记本服务产出的文件名；手工导入的图片从来不会进名单，
    // 对它们调用 remove 会抛「无效文件名」并伪装成删除失败。
    if (!isGeneratedImageFilename(filename)) {
        if (fileDeleted) return { filename, success: true };
        return { filename, success: false, fileAbsent: true, markerRemoved: true, error: '文件不存在。' };
    }

    try {
        await (await getWebuiImageRetentionStore()).remove([filename]);
    } catch (error) {
        appLogger.error('删除图片后清理自动清理保护失败。', error);
        return {
            filename,
            success: false,
            ...(fileDeleted ? { fileDeleted: true } : { fileAbsent: true }),
            markerRemoved: false,
            error: fileDeleted ? '图片已删除，但自动清理保护未能清理。' : '图片已不存在，但自动清理保护未能清理。'
        };
    }

    if (fileDeleted) return { filename, success: true };
    return { filename, success: false, fileAbsent: true, markerRemoved: true, error: '文件不存在。' };
}

function isMissingFileError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
