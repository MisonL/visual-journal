import { GET, resetHealthProbeCacheForTests } from './route';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

let tempDir = '';
let originalEnv: NodeJS.ProcessEnv;

beforeEach(async () => {
    resetHealthProbeCacheForTests();
    originalEnv = { ...process.env };
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'health-route-'));
    process.env.WORKBENCH_ROOT = tempDir;
    delete process.env.IMAGE_OUTPUT_DIR;
});

afterEach(async () => {
    process.env = originalEnv;
    await rm(tempDir, { recursive: true, force: true });
});

describe('GET /api/health', () => {
    it('reports ok when the output directory is writable', async () => {
        const response = await GET();
        const body = (await response.json()) as { status: string };

        assert.equal(response.status, 200);
        assert.equal(body.status, 'ok');
    });

    it('reports degraded when the output directory cannot be written', async () => {
        // 把预期目录的位置先占成一个普通文件：mkdir 必然失败，
        // 这正是磁盘满或权限错位时探针该报出来的情况。
        await mkdir(tempDir, { recursive: true });
        await writeFile(path.join(tempDir, 'generated-images'), 'not a directory');

        const response = await GET();
        const body = (await response.json()) as { status: string; reason?: string };

        assert.equal(response.status, 503);
        assert.equal(body.status, 'degraded');
        assert.equal(body.reason, 'output_dir_unwritable');
        // 不能把服务器路径回给未认证的调用方。
        assert.doesNotMatch(JSON.stringify(body), new RegExp(tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    });

    it('reports low disk space once the free space drops under the threshold', async () => {
        // 首次探针成功（缓存），随后把阈值抬到远超真实可用空间：不重写盘也应 503。
        const first = await GET();
        assert.equal(first.status, 200);
        resetHealthProbeCacheForTests();
        process.env.VJ_HEALTH_MIN_FREE_MB = String(Number.MAX_SAFE_INTEGER);
        const limited = await GET();
        assert.equal(limited.status, 503);
        assert.equal(((await limited.json()) as { reason?: string }).reason, 'disk_space_low');
        delete process.env.VJ_HEALTH_MIN_FREE_MB;
    });
});
