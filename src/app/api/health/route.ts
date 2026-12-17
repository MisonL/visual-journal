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
// 写盘探针每次 3 次磁盘操作（mkdir/write/unlink），编排器每几秒探一次很浪费；
// 成功结果在进程内缓存一小段时间，失败不缓存（故障要立刻可见）。
// 同时看一眼磁盘余量：写盘能成功但空间将满（<200MB）时返回 503，
// 好让编排器在真正写满之前摘流/告警。
const PROBE_CACHE_MS = 5_000;
function readMinFreeDiskBytes(): number {
    const raw = process.env.VJ_HEALTH_MIN_FREE_MB?.trim();
    const parsed = raw ? Number(raw) : 200;
    const mb = Number.isFinite(parsed) && parsed >= 0 ? parsed : 200;
    return mb * 1024 * 1024;
}
let lastProbeOkAt = 0;

export function resetHealthProbeCacheForTests(): void {
    lastProbeOkAt = 0;
}

async function hasEnoughFreeSpace(): Promise<boolean> {
    const minFreeBytes = readMinFreeDiskBytes();
    if (!(minFreeBytes > 0)) return true;
    try {
        const stats = await fs.statfs(resolveImageOutputDir());
        return stats.bsize * stats.bavail >= minFreeBytes;
    } catch {
        // 老 Node 或文件系统不支持 statfs 时不误报。
        return true;
    }
}

export async function GET() {
    const outputDir = resolveImageOutputDir();
    if (Date.now() - lastProbeOkAt < PROBE_CACHE_MS) {
        return NextResponse.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
    }
    try {
        await fs.mkdir(outputDir, { recursive: true });
        const probe = path.join(outputDir, '.health-probe');
        await fs.writeFile(probe, 'ok', { flag: 'w' });
        await fs.unlink(probe);
        if (!(await hasEnoughFreeSpace())) {
            lastProbeOkAt = 0;
            return NextResponse.json(
                { status: 'degraded', reason: 'disk_space_low' },
                { status: 503, headers: { 'Cache-Control': 'no-store' } }
            );
        }
        lastProbeOkAt = Date.now();
        // 探针结果不能被边缘缓存复用，否则故障期间仍可能拿到旧的 ok。
        return NextResponse.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
    } catch {
        lastProbeOkAt = 0;
        return NextResponse.json(
            { status: 'degraded', reason: 'output_dir_unwritable' },
            { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
    }
}
