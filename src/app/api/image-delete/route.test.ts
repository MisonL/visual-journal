import { POST } from './route';
import { resetAuthAttemptLimitForTests } from '@/lib/auth-attempt-limit';
import { resetWriteRateLimitWindowsForTests } from '@/lib/request-rate-limit';
import { getWebuiImageRetentionStore, resetWebuiImageRetentionStoresForTests } from '@/lib/webui-image-retention-store';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const validFilename = '1781567999000-aaaaaaaaaaaaaaaa-0.png';
const missingFilename = '1781567999001-bbbbbbbbbbbbbbbb-1.webp';
let originalEnv: NodeJS.ProcessEnv;
let originalCwd = '';
let tempDir = '';

beforeEach(async () => {
    originalEnv = { ...process.env };
    originalCwd = process.cwd();
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'image-delete-route-'));
    process.chdir(tempDir);
    delete process.env.APP_PASSWORD;
    // 这些用例用 process.chdir(tempDir) 决定图片目录；外部若导出了 WORKBENCH_ROOT
    // 或 IMAGE_OUTPUT_DIR（容器部署常见），基准目录就会被改到仓库根，用例互相污染。
    delete process.env.WORKBENCH_ROOT;
    delete process.env.IMAGE_OUTPUT_DIR;
    resetWebuiImageRetentionStoresForTests();
});

afterEach(async () => {
    resetWebuiImageRetentionStoresForTests();
    process.chdir(originalCwd);
    await rm(tempDir, { recursive: true, force: true });
    restoreProcessEnv(originalEnv);
});

describe('POST /api/image-delete', { concurrency: false }, () => {
    it('logs one line for a batch of invalid filenames', async () => {
        const { appLogger } = await import('@/lib/app-logger');
        const originalWarn = appLogger.warn.bind(appLogger);
        let warnCalls = 0;
        appLogger.warn = (...args: Parameters<typeof appLogger.warn>) => {
            if (typeof args[0] === 'string' && args[0].includes('无效文件名')) warnCalls += 1;
            originalWarn(...args);
        };
        try {
            const response = await POST(
                jsonRequest({ filenames: ['../a.png', 'b.txt', 'c.gif', 'd/e.png', 'f.jpg.exe'] })
            );
            assert.ok(response.status === 200 || response.status === 207);
            // 一次请求 5 个无效名字只应留 1 条日志（否则 3 个请求就能刷满 300 条日志环）。
            assert.equal(warnCalls, 1);
        } finally {
            appLogger.warn = originalWarn;
        }
    });

    it('refuses a cross-site request before spending the caller write quota', async () => {
        // 速率闸必须排在同源守卫之后：第三方页面一发跨站 POST（简单请求不触发预检）
        // 若先计数再被 403，等于让攻击者随意耗掉受害者自己的删除额度。
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
        const filepath = await writeOutputFile(validFilename);

        const rejected = await POST(crossSiteRequest({ filenames: [validFilename] }));
        assert.equal(rejected.status, 403);

        const response = await POST(jsonRequest({ filenames: [validFilename] }));
        assert.equal(response.status, 200, '一次被同源守卫挡下的跨站请求，不该把合法同源调用挤成 429');
        await assert.rejects(() => access(filepath));
    });

    it('同一来源的写调用超过额度后按 429 拒绝并给出 Retry-After', async () => {
        process.env.VJ_RATE_LIMIT_MAX = '1';
        process.env.VJ_RATE_LIMIT_WINDOW_MS = '60000';
        resetWriteRateLimitWindowsForTests();
        await writeOutputFile(validFilename);
        assert.equal((await POST(jsonRequest({ filenames: [validFilename] }))).status, 200);
        const blocked = await POST(jsonRequest({ filenames: [validFilename] }));
        assert.equal(blocked.status, 429, '写接口此前没有请求速率上限，循环调用能不限速地批量 unlink');
        assert.ok(Number.parseInt(blocked.headers.get('retry-after') ?? '0', 10) >= 1, '429 要给出可退避时间');
        const body = (await blocked.json()) as { retry_after_seconds?: number };
        assert.ok((body.retry_after_seconds ?? 0) >= 1);
    });

    it('deletes a hand-imported image without faking a protection-cleanup failure', async () => {
        // 导入的图片从来不会进自动清理的保护名单，删除时不能因为
        // 「名单里没有这个名字」就回报失败。
        const imported = 'my-imported_photo.png';
        const filepath = await writeOutputFile(imported);

        const response = await POST(jsonRequest({ filenames: [imported] }));
        const body = (await response.json()) as { results: Array<{ filename: string; success: boolean }> };

        assert.equal(response.status, 200);
        assert.deepEqual(body.results, [{ filename: imported, success: true }]);
        await assert.rejects(() => access(filepath));
    });

    it('removes automatic-cleanup protection after deleting an image successfully', async () => {
        const filepath = await writeOutputFile(validFilename);
        const store = await getWebuiImageRetentionStore();
        await store.preserve([validFilename]);

        const response = await POST(jsonRequest({ filenames: [validFilename] }));
        const body = (await response.json()) as {
            results: Array<{ filename: string; success: boolean; error?: string }>;
        };

        assert.equal(response.status, 200);
        assert.deepEqual(body.results, [{ filename: validFilename, success: true }]);
        await assert.rejects(() => access(filepath));
        assert.deepEqual(await store.listPermanentFilenames(), []);
    });

    it('reports a missing file as absent and releases stale automatic-cleanup protection', async () => {
        const store = await getWebuiImageRetentionStore();
        await store.preserve([missingFilename]);

        const response = await POST(jsonRequest({ filenames: [missingFilename] }));
        const body = (await response.json()) as {
            results: Array<{
                filename: string;
                success: boolean;
                fileDeleted?: boolean;
                fileAbsent?: boolean;
                markerRemoved?: boolean;
                error?: string;
            }>;
        };

        assert.equal(response.status, 207);
        assert.deepEqual(body.results, [
            {
                filename: missingFilename,
                success: false,
                fileAbsent: true,
                markerRemoved: true,
                error: '文件不存在。'
            }
        ]);
        assert.deepEqual(await store.listPermanentFilenames(), []);
    });

    it('reports a retention-state cleanup failure after deleting the file', async () => {
        const filepath = await writeOutputFile(validFilename);
        const store = await getWebuiImageRetentionStore();
        await store.preserve([validFilename]);
        const originalRemove = store.remove.bind(store);
        store.remove = async () => {
            throw new Error('expected retention state failure');
        };

        try {
            const response = await POST(jsonRequest({ filenames: [validFilename] }));
            const body = (await response.json()) as {
                results: Array<{
                    filename: string;
                    success: boolean;
                    fileDeleted?: boolean;
                    fileAbsent?: boolean;
                    markerRemoved?: boolean;
                    error?: string;
                }>;
            };

            assert.equal(response.status, 207);
            assert.deepEqual(body.results, [
                {
                    filename: validFilename,
                    success: false,
                    fileDeleted: true,
                    markerRemoved: false,
                    error: '图片已删除，但自动清理保护未能清理。'
                }
            ]);
            await assert.rejects(() => access(filepath));
            assert.deepEqual(await store.listPermanentFilenames(), [validFilename]);
        } finally {
            store.remove = originalRemove;
        }
    });

    it('does not report a stale marker as released when its cleanup fails for an absent file', async () => {
        const store = await getWebuiImageRetentionStore();
        await store.preserve([missingFilename]);
        const originalRemove = store.remove.bind(store);
        store.remove = async () => {
            throw new Error('expected retention state failure');
        };

        try {
            const response = await POST(jsonRequest({ filenames: [missingFilename] }));
            const body = (await response.json()) as {
                results: Array<{
                    filename: string;
                    success: boolean;
                    fileDeleted?: boolean;
                    fileAbsent?: boolean;
                    markerRemoved?: boolean;
                    error?: string;
                }>;
            };

            assert.equal(response.status, 207);
            assert.deepEqual(body.results, [
                {
                    filename: missingFilename,
                    success: false,
                    fileAbsent: true,
                    markerRemoved: false,
                    error: '图片已不存在，但自动清理保护未能清理。'
                }
            ]);
            assert.deepEqual(await store.listPermanentFilenames(), [missingFilename]);
        } finally {
            store.remove = originalRemove;
        }
    });
});

it('rejects a cross-site delete request even when no access code is configured', async () => {
    // 本机部署常见「没设访问码」。此时任何网页都能对 127.0.0.1 发简单请求，
    // 把用户的图片批量删掉，而且删除不可恢复。
    const filepath = await writeOutputFile(validFilename);

    const response = await POST(crossSiteRequest({ filenames: [validFilename] }));

    assert.equal(response.status, 403);
    await assert.doesNotReject(() => access(filepath));
});

it('counts failed access-code attempts so the delete endpoint cannot be used to brute force', async () => {
    process.env.APP_PASSWORD = 'correct-code';
    resetAuthAttemptLimitForTests();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
        const response = await POST(jsonRequest({ filenames: [validFilename], passwordHash: 'deadbeef' }));
        statuses.push(response.status);
    }

    assert.deepEqual(statuses.slice(0, 10), new Array(10).fill(401));
    assert.equal(statuses[10], 429);
    assert.equal(statuses[11], 429);
});

it('still caps guessed codes when a direct client spoofs its IP per request', async () => {
    process.env.APP_PASSWORD = 'correct-code';
    resetAuthAttemptLimitForTests();
    // 直连部署下客户端可以每请求换一个伪造 X-Forwarded-For：来源桶（10 次）
    // 永远打不满。全局兜底桶（10 倍 = 100 次/15 分钟）必须在第 100 次失败后拦下。
    let sawLimit = false;
    for (let attempt = 0; attempt < 105; attempt += 1) {
        const response = await POST(
            jsonRequest(
                { filenames: [validFilename], passwordHash: 'deadbeef' },
                { 'x-forwarded-for': `198.51.100.${Math.floor(attempt / 250)}.${attempt % 250}` }
            )
        );
        if (response.status === 429) {
            sawLimit = true;
            assert.ok(attempt >= 99, `global bucket should only trip at 100 failures, tripped at ${attempt + 1}`);
            break;
        }
    }
    assert.ok(sawLimit, 'spoofed requests must still hit the global bucket');
});

it('rejects a null JSON body with 400 instead of throwing', async () => {
    // null 是合法 JSON：旧代码在配置访问码时会在 .passwordHash 上抛 TypeError（500）。
    process.env.APP_PASSWORD = 'correct-code';
    const response = await POST(
        new NextRequest('http://localhost/api/image-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: 'null'
        })
    );
    assert.equal(response.status, 400);
});

it('rejects an oversized filenames batch', async () => {
    const many = Array.from({ length: 200 }, (_, index) => `17815679990${index}-aaaaaaaaaaaaaaaa-0.png`);

    const response = await POST(jsonRequest({ filenames: many }));

    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: string };
    assert.match(body.error ?? '', /数量/);
});

it('rejects a request body that exceeds the JSON budget', async () => {
    const response = await POST(jsonRequest({ filenames: [validFilename] }, { 'content-length': '10485760' }));

    assert.equal(response.status, 413);
});

it('rejects a chunked request body that exceeds the JSON budget', async () => {
    // 没有 Content-Length 的流式请求不能绕过上限（旧的头检查放行，2MB 会进解析）。
    // 删除接口的上限是 1MB：构造 6×256KB（约 1.5MB）的流。
    const chunk = new Uint8Array(256 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.close();
        }
    });
    const request = new NextRequest('http://localhost/api/image-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: stream,
        duplex: 'half'
    } as never);
    const response = await POST(request);
    assert.equal(response.status, 413);
});

function jsonRequest(body: unknown, extraHeaders: Record<string, string> = {}): NextRequest {
    return new NextRequest('http://localhost/api/image-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body)
    });
}

async function writeOutputFile(filename: string): Promise<string> {
    const outputDir = path.join(tempDir, 'generated-images');
    await mkdir(outputDir, { recursive: true });
    const filepath = path.join(outputDir, filename);
    await writeFile(filepath, 'image');
    return filepath;
}

function restoreProcessEnv(snapshot: NodeJS.ProcessEnv): void {
    for (const key of Object.keys(process.env)) {
        if (!(key in snapshot)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(snapshot)) {
        process.env[key] = value;
    }
}

function crossSiteRequest(body: unknown): NextRequest {
    return new NextRequest('http://localhost/api/image-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host: 'localhost', origin: 'http://evil.example.com' },
        body: JSON.stringify(body)
    });
}
