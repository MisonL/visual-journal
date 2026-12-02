import { resolveImageOutputDir } from '@/lib/server-runtime';
import fs from 'fs/promises';
import { NextResponse } from 'next/server';
import path from 'path';

/**
 * 容器存活探针。
 *
 * 之前探的是 /api/auth-status：它只读一个环境变量，进程只要还能响应
 * 就返回 200。图片目录不可写、磁盘满、权限错位这类最需要被发现的故障，
 * 探针完全看不到。这里额外确认输出目录真的可写。
 *
 * 不返回路径、不返回错误细节，避免把内部结构暴露给未认证的调用方。
 */
export async function GET() {
    const outputDir = resolveImageOutputDir();
    try {
        await fs.mkdir(outputDir, { recursive: true });
        const probe = path.join(outputDir, '.health-probe');
        await fs.writeFile(probe, 'ok', { flag: 'w' });
        await fs.unlink(probe);
        return NextResponse.json({ status: 'ok' });
    } catch {
        return NextResponse.json({ status: 'degraded', reason: 'output_dir_unwritable' }, { status: 503 });
    }
}
