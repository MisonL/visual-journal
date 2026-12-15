import { appLogger } from '@/lib/app-logger';
import { isValidImageFilename } from '@/lib/image-request-utils';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { resolveImageOutputDir, verifyAccessToken } from '@/lib/server-runtime';
import crypto from 'crypto';
import fs from 'fs/promises';
import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import sharp from 'sharp';

const THUMBNAIL_MAX_EDGE = 320;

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

    const THUMBNAIL_GENERATION_CONCURRENCY = 2;
    let activeThumbnailGenerations = 0;
    const thumbnailGenerationWaiters: Array<() => void> = [];

    /**
     * 串行化 sharp 编码：历史列表首屏会同时请求几十张缩略图，2 vCPU 容器上
     * 不加闸的话 sharp 会全部并行、挤占生成接口的 CPU。超出闸的请求排队。
     */
    async function withThumbnailGenerationSlot<T>(operation: () => Promise<T>): Promise<T> {
        if (activeThumbnailGenerations >= THUMBNAIL_GENERATION_CONCURRENCY) {
            await new Promise<void>((resolve) => thumbnailGenerationWaiters.push(resolve));
        }
        activeThumbnailGenerations += 1;
        try {
            return await operation();
        } finally {
            activeThumbnailGenerations -= 1;
            thumbnailGenerationWaiters.shift()?.();
        }
    }

    try {
        const sourceStat = await fs.stat(sourcePath);
        if (!sourceStat.isFile()) {
            return NextResponse.json({ error: '图片不存在' }, { status: 404 });
        }
        const sourceTag = `${sourceStat.size.toString(16)}-${Math.floor(sourceStat.mtimeMs).toString(16)}`;
        const etag = `"thumb-${sourceTag}"`;
        if (request.headers.get('if-none-match') === etag) {
            return new NextResponse(null, { status: 304, headers: { ETag: etag } });
        }

        // 缩略图比原图新就直接用；原图删了重生成同一文件名时也会重新生成。
        const cached = await fs.stat(thumbnailPath).catch(() => null);
        if (!cached || cached.mtimeMs < sourceStat.mtimeMs) {
            await fs.mkdir(thumbnailDir, { recursive: true });
            // 先写临时文件再改名：并发请求之间不会读到写了一半的缩略图。
            const tempPath = `${thumbnailPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
            try {
                await withThumbnailGenerationSlot(async () => {
                    await sharp(sourcePath)
                        .resize({
                            width: THUMBNAIL_MAX_EDGE,
                            height: THUMBNAIL_MAX_EDGE,
                            fit: 'inside',
                            withoutEnlargement: true
                        })
                        .webp({ quality: 82 })
                        .toFile(tempPath);
                });
                await fs.rename(tempPath, thumbnailPath);
            } catch (error) {
                await fs.rm(tempPath, { force: true }).catch(() => {});
                throw error;
            }
        }

        const thumbnail = await fs.readFile(thumbnailPath);
        return new NextResponse(thumbnail, {
            status: 200,
            headers: {
                'Content-Type': 'image/webp',
                'Content-Length': thumbnail.length.toString(),
                ETag: etag,
                'Cache-Control': 'private, max-age=31536000, immutable'
            }
        });
    } catch (error: unknown) {
        const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
        if (missing) {
            appLogger.debug(`缩略图源文件不存在 ${filename}`);
            return NextResponse.json({ error: '图片不存在' }, { status: 404 });
        }
        appLogger.error(`生成缩略图失败 ${filename}：`, error);
        return NextResponse.json({ error: '服务器内部错误' }, { status: 500 });
    }
}
