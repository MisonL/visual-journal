import { RequestValidationError, isValidImageFilename } from '@/lib/image-request-utils';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { resolveImageOutputDir, verifyAccessToken } from '@/lib/server-runtime';
import fs from 'fs/promises';
import { lookup } from 'mime-types';
import { NextRequest, NextResponse } from 'next/server';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'path';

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

    if (!filename) {
        return NextResponse.json({ error: '文件名必填' }, { status: 400 });
    }

    if (!isValidImageFilename(filename)) {
        return NextResponse.json({ error: '文件名无效' }, { status: 400 });
    }

    const filepath = path.join(resolveImageOutputDir(), filename);

    try {
        // 之前整份读进内存：一张 4K PNG 就是几十 MB，批量预览时成倍放大。
        // 改成流式回传，只占一个文件描述符。
        const stat = await fs.stat(filepath);

        const contentType = lookup(filename) || 'application/octet-stream';
        const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

        if (request.headers.get('if-none-match') === etag) {
            return new NextResponse(null, { status: 304, headers: { ETag: etag } });
        }

        const stream = Readable.toWeb(createReadStream(filepath)) as ReadableStream<Uint8Array>;
        return new NextResponse(stream, {
            status: 200,
            headers: {
                'Content-Type': contentType,
                'Content-Length': stat.size.toString(),
                ETag: etag,
                // 文件名为一次性产物，内容永不改写；但受访问码保护，只能私有缓存。
                'Cache-Control': 'private, max-age=31536000, immutable'
            }
        });
    } catch (error: unknown) {
        console.error(`读取图片失败 ${filename}：`, error);
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
            return NextResponse.json({ error: '图片不存在' }, { status: 404 });
        }
        if (error instanceof RequestValidationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        return NextResponse.json({ error: '服务器内部错误' }, { status: 500 });
    }
}
