import { resolveArtifactFilepathWithinOutputDir } from '@/lib/agent-file-utils';
import { AgentApiError } from '@/lib/api-error-response';
import { appLogger } from '@/lib/app-logger';
import { isValidImageFilename } from '@/lib/image-request-utils';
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
        // 先 realpath 复核：同名文件被换成指向目录外的符号链接时，
        // stat/createReadStream 都会跟随链接把目录外的文件读出来。
        const realFilepath = await resolveArtifactFilepathWithinOutputDir(filepath);
        // 之前整份读进内存：一张 4K PNG 就是几十 MB，批量预览时成倍放大。
        // 改成流式回传，只占一个文件描述符。
        const stat = await fs.stat(realFilepath);

        const contentType = lookup(filename) || 'application/octet-stream';
        const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

        if (request.headers.get('if-none-match') === etag) {
            return new NextResponse(null, {
                status: 304,
                headers: { ETag: etag, 'Cache-Control': 'private, max-age=86400, must-revalidate' }
            });
        }

        const stream = Readable.toWeb(createReadStream(realFilepath)) as ReadableStream<Uint8Array>;
        return new NextResponse(stream, {
            status: 200,
            headers: {
                'Content-Type': contentType,
                'Content-Length': stat.size.toString(),
                ETag: etag,
                // 受访问码保护的内容只进私有缓存；文件名一次性、内容不改写，
                // 但 24 小时后必须回源用 ETag 复核：换密码/撤销访问后不能让旧图长期留在缓存里。
                'Cache-Control': 'private, max-age=86400, must-revalidate'
            }
        });
    } catch (error: unknown) {
        // 文件不存在是正常情况（历史记录指向已清理的图片），不该按故障记。
        const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
        if (missing) {
            appLogger.debug(`图片不存在 ${filename}`);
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
