import {
    cleanupPendingAgentArtifacts,
    resetQuarantineSweepForTests,
    resetUnrecoverableOrphanWarningsForTests,
    setKeepResidueWarnDirLimitForTests,
    recordPendingAgentArtifact,
    resolveAgentArtifactJournalDir
} from './agent-artifact-journal';
import type { AgentStateStore } from './agent-state-store';
import { clearAppLogEntriesForTest, readAppLogEntries } from './app-logger';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
    chmod,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    realpath,
    rm,
    stat,
    symlink,
    utimes,
    writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

describe('agent artifact pending journal', () => {
    let root = '';
    let env: Record<string, string | undefined> = {};

    let originalWorkbenchRoot: string | undefined;

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'agent-artifact-journal-'));
        // macOS 上 /var 是指向 /private/var 的符号链接：先取真实路径，避免
        // 每个用例都被当成「输出目录用了别名写法」。
        root = await realpath(root);
        env = { WORKBENCH_ROOT: root, IMAGE_OUTPUT_DIR: 'generated-images' };
        // 产物服务用的是进程环境：这里也要指向同一个目录。
        resetQuarantineSweepForTests();
        resetUnrecoverableOrphanWarningsForTests();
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

    it('never deletes a file when the request record stays unreadable', async () => {
        // 请求状态读不到：无法证明它结束了、也无法证明文件没入库。删掉可能
        // 丢已交付的产物，所以一律保留并告警，交给人工确认。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'long-lived.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-long-lived', env);
        const brokenStore = {
            listArtifactFilepaths: async () => [],
            hasArtifactFilepath: async () => false,
            getRequest: async () => {
                throw new Error('request_json 损坏');
            }
        } as unknown as AgentStateStore;
        clearAppLogEntriesForTest();
        // unknown 分支不再按时间判断，任何时间点都只保留：多采样几个跨度，
        // 万一将来加回「超过某个期限就删」的回归，这里能打红。
        for (const offset of [30, 48, 200, 30 * 24]) {
            const summary = await cleanupPendingAgentArtifacts(brokenStore, env, Date.now() + offset * 60 * 60 * 1000);
            assert.equal(summary.deletedCount, 0);
            assert.equal(summary.skippedCount, 1);
            assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
        }
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('归属无法确认')
        );
        assert.equal(warnings.length, 1);
    });

    it('falls back to the record file mtime when recordedAt is missing', async () => {
        // recordedAt 缺失被当成 0 的话，两道宽限期全部失效：请求还在跑时
        // 也会删掉它的产物文件。改成拿记录文件的修改时间顶上。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'no-timestamp.png');
        await writeFile(filepath, 'image-bytes');
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        const journalPath = path.join(journalDir, `${crypto.createHash('sha256').update(filepath).digest('hex')}.json`);
        await writeFile(journalPath, JSON.stringify({ filepath, requestId: 'request-1' }));
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.skippedCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('drops a journal record pointing outside the output directory', async () => {
        // 指向图片目录外的记录既不能删文件，也不会变得可删：删掉记录本身，
        // 不要每轮恢复都重试一遍、刷日志。
        const outside = path.join(root, 'outside.png');
        await writeFile(outside, 'image-bytes');
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        const journalPath = path.join(journalDir, `${crypto.createHash('sha256').update(outside).digest('hex')}.json`);
        await writeFile(journalPath, JSON.stringify({ filepath: outside, requestId: 'request-1', recordedAt: 1 }));
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.deepEqual(await readdir(journalDir), []);
        assert.equal(await readFile(outside, 'utf8'), 'image-bytes');
    });

    it('keeps a file whose artifact row is committed between two deletions', async () => {
        // 刷新清单之后、逐条删除之间，并发请求把第二条产物行写进库了：
        // 每条删除前要实时查一次，不能拿同一份快照删到底。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const first = path.join(outputDir, 'first.png');
        const second = path.join(outputDir, 'second.png');
        await writeFile(first, 'first-bytes');
        await writeFile(second, 'second-bytes');
        await recordPendingAgentArtifact(first, 'request-1', env);
        await recordPendingAgentArtifact(second, 'request-1', env);
        const store = createStore([]);
        store.hasArtifactFilepath = async (target: string) => target === second;
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 1);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(second, 'utf8'), 'second-bytes');
        await assert.rejects(() => readFile(first));
    });

    it('keeps the file when its journal record is cleared before deletion', async () => {
        // 产物入库成功后 clearPending 会删掉日志记录：记录不在了就说明
        // 已经入库，文件不能删（即使清单查询还没跟上）。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'committed.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        const journalDir = resolveAgentArtifactJournalDir(env);
        const journalName = (await readdir(journalDir))[0];
        const journalPath = path.join(journalDir, journalName);
        const store = createStore([]);
        let calls = 0;
        store.listArtifactFilepaths = async () => {
            calls += 1;
            // 第二次读清单（删除前刷新）时，入库方把记录清掉了。
            if (calls === 2) await rm(journalPath, { force: true });
            return [];
        };
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('does not sweep .orphan-keep files that were explicitly kept', async () => {
        // 身份不匹配、明确不能删的残留改名为 .orphan-keep-*：清扫不能碰它。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const keepName = `.orphan-keep-${now - 60 * 60 * 1000}-dddddddddddddddd`;
        await writeFile(path.join(outputDir, keepName), 'other-bytes');
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.deepEqual(await readdir(outputDir), [keepName]);
    });

    it('rechecks the path right before deleting so a swapped directory cannot escape', async () => {
        // 收集阶段判过路径之后，目录项可能被换成指向外面的符号链接：删之前
        // 必须按当前状态再判一次。
        const outputDir = path.join(root, 'generated-images');
        const subDir = path.join(outputDir, 'sub');
        await mkdir(subDir, { recursive: true });
        const insideFile = path.join(subDir, 'a.png');
        await writeFile(insideFile, 'image-bytes');
        await recordPendingAgentArtifact(insideFile, 'request-1', env);
        const outsideDir = path.join(root, 'outside');
        await mkdir(outsideDir, { recursive: true });
        const outsideFile = path.join(outsideDir, 'a.png');
        await writeFile(outsideFile, 'outside-bytes');
        let calls = 0;
        const store = createStore([]);
        store.listArtifactFilepaths = async () => {
            calls += 1;
            // 收集阶段结束后、删除前重读清单时，把 sub 换成指向外面的
            // 符号链接：删之前必须按当前状态再判一次路径。
            if (calls === 2) {
                await rm(subDir, { recursive: true, force: true });
                await symlink(outsideDir, subDir);
            }
            return [];
        };
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(await readFile(outsideFile, 'utf8'), 'outside-bytes');
    });

    it('warns about a directory occupying a marker name while its target exists', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const target = `.orphan-delete-${now - 60 * 60 * 1000}-0101010101010101`;
        await writeFile(path.join(outputDir, target), 'quarantine-bytes');
        const markerName = `${target}.verified`;
        await mkdir(path.join(outputDir, markerName));
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        // 同一磁盘异常只报一条：删除分支认出占名后不再重复报。
        const warnings = readAppLogEntries().filter(
            (entry) =>
                entry.level === 'warn' &&
                (entry.message.includes('无法处理的条目') || entry.message.includes('无法自动回收'))
        );
        assert.equal(warnings.length, 1);
    });

    it('warns about a non-file occupying an orphan marker name', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const name = `.orphan-delete-${now - 30 * 60 * 60 * 1000}-efefefefefefefef.verified`;
        await mkdir(path.join(outputDir, name));
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法处理的条目')
        );
        assert.equal(warnings.length, 1);
        assert.equal((await readdir(outputDir)).includes(name), true);
    });

    it('warns about a non-file occupying a marker temp name', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const name = `.orphan-delete-${now - 30 * 60 * 60 * 1000}-dededededededede.verified.tmp-1234-abcd`;
        await mkdir(path.join(outputDir, name));
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法处理的条目')
        );
        assert.equal(warnings.length, 1);
        assert.equal((await readdir(outputDir)).includes(name), true);
    });

    it('warns about a stale marker temp file whose content is not ours', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const name = `.orphan-delete-${now - 30 * 60 * 60 * 1000}-cdcdcdcdcdcdcdcd.verified.tmp-1234-abcd`;
        const tmpPath = path.join(outputDir, name);
        await writeFile(tmpPath, 'not-a-marker');
        const old = new Date(now - 30 * 60 * 60 * 1000);
        await utimes(tmpPath, old, old);
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(name), true);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法处理的条目')
        );
        assert.equal(warnings.length, 1);
    });

    it('keeps an orphan marker whose content is not one of ours', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const markerName = `.orphan-delete-${now - 30 * 60 * 60 * 1000}-abababababababab.verified`;
        const markerPath = path.join(outputDir, markerName);
        await writeFile(markerPath, 'not-a-marker');
        const old = new Date(now - 30 * 60 * 60 * 1000);
        await utimes(markerPath, old, old);
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(markerName), true);
    });

    it('cleans a stale marker temp file left by a crash', async () => {
        // 写标记的临时文件（.verified.tmp-*）崩溃后会留在磁盘上：清扫要认它。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const staleName = `.orphan-delete-${now - 30 * 60 * 60 * 1000}-8888888888888888.verified.tmp-1234-abcd`;
        const freshName = `.orphan-delete-${now}-9999999999999999.verified.tmp-1234-ef01`;
        const markerBytes = JSON.stringify({ size: 1, mtimeMs: 1, ino: 1 });
        await writeFile(path.join(outputDir, staleName), markerBytes);
        await writeFile(path.join(outputDir, freshName), markerBytes);
        const old = new Date(now - 30 * 60 * 60 * 1000);
        await utimes(path.join(outputDir, staleName), old, old);
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const remaining = await readdir(outputDir);
        assert.equal(remaining.includes(staleName), false);
        assert.equal(remaining.includes(freshName), true);
    });

    it('does not warn about keep residues or live markers', async () => {
        // keep 是有意保留的终态；活标记的目标还在。两者都不该报「无法回收」。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const keepName = `.orphan-keep-${now}-aaaaaaaaaaaaaaaa`;
        await writeFile(path.join(outputDir, keepName), 'kept-bytes');
        await writeFile(
            path.join(outputDir, `${keepName}.verified`),
            JSON.stringify({ size: 10, mtimeMs: now, ino: 1, sourcePath: '/x/y.png' })
        );
        // 宽限期内的隔离文件：这轮不处理，也不该告警。
        const quarantineName = `.orphan-delete-${now - 5 * 60 * 1000}-bbbbbbbbbbbbbbbb`;
        await writeFile(path.join(outputDir, quarantineName), 'quarantine-bytes');
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法自动回收')
        );
        assert.equal(warnings.length, 0, '正常条目不应产生无法回收告警');
        const keepNotes = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('保留残留')
        );
        assert.equal(keepNotes.length, 1, '保留残留汇总告警只报一次');
        assert.equal(String(keepNotes[0].context).includes('"count": 1'), true, '汇总里带数量');
        assert.equal((await readdir(outputDir)).includes(quarantineName), true);
        assert.equal((await readdir(outputDir)).includes(keepName), true);
    });

    it('warns about unreadable records and stray files in the journal directory', async () => {
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        await mkdir(path.join(journalDir, 'blocked.json'));
        await writeFile(path.join(journalDir, 'README.txt'), 'not a record');
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法处理的条目')
        );
        const reasons = warnings.map((entry) => JSON.stringify(entry.context));
        assert.equal(warnings.length, 2, '两条异常条目各报一条');
        assert.equal(
            reasons.some((reason) => reason.includes('记录暂时读不到')),
            true
        );
        assert.equal(
            reasons.some((reason) => reason.includes('不是待清理记录')),
            true
        );
    });

    it('does not warn about OS junk in the journal directory', async () => {
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        await writeFile(path.join(journalDir, '.DS_Store'), 'junk');
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法处理的条目')
        );
        assert.equal(warnings.length, 0);
    });

    it('warns when a cleanup path cannot be resolved', async () => {
        // 输出目录解析不出来：记录留着，但长期这样就是永久留盘，要有信号。
        const missingEnv = { WORKBENCH_ROOT: root, IMAGE_OUTPUT_DIR: 'missing-images' };
        await recordPendingAgentArtifact(path.join(root, 'missing-images', 'a.png'), 'request-1', missingEnv);
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), missingEnv, Date.now() + 60 * 60 * 1000);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('路径暂时无法判定')
        );
        assert.equal(warnings.length, 1);
        assert.equal((await readdir(resolveAgentArtifactJournalDir(missingEnv))).length, 1);
    });

    it('warns about a stuck quarantine residue only once per process', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const quarantineName = `.orphan-delete-${now - 60 * 60 * 1000}-eeeeeeeeeeeeeeee`;
        await writeFile(path.join(outputDir, quarantineName), 'quarantine-bytes');
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const first = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法自动回收')
        );
        assert.equal(first.length, 1);
        // 第二轮（下个清扫周期）不应再报同一条。
        clearAppLogEntriesForTest();
        resetQuarantineSweepForTests();
        await cleanupPendingAgentArtifacts(createStore([]), env, now + 60 * 60 * 1000);
        const second = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法自动回收')
        );
        assert.equal(second.length, 0);
    });

    it('never evicts the current directory from the daily warning map', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        await writeFile(path.join(outputDir, `.orphan-keep-${now}-3434343434343434`), 'kept');
        // 上限设成 0：每次插入都触发裁剪。旧实现按插入顺序删最旧键，会把
        // 当前目录自己删掉，同一天第二次清扫就会重复告警。
        setKeepResidueWarnDirLimitForTests(0);
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const first = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('保留残留')
        );
        assert.equal(first.length, 1);
        clearAppLogEntriesForTest();
        resetQuarantineSweepForTests();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const second = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('保留残留')
        );
        assert.equal(second.length, 0);
    });

    it('repeats the keep-residue summary once per day', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const keepName = `.orphan-keep-${now}-1212121212121212`;
        await writeFile(path.join(outputDir, keepName), 'kept');
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const first = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('保留残留')
        );
        assert.equal(first.length, 1);
        // 同一天内再扫一次：不再报（证明不是每轮都报）。
        clearAppLogEntriesForTest();
        resetQuarantineSweepForTests();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const sameDay = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('保留残留')
        );
        assert.equal(sameDay.length, 0);
        clearAppLogEntriesForTest();
        resetQuarantineSweepForTests();
        await cleanupPendingAgentArtifacts(createStore([]), env, now + 25 * 60 * 60 * 1000);
        const second = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('保留残留')
        );
        assert.equal(second.length, 1);
    });

    it('warns about an aged quarantine file whose marker is missing', async () => {
        // 过了宽限期、但没有任何可信标记：清不了，必须让人知道。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const quarantineName = `.orphan-delete-${now - 60 * 60 * 1000}-dddddddddddddddd`;
        await writeFile(path.join(outputDir, quarantineName), 'quarantine-bytes');
        clearAppLogEntriesForTest();
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('无法自动回收')
        );
        assert.equal(warnings.length, 1);
        assert.equal((await readdir(outputDir)).includes(quarantineName), true);
    });

    it('cleans keep and legacy marker temp files after the grace period', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const old = new Date(now - 30 * 60 * 60 * 1000);
        const names = [
            `.orphan-keep-${now - 30 * 60 * 60 * 1000}-cccccccccccccccc.verified.tmp-1234-abcd`,
            `.orphan-delete-0123456789abcdef.verified.tmp-1234-ef01`
        ];
        for (const name of names) {
            const target = path.join(outputDir, name);
            await writeFile(target, JSON.stringify({ size: 1, mtimeMs: 1, ino: 1 }));
            await utimes(target, old, old);
        }
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const remaining = await readdir(outputDir);
        for (const name of names) assert.equal(remaining.includes(name), false);
    });

    it('cleans a legacy marker whose target file is gone', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const markerName = '.orphan-delete-0123456789abcdef.verified';
        const markerPath = path.join(outputDir, markerName);
        await writeFile(markerPath, JSON.stringify({ size: 1, mtimeMs: 1, ino: 1 }));
        const old = new Date(now - 30 * 60 * 60 * 1000);
        await utimes(markerPath, old, old);
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(markerName), false);
    });

    it('sweeps each output directory with its own throttle', async () => {
        // 节流按目录计：服务两个输出目录时，先扫的那个不能把另一个压住。
        const now = Date.now();
        const staleName = `.orphan-delete-${now - 60 * 60 * 1000}-7777777777777777`;
        const makeStale = async (dirRoot: string, outputName: string) => {
            const outputDir = path.join(dirRoot, outputName);
            await mkdir(outputDir, { recursive: true });
            const tmpPath = path.join(outputDir, staleName);
            await writeFile(tmpPath, 'stale-bytes');
            const fileStat = await stat(tmpPath);
            await writeFile(
                `${tmpPath}.verified`,
                JSON.stringify({ size: fileStat.size, mtimeMs: fileStat.mtimeMs, ino: fileStat.ino })
            );
            return { env: { WORKBENCH_ROOT: dirRoot, IMAGE_OUTPUT_DIR: outputName }, outputDir };
        };
        const firstRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-artifact-sweep-a-'));
        const secondRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-artifact-sweep-b-'));
        try {
            const first = await makeStale(firstRoot, 'images');
            const second = await makeStale(secondRoot, 'images');
            await cleanupPendingAgentArtifacts(createStore([]), first.env, now);
            await cleanupPendingAgentArtifacts(createStore([]), second.env, now);
            assert.deepEqual(await readdir(first.outputDir), []);
            assert.deepEqual(await readdir(second.outputDir), []);
        } finally {
            await rm(firstRoot, { recursive: true, force: true });
            await rm(secondRoot, { recursive: true, force: true });
        }
    });

    it('sweeps a stale quarantine file whose digest matches the marker', async () => {
        // 正向路径：标记里的摘要和磁盘内容一致才允许删。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const name = `.orphan-delete-${now - 60 * 60 * 1000}-5555555555555555`;
        const tmpPath = path.join(outputDir, name);
        const content = 'sweep-me-bytes';
        await writeFile(tmpPath, content);
        const fileStat = await stat(tmpPath);
        const digest = crypto.createHash('sha256').update(content).digest('hex');
        await writeFile(
            `${tmpPath}.verified`,
            JSON.stringify({ size: fileStat.size, mtimeMs: fileStat.mtimeMs, ino: fileStat.ino, sha256: digest })
        );
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const remaining = await readdir(outputDir);
        assert.equal(remaining.includes(name), false);
        assert.equal(remaining.includes(`${name}.verified`), false);
    });

    it('cleans an expired marker whose target file is gone', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const markerName = `.orphan-delete-${now - 25 * 60 * 60 * 1000}-6666666666666666.verified`;
        const markerPath = path.join(outputDir, markerName);
        await writeFile(markerPath, JSON.stringify({ size: 1, mtimeMs: 1, ino: 0 }));
        const old = new Date(now - 25 * 60 * 60 * 1000);
        await utimes(markerPath, old, old);
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(markerName), false);
    });

    it('does not sweep a file whose digest no longer matches the marker', async () => {
        // 同大小、同修改时间、同 inode，但内容被原地改过：摘要对不上不删。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const name = `.orphan-delete-${now - 60 * 60 * 1000}-3333333333333333`;
        const tmpPath = path.join(outputDir, name);
        await writeFile(tmpPath, 'original-content');
        const fileStat = await stat(tmpPath);
        await writeFile(
            `${tmpPath}.verified`,
            JSON.stringify({
                size: fileStat.size,
                mtimeMs: fileStat.mtimeMs,
                ino: fileStat.ino,
                sha256: '0'.repeat(64)
            })
        );
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(name), true);
    });

    it('keeps a fresh marker whose target file does not exist yet', async () => {
        // 标记在改名之前写好：rename 还没执行时，目标临时名当然不存在，
        // 这时不能把标记当孤儿清掉。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const markerName = `.orphan-delete-${now}-4444444444444444.verified`;
        await writeFile(path.join(outputDir, markerName), JSON.stringify({ size: 1, mtimeMs: 1, ino: 1 }));
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(markerName), true);
    });

    it('keeps sweeping after a marker whose content is not an object', async () => {
        // 恶意的/损坏的标记内容是 null：读它不能抛异常拖死整轮清扫。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const staleName = `.orphan-delete-${now - 60 * 60 * 1000}-1111111111111111`;
        const brokenName = `.orphan-delete-${now - 60 * 60 * 1000}-2222222222222222`;
        await writeFile(path.join(outputDir, staleName), 'stale-bytes');
        const staleStat = await stat(path.join(outputDir, staleName));
        await writeFile(
            path.join(outputDir, `${staleName}.verified`),
            JSON.stringify({ size: staleStat.size, mtimeMs: staleStat.mtimeMs, ino: staleStat.ino })
        );
        await writeFile(path.join(outputDir, brokenName), 'broken-bytes');
        await writeFile(path.join(outputDir, `${brokenName}.verified`), 'null');
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const remaining = await readdir(outputDir);
        assert.equal(remaining.includes(staleName), false);
        assert.equal(remaining.includes(brokenName), true);
    });

    it('does not sweep a quarantine file whose identity does not match its marker', async () => {
        // 标记里记的是原来那个文件的身份；临时名下的文件被换过（身份对
        // 不上）就不能删，那可能是别的批次的结果。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const name = `.orphan-delete-${now - 60 * 60 * 1000}-ffffffffffffffff`;
        const tmpPath = path.join(outputDir, name);
        await writeFile(tmpPath, 'swapped-bytes');
        const fileStat = await stat(tmpPath);
        await writeFile(
            `${tmpPath}.verified`,
            JSON.stringify({ size: fileStat.size, mtimeMs: fileStat.mtimeMs + 1000, ino: fileStat.ino })
        );
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        assert.equal((await readdir(outputDir)).includes(name), true);
    });

    it('falls back to a final manifest read when the store has no single-file query', async () => {
        // 存储实现没有 hasArtifactFilepath：终局复查要退回重读清单，不能跳过。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'late.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        let calls = 0;
        const store = createStore([]);
        store.listArtifactFilepaths = async () => {
            calls += 1;
            // 开头快照、删除前刷新都没有；终局复查那一次才有。
            return calls >= 3 ? [filepath] : [];
        };
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('reloads the manifest once for the whole batch instead of per file', async () => {
        // 多个待清理记录：整轮清理读两次清单（开头快照 + 删除前刷新），
        // 不会每个文件都重读整张清单。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepaths = ['one.png', 'two.png', 'three.png'].map((name) => path.join(outputDir, name));
        for (const filepath of filepaths) {
            await writeFile(filepath, 'image-bytes');
            await recordPendingAgentArtifact(filepath, 'request-1', env);
        }
        let listCalls = 0;
        const store = createStore([]);
        store.listArtifactFilepaths = async () => {
            listCalls += 1;
            return [];
        };
        store.hasArtifactFilepath = async () => false;
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 3);
        assert.equal(listCalls, 2);
    });

    it('keeps a file whose artifact row was saved after the snapshot was read', async () => {
        // 删除前再查一次产物清单：快照之后、删除之前产物行可能已经入库，
        // 那时删掉文件会让刚交付的响应指向不存在的文件。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'just-saved.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        // 第一次查清单（快照）还没有，第二次查（删除前）已经有了。
        const store = createStore([]);
        let calls = 0;
        store.listArtifactFilepaths = async () => {
            calls += 1;
            return calls === 1 ? [] : [filepath];
        };
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('does not delete through a symlink that escapes the output directory', async () => {
        // 输出目录里放一个指向外面的符号链接子目录：字面前缀看着在目录里，
        // realpath 却在外面。这种记录不能删。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const outsideDir = path.join(root, 'outside');
        await mkdir(outsideDir, { recursive: true });
        const outsideFile = path.join(outsideDir, 'victim.png');
        await writeFile(outsideFile, 'victim-bytes');
        await symlink(outsideDir, path.join(outputDir, 'link'));
        const throughLink = path.join(outputDir, 'link', 'victim.png');
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        const journalPath = path.join(
            journalDir,
            `${crypto.createHash('sha256').update(throughLink).digest('hex')}.json`
        );
        await writeFile(journalPath, JSON.stringify({ filepath: throughLink, requestId: '', recordedAt: 1 }));
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(await readFile(outsideFile, 'utf8'), 'victim-bytes');
    });

    it('keeps the file when the manifest uses another symlink spelling', async () => {
        // 同一条路径在清单里换了一种符号链接写法：字面比不出来，realpath
        // 规范化后是同一个文件，不能删。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'a.png');
        await writeFile(filepath, 'image-bytes');
        await symlink(root, path.join(root, 'current'));
        const aliasedPath = path.join(root, 'current', 'generated-images', 'a.png');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        const store = createStore([aliasedPath]);
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('keeps the file when an aliased manifest path cannot be resolved right now', async () => {
        // 清单里的候选路径此刻解析不出来（符号链接被临时移走）：不能证明
        // 它不是同一个文件，按「已入库」保留，不能删已交付的产物。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'a.png');
        await writeFile(filepath, 'image-bytes');
        await symlink(root, path.join(root, 'current'));
        const aliasedPath = path.join(root, 'current', 'generated-images', 'a.png');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        await rm(path.join(root, 'current'));
        const summary = await cleanupPendingAgentArtifacts(
            createStore([aliasedPath]),
            env,
            Date.now() + 60 * 60 * 1000
        );
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 0);
        assert.equal(summary.skippedCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
        assert.equal((await readdir(resolveAgentArtifactJournalDir(env))).length, 1);
    });

    it('drops the record when the file parent directory no longer exists', async () => {
        // 父目录都不存在了：这个文件不可能还在，记录清掉，不要永远留着。
        const missingParent = path.join(root, 'generated-images', 'gone', 'a.png');
        await mkdir(path.join(root, 'generated-images'), { recursive: true });
        await recordPendingAgentArtifact(missingParent, 'request-1', env);
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal((await readdir(resolveAgentArtifactJournalDir(env))).length, 0);
    });

    it('rechecks the artifact state right before unlinking', async () => {
        // 中间那几次 await 期间并发请求可能刚入库：unlink 前要再确认一次。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'late.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        const store = createStore([]);
        let calls = 0;
        store.hasArtifactFilepath = async () => {
            calls += 1;
            // 第一次（删除前主检查）还没入库，最后一次（unlink 前）入库了。
            return calls >= 2;
        };
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(summary.skippedCount, 0);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('refreshes the manifest at most once per cleanup even with several aliases', async () => {
        // 多条别名候选：额外刷新只做一次，不能按候选数重读清单。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        await symlink(root, path.join(root, 'current'));
        for (const name of ['one.png', 'two.png']) {
            await writeFile(path.join(outputDir, name), 'image-bytes');
            await recordPendingAgentArtifact(path.join(root, 'current', 'generated-images', name), 'request-1', env);
        }
        let calls = 0;
        const store = createStore([]);
        store.listArtifactFilepaths = async () => {
            calls += 1;
            return [];
        };
        store.hasArtifactFilepath = async () => false;
        await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(calls, 3);
    });

    it('refreshes the manifest for an aliased path before deleting', async () => {
        // 记录用的是符号链接写法，库在快照之后用规范写法把它入库了：
        // 删除前要重读一次清单，按 realpath 认出来，不能删。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'a.png');
        await writeFile(filepath, 'image-bytes');
        await symlink(root, path.join(root, 'current'));
        const aliasedRecord = path.join(root, 'current', 'generated-images', 'a.png');
        await recordPendingAgentArtifact(aliasedRecord, 'request-1', env);
        let calls = 0;
        const store = createStore([]);
        store.listArtifactFilepaths = async () => {
            calls += 1;
            // 开头快照和删除前的第一次刷新都还没有；别名重读（第三次）
            // 才看到并发写进来的行。
            return calls >= 3 ? [filepath] : [];
        };
        const summary = await cleanupPendingAgentArtifacts(store, env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.keptCount, 1);
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('keeps the journal when the parent directory cannot be resolved temporarily', async () => {
        // 父目录解析失败但文件其实还在（EACCES 之类）：不能当成目录不存在
        // 把记录删掉，否则权限恢复后孤儿没人管。
        const outputDir = path.join(root, 'generated-images');
        // locked 下面再套一层：realpath 解析子目录必须经过 locked 的 x
        // 权限，chmod 000 后才会真的抛 EACCES。
        const lockedDir = path.join(outputDir, 'locked');
        const lockedSubdir = path.join(lockedDir, 'sub');
        await mkdir(lockedSubdir, { recursive: true });
        const filepath = path.join(lockedSubdir, 'a.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-1', env);
        if (process.getuid && process.getuid() !== 0) {
            // 父目录没有执行权限：realpath 抛 EACCES（文件其实还在）。
            await chmod(lockedDir, 0o000);
            try {
                const summary = await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
                assert.equal(summary.skippedCount, 1);
                assert.equal(summary.deletedCount, 0);
            } finally {
                await chmod(lockedDir, 0o755);
            }
        }
        assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
    });

    it('keeps the journal record when the output directory cannot be resolved', async () => {
        // 输出目录解析不出来（目录不存在）：下不了「在目录外」的结论，
        // 不能把记录删掉。
        const missingEnv = { WORKBENCH_ROOT: root, IMAGE_OUTPUT_DIR: 'missing-images' };
        await recordPendingAgentArtifact(path.join(root, 'missing-images', 'a.png'), 'request-1', missingEnv);
        const summary = await cleanupPendingAgentArtifacts(createStore([]), missingEnv, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 0);
        assert.equal(summary.skippedCount, 1);
        assert.equal((await readdir(resolveAgentArtifactJournalDir(missingEnv))).length, 1);
    });

    it('does not delete through a symlink followed by dot-dot', async () => {
        // <输出目录>/link 指向外面的子目录，<输出目录>/link/../victim 按内核
        // 语义在外面。path.resolve 会把 .. 词法折叠掉，判成目录内——不能
        // 先折叠再判。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const outsideDir = path.join(root, 'outside');
        await mkdir(path.join(outsideDir, 'sub'), { recursive: true });
        const victim = path.join(outsideDir, 'victim.png');
        await writeFile(victim, 'victim-bytes');
        await symlink(path.join(outsideDir, 'sub'), path.join(outputDir, 'link'));
        // 用字符串拼，不能让 path.join 提前把 .. 规范化掉。
        const sneaky = `${outputDir}/link/../victim.png`;
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        const journalPath = path.join(journalDir, `${crypto.createHash('sha256').update(sneaky).digest('hex')}.json`);
        await writeFile(journalPath, JSON.stringify({ filepath: sneaky, requestId: '', recordedAt: 1 }));
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(await readFile(victim, 'utf8'), 'victim-bytes');
    });

    it('treats a symlink inside the output directory that points outside as inside', async () => {
        // 删目录项删的是链接本身，不跟随最后一级符号链接：目录内一个指向
        // 外面的链接，删掉自己是安全的，记录不该被当成目录外丢掉。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const outsideFile = path.join(root, 'target.png');
        await writeFile(outsideFile, 'target-bytes');
        const linkPath = path.join(outputDir, 'evil.png');
        await symlink(outsideFile, linkPath);
        await recordPendingAgentArtifact(linkPath, 'request-1', env);
        const summary = await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(summary.deletedCount, 1);
        assert.equal((await readdir(outputDir)).includes('evil.png'), false);
        // 目标文件不归我们删。
        assert.equal(await readFile(outsideFile, 'utf8'), 'target-bytes');
    });

    it('does not delete a symlink outside the output directory that points inside', async () => {
        // 反过来：目录外的链接指向目录内的文件。删它删的是目录外的条目，
        // 不能删。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const insideFile = path.join(outputDir, 'a.png');
        await writeFile(insideFile, 'image-bytes');
        const outsideLink = path.join(root, 'outside-link.png');
        await symlink(insideFile, outsideLink);
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        const journalPath = path.join(
            journalDir,
            `${crypto.createHash('sha256').update(outsideLink).digest('hex')}.json`
        );
        await writeFile(journalPath, JSON.stringify({ filepath: outsideLink, requestId: '', recordedAt: 1 }));
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        assert.equal(await readFile(insideFile, 'utf8'), 'image-bytes');
        assert.equal((await readdir(root)).includes('outside-link.png'), true);
    });

    it('sweeps up abandoned quarantine files left by a crashed process', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const now = Date.now();
        const staleName = `.orphan-delete-${now - 60 * 60 * 1000}-aaaaaaaaaaaaaaaa`;
        const freshName = `.orphan-delete-${now}-bbbbbbbbbbbbbbbb`;
        const stale = path.join(outputDir, staleName);
        const fresh = path.join(outputDir, freshName);
        const writeMarker = async (target: string) => {
            const fileStat = await stat(target);
            await writeFile(
                `${target}.verified`,
                JSON.stringify({ size: fileStat.size, mtimeMs: fileStat.mtimeMs, ino: fileStat.ino })
            );
        };
        await writeFile(stale, 'stale-bytes');
        await writeFile(fresh, 'fresh-bytes');
        // 老文件刚改名过来（修改时间很旧，但改名时间就是现在）：名字里
        // 的时间戳才是改名时间，这种文件不能当成陈旧残留清掉。
        const old = new Date(now - 60 * 60 * 1000);
        await utimes(stale, old, old);
        // 标记写在 utimes 之后：它记录的是最终的身份。
        await writeMarker(stale);
        await writeMarker(fresh);
        const freshRenamedNow = `.orphan-delete-${now}-cccccccccccccccc`;
        await writeFile(path.join(outputDir, freshRenamedNow), 'old-content-new-name');
        await utimes(path.join(outputDir, freshRenamedNow), old, old);
        await writeMarker(path.join(outputDir, freshRenamedNow));
        // 没有身份核对标记的临时名（改名后、核对前崩溃）：可能是别的
        // 批次的文件，清扫不能碰。
        const unverified = `.orphan-delete-${now - 60 * 60 * 1000}-eeeeeeeeeeeeeeee`;
        await writeFile(path.join(outputDir, unverified), 'unverified-bytes');
        await cleanupPendingAgentArtifacts(createStore([]), env, now);
        const remaining = (await readdir(outputDir)).sort();
        assert.deepEqual(
            remaining,
            [`${freshName}.verified`, `${freshRenamedNow}.verified`, freshName, freshRenamedNow, unverified].sort()
        );
    });

    it('clamps a future recordedAt instead of skipping the record forever', async () => {
        // recordedAt 写成很远的未来：以前 now - recordedAt 永远是负数，
        // 记录每轮都按「刚记录不久」跳过，永远回收不掉。
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'future.png');
        await writeFile(filepath, 'image-bytes');
        const journalDir = resolveAgentArtifactJournalDir(env);
        await mkdir(journalDir, { recursive: true });
        const journalPath = path.join(journalDir, `${crypto.createHash('sha256').update(filepath).digest('hex')}.json`);
        await writeFile(journalPath, JSON.stringify({ filepath, requestId: '', recordedAt: 1e308 }));
        await cleanupPendingAgentArtifacts(createStore([]), env, Date.now() + 60 * 60 * 1000);
        await assert.rejects(() => readFile(filepath));
    });

    it('keeps the file and warns once when the request record stays unreadable', async () => {
        const outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        const filepath = path.join(outputDir, 'unknown-request.png');
        await writeFile(filepath, 'image-bytes');
        await recordPendingAgentArtifact(filepath, 'request-unknown', env);
        const brokenStore = {
            listArtifactFilepaths: async () => [],
            hasArtifactFilepath: async () => false,
            getRequest: async () => {
                throw new Error('request_json 损坏');
            }
        } as unknown as AgentStateStore;
        clearAppLogEntriesForTest();
        for (const offset of [1, 48, 200, 24 * 30]) {
            const summary = await cleanupPendingAgentArtifacts(brokenStore, env, Date.now() + offset * 60 * 60 * 1000);
            assert.equal(summary.deletedCount, 0);
            assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
        }
        const warnings = readAppLogEntries().filter(
            (entry) => entry.level === 'warn' && entry.message.includes('归属无法确认')
        );
        assert.equal(warnings.length, 1);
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
