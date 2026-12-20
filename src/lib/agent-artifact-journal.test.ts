import {
    cleanupPendingAgentArtifacts,
    recordPendingAgentArtifact,
    resolveAgentArtifactJournalDir
} from './agent-artifact-journal';
import type { AgentStateStore } from './agent-state-store';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

describe('agent artifact pending journal', () => {
    let root = '';
    let env: Record<string, string | undefined> = {};

    let originalWorkbenchRoot: string | undefined;

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'agent-artifact-journal-'));
        env = { WORKBENCH_ROOT: root, IMAGE_OUTPUT_DIR: 'generated-images' };
        // 产物服务用的是进程环境：这里也要指向同一个目录。
        originalWorkbenchRoot = process.env.WORKBENCH_ROOT;
        process.env.WORKBENCH_ROOT = root;
        process.env.IMAGE_OUTPUT_DIR = 'generated-images';
    });

    afterEach(async () => {
        if (originalWorkbenchRoot === undefined) delete process.env.WORKBENCH_ROOT;
        else process.env.WORKBENCH_ROOT = originalWorkbenchRoot;
        await rm(root, { recursive: true, force: true });
    });

    function createStore(
        artifactFilepaths: string[],
        request?: { requestId: string; status: 'pending' | 'running' | 'succeeded' | 'failed' | 'orphaned' }
    ): AgentStateStore {
        return {
            listArtifactFilepaths: async () => artifactFilepaths,
            getRequest: async (requestId: string) =>
                request && request.requestId === requestId
                    ? ({ requestId, status: request.status } as unknown as Awaited<
                          ReturnType<AgentStateStore['getRequest']>
                      >)
                    : undefined
        } as unknown as AgentStateStore;
    }

    it('deletes files that were never recorded as artifacts', async () => {
        const outputDir = path.join(root, 'generated-images');
        await writeFile(path.join(root, 'placeholder'), '');
        const filepath = path.join(outputDir, 'orphan.png');
        await (await import('node:fs/promises')).mkdir(outputDir, { recursive: true });
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        // 超过宽限期才算孤儿：刚记录的可能是另一个进程正在处理的那次请求。
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 1);
        await assert.rejects(() => readFile(filepath));
    });

    it('keeps a journal record it cannot read for now', async () => {
        // 记录暂时读不到（权限、IO 错误）：留着它，下一轮再读。直接删掉
        // 记录，那个产物文件就再也没人回收了。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'orphan.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-unreadable', env);
        const journalDir = resolveAgentArtifactJournalDir(env);
        const entries = await readdir(journalDir);
        assert.equal(entries.length, 1);
        // 用目录占住记录路径：读它会失败（不是「不存在」）。
        await rm(path.join(journalDir, entries[0]));
        await mkdir(path.join(journalDir, entries[0]));
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.skippedCount, 1);
        assert.deepEqual(await readdir(journalDir), entries);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('drops a corrupted journal record', async () => {
        // 记录内容坏了：里面没有可用的产物路径，留着也回收不了什么，
        // 还会一直躺在 pending 目录里。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'orphan.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-corrupt', env);
        const journalDir = resolveAgentArtifactJournalDir(env);
        const entries = await readdir(journalDir);
        assert.equal(entries.length, 1);
        await writeFile(path.join(journalDir, entries[0]), '{ not json');
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.deepEqual(await readdir(journalDir), []);
    });

    it('waits longer than the request TTL when the request record stays unreadable', async () => {
        // 请求还在跑的时候产物行还没入库；TTL 配得越长，这个等待就要越长，
        // 否则会在请求还活着的时候删掉它的文件。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'long-lived.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-long-lived', env);
        const brokenStore = {
            listArtifactFilepaths: async () => [],
            getRequest: async () => {
                throw new Error('request_json 损坏');
            }
        } as unknown as AgentStateStore;
        const longTtlEnv = { ...env, AGENT_REQUEST_TTL_SECONDS: '172800' };
        // 24 小时后、但 TTL 是 48 小时：请求可能还活着，不能删。
        const withinTtl = await cleanupPendingAgentArtifacts(brokenStore, longTtlEnv, Date.now() + 30 * 60 * 60 * 1000);
        assert.equal(withinTtl.deletedCount, 0);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
        // 超过 TTL 的两倍：按孤儿回收。
        const afterTtl = await cleanupPendingAgentArtifacts(brokenStore, longTtlEnv, Date.now() + 200 * 60 * 60 * 1000);
        assert.equal(afterTtl.deletedCount, 1);
        await assert.rejects(() => readFile(filepath));
    });

    it('eventually reclaims the file when the request record stays unreadable', async () => {
        // 状态库读不到这条请求（记录损坏）：不能永远跳过，否则它的产物
        // 文件永远回收不掉。超过额外的宽限期后按孤儿回收。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'unknown-request.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-unknown', env);
        const brokenStore = {
            listArtifactFilepaths: async () => [],
            getRequest: async () => {
                throw new Error('request_json 损坏');
            }
        } as unknown as AgentStateStore;
        // 额外宽限期内：留着。
        const duringGrace = await cleanupPendingAgentArtifacts(brokenStore, env, Date.now() + 60 * 60 * 1000);
        assert.equal(duringGrace.deletedCount, 0);
        assert.equal(duringGrace.skippedCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
        // 超过额外宽限期：按孤儿回收。
        const afterGrace = await cleanupPendingAgentArtifacts(brokenStore, env, Date.now() + 48 * 60 * 60 * 1000);
        assert.equal(afterGrace.deletedCount, 1);
        await assert.rejects(() => readFile(filepath));
    });

    it('keeps the file while its request is still running', async () => {
        // 一个大批次可能十几分钟才落完盘：请求还在跑时产物行还没入库，
        // 这时删掉文件，响应里就会指向一个不存在的文件。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'running.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-running', env);
        const summary = await cleanupPendingAgentArtifacts(
            createStore([], { requestId: 'request-running', status: 'running' }),
            env,
            Date.now() + 60 * 60 * 1000
        );
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.skippedCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('tolerates a journal entry whose file was never created', async () => {
        // 登记发生在写盘之前：进程在写盘前退出时，路径上有文件但记录里没有。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'never-written.png');
        await recordPendingAgentArtifact(filepath, 'request-missing', env);
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        const entries = await readdir(resolveAgentArtifactJournalDir(env));
        assert.deepEqual(entries, []);
    });

    it('keeps recently recorded files so another process can still commit them', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'in-flight.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-inflight', env);
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.skippedCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('keeps files that are recorded as artifacts', async () => {
        const outputDir = path.join(root, 'generated-images');
        await (await import('node:fs/promises')).mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'committed.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-2', env);
        const summary = await cleanupPendingAgentArtifacts(createStore([filepath]), env);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('clears the journal entry when the artifacts are saved', async () => {
        // 产物行入库后，文件已经有元数据引用，不能再被启动恢复当成孤儿删掉。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'committed.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-4', env);
        const saved: string[] = [];
        const store = {
            saveArtifacts: async (artifacts: { filepath: string }[]) => {
                saved.push(...artifacts.map((artifact) => artifact.filepath));
            }
        } as unknown as AgentStateStore;
        const { saveAgentExecutionArtifacts } = await import('./agent-image-service');
        await saveAgentExecutionArtifacts(store, {
            artifacts: [{ filepath }],
            response: { request_id: 'request-4' }
        } as never);
        assert.deepEqual(saved, [filepath]);
        const entries = await readdir(resolveAgentArtifactJournalDir(env));
        assert.deepEqual(entries, []);
    });

    it('drops the journal entry once the artifact is committed', async () => {
        const outputDir = path.join(root, 'generated-images');
        await (await import('node:fs/promises')).mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'committed.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-3', env);
        const { clearPendingAgentArtifacts } = await import('./agent-artifact-journal');
        await clearPendingAgentArtifacts([filepath], env);
        const entries = await readdir(resolveAgentArtifactJournalDir(env));
        assert.deepEqual(entries, []);
    });
});
