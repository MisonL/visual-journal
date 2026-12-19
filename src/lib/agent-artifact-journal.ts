import { deleteFileIfExists } from './agent-file-utils';
import type { AgentStateStore } from './agent-state-store';
import { appLogger } from './app-logger';
import { resolveImageOutputDir, resolveWorkbenchRoot } from './server-runtime';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Agent 产物的待清理日志。
 *
 * 产物文件先落盘，产物行后入库：这两步之间进程退出时，清理函数根本没机会
 * 执行，文件就成了没有任何元数据引用的孤儿（默认 WebUI 自动清理是关着的，
 * 也没有别的路径会回收它）。这里把「已写盘但还没确认入库」的文件路径记到
 * 磁盘上：进程重启后按状态库里的产物记录比对，没入库的那些删掉。
 */
const JOURNAL_DIR_NAME = path.join('generated-images', '.agent-artifacts');
const JOURNAL_FILE_NAME = 'pending.json';

type PendingAgentArtifact = {
    filepath: string;
    requestId: string;
    recordedAt: number;
};

let journalWriteChain: Promise<void> = Promise.resolve();

/** 只删图片目录里的文件：日志文件被改坏时不能拿它去删任意路径。 */
function isPathInsideOutputDir(filepath: string, env: Record<string, string | undefined>): boolean {
    const resolvedFilepath = path.resolve(filepath);
    const resolvedOutputDir = resolveImageOutputDir(env);
    return resolvedFilepath.startsWith(`${resolvedOutputDir}${path.sep}`);
}

export function resolveAgentArtifactJournalPath(env: Record<string, string | undefined> = process.env): string {
    return path.join(/* turbopackIgnore: true */ resolveWorkbenchRoot(env), JOURNAL_DIR_NAME, JOURNAL_FILE_NAME);
}

async function readJournalFile(journalPath: string): Promise<PendingAgentArtifact[]> {
    try {
        const raw = await fs.readFile(journalPath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is PendingAgentArtifact => {
            if (typeof item !== 'object' || item === null) return false;
            const candidate = item as Partial<PendingAgentArtifact>;
            return typeof candidate.filepath === 'string' && candidate.filepath.length > 0;
        });
    } catch {
        // 日志文件不存在或损坏：按空队列处理，下一次写入会重建它。
        return [];
    }
}

async function writeJournalFile(journalPath: string, entries: PendingAgentArtifact[]): Promise<void> {
    await fs.mkdir(path.dirname(journalPath), { recursive: true });
    const tmpPath = `${journalPath}.tmp-${process.pid}`;
    await fs.writeFile(tmpPath, JSON.stringify(entries, null, 2), 'utf8');
    await fs.rename(tmpPath, journalPath);
}

/** 串行化日志写入：多个请求同时落盘时不会互相覆盖。 */
function withJournalLock<T>(action: () => Promise<T>): Promise<T> {
    const next = journalWriteChain.then(action, action);
    journalWriteChain = next.then(
        () => undefined,
        () => undefined
    );
    return next;
}

/** 记下一个已写盘、还没确认入库的产物文件。 */
export async function recordPendingAgentArtifact(
    filepath: string,
    requestId: string,
    env: Record<string, string | undefined> = process.env
): Promise<void> {
    const journalPath = resolveAgentArtifactJournalPath(env);
    await withJournalLock(async () => {
        const entries = await readJournalFile(journalPath);
        if (entries.some((entry) => entry.filepath === filepath)) return;
        entries.push({ filepath, requestId, recordedAt: Date.now() });
        await writeJournalFile(journalPath, entries);
    });
}

/** 产物行入库成功后把对应的待清理记录去掉。 */
export async function clearPendingAgentArtifacts(
    filepaths: string[],
    env: Record<string, string | undefined> = process.env
): Promise<void> {
    if (filepaths.length === 0) return;
    const journalPath = resolveAgentArtifactJournalPath(env);
    await withJournalLock(async () => {
        const entries = await readJournalFile(journalPath);
        const remaining = entries.filter((entry) => !filepaths.includes(entry.filepath));
        if (remaining.length === entries.length) return;
        await writeJournalFile(journalPath, remaining);
    });
}

/**
 * 启动恢复：把日志里那些状态库里查不到产物记录的文件删掉。
 * 已经入库的（状态库里有记录）只是日志没来得及清掉，文件要留着。
 */
export async function cleanupPendingAgentArtifacts(
    store: AgentStateStore,
    env: Record<string, string | undefined> = process.env
): Promise<{ deletedCount: number; keptCount: number }> {
    const journalPath = resolveAgentArtifactJournalPath(env);
    const entries = await readJournalFile(journalPath);
    if (entries.length === 0) return { deletedCount: 0, keptCount: 0 };
    let recordedFilepaths: Set<string>;
    try {
        recordedFilepaths = new Set(await store.listArtifactFilepaths());
    } catch (error) {
        appLogger.warn('读取 Agent 产物文件清单失败，待清理日志保持原样。', error);
        return { deletedCount: 0, keptCount: entries.length };
    }
    let deletedCount = 0;
    let keptCount = 0;
    const remaining: PendingAgentArtifact[] = [];
    for (const entry of entries) {
        if (recordedFilepaths.has(entry.filepath)) {
            // 已经入库：文件是正式产物，只是日志没清掉。
            keptCount += 1;
            continue;
        }
        if (!isPathInsideOutputDir(entry.filepath, env)) {
            appLogger.error('待清理的 Agent 产物文件位于图片目录之外，放弃删除。', {
                filepath: entry.filepath
            });
            remaining.push(entry);
            continue;
        }
        try {
            await deleteFileIfExists(entry.filepath);
            deletedCount += 1;
        } catch (error) {
            appLogger.error('启动恢复时删除未入库的 Agent 产物文件失败。', error);
            remaining.push(entry);
        }
    }
    await withJournalLock(async () => {
        const current = await readJournalFile(journalPath);
        const currentPaths = new Set(current.map((entry) => entry.filepath));
        const kept = current.filter((entry) => remaining.some((item) => item.filepath === entry.filepath));
        const merged = kept.filter((entry) => currentPaths.has(entry.filepath));
        await writeJournalFile(journalPath, merged);
    });
    return { deletedCount, keptCount };
}
