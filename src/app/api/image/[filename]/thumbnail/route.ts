import { resolveArtifactFilepathWithinOutputDir } from '@/lib/agent-file-utils';
import { AgentApiError } from '@/lib/api-error-response';
import { appLogger } from '@/lib/app-logger';
import { createConcurrencyGate } from '@/lib/concurrency-gate';
import { isValidImageFilename } from '@/lib/image-request-utils';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { resolveImageOutputDir, verifyAccessToken } from '@/lib/server-runtime';
import crypto from 'crypto';
import fs from 'fs/promises';
import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import sharp from 'sharp';

const THUMBNAIL_MAX_EDGE = 320;

// 缩略图编码的进程级并发闸：状态必须在模块作用域，写在请求处理函数内部会
// 退化成「每个请求一份计数器」，闸就完全失效（见 concurrency-gate.test.ts）。
const thumbnailGenerationGate = createConcurrencyGate(2);

/**
 * 历史卡片只有 150px 宽，直接回原图要浏览器解码一整张（一张 1536x1024 约 6MB 位图）。
 * 这里按需生成并缓存 320px 的缩略图；原图不变就不重复生成。
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ filename: string }> }) {
    const { filename } = await params;
    const appPassword = process.env.APP_PASSWORD?.trim();
    const accessToken = request.cookies.get('gptImageAccess')?.value;
    if (!verifyAccessToken(accessToken, appPassword)) {
        return NextResponse.json(
            {
                error: 'Unauthorized: Invalid access token.',
                code: accessToken ? PAGE_PASSWORD_AUTH_ERROR_CODES.invalid : PAGE_PASSWORD_AUTH_ERROR_CODES.missing
            },
            { status: 401 }
        );
    }

    if (!filename || !isValidImageFilename(filename)) {
        return NextResponse.json({ error: '文件名无效' }, { status: 400 });
    }

    const outputDir = resolveImageOutputDir();
    const sourcePath = path.join(outputDir, filename);
    const thumbnailDir = path.join(outputDir, '.thumbnails');
    const thumbnailPath = path.join(thumbnailDir, `${filename}.webp`);

    try {
        // realpath 复核后再读：同名文件被换成指向目录外的符号链接时，
        // sharp 与 fs.stat 都会跟随链接读到目录外的内容。
        const realSourcePath = await resolveArtifactFilepathWithinOutputDir(sourcePath);
        const sourceStat = await fs.stat(realSourcePath);
        if (!sourceStat.isFile()) {
            return NextResponse.json({ error: '图片不存在' }, { status: 404 });
        }
        const sourceTag = `${sourceStat.size.toString(16)}-${Math.floor(sourceStat.mtimeMs).toString(16)}`;
        const etag = `"thumb-${sourceTag}"`;
        if (request.headers.get('if-none-match') === etag) {
            return new NextResponse(null, {
                status: 304,
                headers: { ETag: etag, 'Cache-Control': 'private, max-age=86400, must-revalidate' }
            });
        }

        // 缩略图比原图新就直接用；原图删了重生成同一文件名时也会重新生成。
        const needsGeneration = async (): Promise<boolean> => {
            const cached = await fs.stat(thumbnailPath).catch(() => null);
            return !cached || cached.mtimeMs < sourceStat.mtimeMs;
        };
        if (await needsGeneration()) {
            await fs.mkdir(thumbnailDir, { recursive: true });
            await thumbnailGenerationGate.run(async () => {
                // 进闸后二次检查：并发请求可能已经有人生成好了，闸外判断会让
                // 同一张图被重复编码 N 次（写临时文件再 rename 虽然安全，纯浪费 CPU）。
                if (!(await needsGeneration())) return;
                // 先写临时文件再改名：并发请求之间不会读到写了一半的缩略图。
                const tempPath = `${thumbnailPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
                try {
                    await sharp(realSourcePath)
                        .resize({
                            width: THUMBNAIL_MAX_EDGE,
                            height: THUMBNAIL_MAX_EDGE,
                            fit: 'inside',
                            withoutEnlargement: true
                        })
                        .webp({ quality: 82 })
                        .toFile(tempPath);
                    await fs.rename(tempPath, thumbnailPath);
                } catch (error) {
                    await fs.rm(tempPath, { force: true }).catch(() => undefined);
                    throw error;
                }
            });
        }

        const thumbnail = await fs.readFile(thumbnailPath);
        return new NextResponse(thumbnail, {
            status: 200,
            headers: {
                'Content-Type': 'image/webp',
                'Content-Length': thumbnail.length.toString(),
                ETag: etag,
                'Cache-Control': 'private, max-age=86400, must-revalidate'
            }
        });
    } catch (error: unknown) {
        const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
        if (missing) {
            appLogger.debug(`缩略图源文件不存在 ${filename}`);
            return NextResponse.json({ error: '图片不存在' }, { status: 404 });
        }
        // 路径校验失败（含符号链接逃逸）是客户端可见的 404，不按服务端故障记。
        if (error instanceof AgentApiError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        }
        appLogger.error(` ${filename}：`, error);
        return NextResponse.json({ error: '服务器内部错误' }, { status: 500 });
    }
}
