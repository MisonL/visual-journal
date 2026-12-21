import { deleteFileIfExists } from './agent-file-utils';
import type { AgentStateStore } from './agent-state-store';
import { appLogger } from './app-logger';
import {
    isLegacyOrphanDeleteName,
    isOrphanKeepName,
    isOrphanMarkerName,
    isOrphanMarkerTmpName,
    ORPHAN_MARKER_SUFFIX,
    ORPHAN_MARKER_TMP_MARK,
    parseOrphanDeleteRenamedAt
} from './orphan-file-naming';
import { resolveImageOutputDir, resolveWorkbenchRoot } from './server-runtime';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Agent 产物的待清理日志。
 *
 * 产物文件先落盘，产物行后入库：这两步之间进程退出时，清理函数根本没机会
 * 执行，文件就成了没有任何元数据引用的孤儿（默认 WebUI 自动清理是关着的，
 * 也没有别的路径会回收它）。这里把「已写盘但还没确认入库」的文件路径记到
 * 磁盘上：进程重启后按状态库里的产物记录比对，没入库的那些删掉。
 *
 * 每个待清理文件一个记录文件（不是一个共享的清单文件）：多个进程共享输出
 * 目录时（滚动重启），共享清单的读改写会互相覆盖，单文件记录不会。
 */
const JOURNAL_DIR_NAME = path.join('generated-images', '.agent-artifacts', 'pending');

type PendingAgentArtifact = {
    filepath: string;
    requestId: string;
    recordedAt: number;
};

/**
 * 刚记录的产物不马上删：另一个进程可能正在落盘、还没入库产物行，
 * 启动恢复把它当成孤儿删掉，那次请求就变成「元数据有、文件没了」。
 * 超过这个时间还没入库的，才当作真正的孤儿回收。
 */
const PENDING_AGENT_ARTIFACT_GRACE_MS = 15 * 60 * 1000;
/**
 * 状态库读不到这条请求时的额外宽限期：正常请求的状态随时能读到，
 * 读不到说明记录本身有问题，超过这个时间还没恢复就按孤儿回收。
 *
 * 这个时间要盖过请求自己的存活上限（TTL，可配置）：请求还在跑的时候
 * 产物行还没入库，那段时间里不能删它的文件。TTL 配得越长，这里就越长。
 */
export function resolveAgentArtifactJournalDir(env: Record<string, string | undefined> = process.env): string {
    return path.join(/* turbopackIgnore: true */ resolveWorkbenchRoot(env), JOURNAL_DIR_NAME);
}

function resolveJournalFilePath(filepath: string, env: Record<string, string | undefined>): string {
    const digest = crypto.createHash('sha256').update(filepath).digest('hex');
    return path.join(resolveAgentArtifactJournalDir(env), `${digest}.json`);
}

type PendingAgentArtifactRead =
    | { kind: 'record'; record: PendingAgentArtifact }
    /** 暂时读不到（权限、IO 错误）：留着，下一轮再读。 */
    | { kind: 'unreadable' }
    /** 内容坏了：里面没有可用的产物路径，留着也回收不了什么。 */
    | { kind: 'corrupted' }
    | { kind: 'missing' };

async function readPendingAgentArtifact(journalPath: string): Promise<PendingAgentArtifactRead> {
    let raw: string;
    try {
        raw = await fs.readFile(journalPath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
        // 读不到（权限、IO 错误）不等于记录坏了：留着它，下一轮再读。
        return { kind: 'unreadable' };
    }
    try {
        const parsed = JSON.parse(raw) as Partial<PendingAgentArtifact>;
        if (typeof parsed.filepath !== 'string' || parsed.filepath.length === 0) return { kind: 'corrupted' };
        return {
            kind: 'record',
            record: {
                filepath: parsed.filepath,
                requestId: typeof parsed.requestId === 'string' ? parsed.requestId : '',
                recordedAt: typeof parsed.recordedAt === 'number' ? parsed.recordedAt : 0
            }
        };
    } catch {
        return { kind: 'corrupted' };
    }
}

/** 记下一个已写盘、还没确认入库的产物文件。 */
export async function recordPendingAgentArtifact(
    filepath: string,
    requestId: string,
    env: Record<string, string | undefined> = process.env
): Promise<void> {
    const journalPath = resolveJournalFilePath(filepath, env);
    await fs.mkdir(path.dirname(journalPath), { recursive: true });
    const payload: PendingAgentArtifact = { filepath, requestId, recordedAt: Date.now() };
    const tmpPath = `${journalPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
        await fs.rename(tmpPath, journalPath);
    } catch (error) {
        // 写临时文件或改名失败：把临时文件清掉，不留半截记录在目录里。
        await deleteFileIfExists(tmpPath).catch(() => false);
        throw error;
    }
}

/** 产物行入库成功后把对应的待清理记录去掉。 */
export async function clearPendingAgentArtifacts(
    filepaths: string[],
    env: Record<string, string | undefined> = process.env
): Promise<void> {
    if (filepaths.length === 0) return;
    await Promise.all(
        filepaths.map(async (filepath) => {
            await deleteFileIfExists(resolveJournalFilePath(filepath, env)).catch(() => false);
        })
    );
}

/**
 * 只删图片目录里的文件：记录文件被改坏时不能拿它去删任意路径。
 *
 * 字面前缀比较不够：输出目录可能是符号链接写法，目录里也可能有指向外面的
 * 符号链接子目录。两边都取 realpath 再比。
 */
type OutputDirVerdict = 'inside' | 'outside' | 'indeterminate' | 'missing';

/**
 * 判断待删除的目录项是不是在输出目录里。
 *
 * 看的是「待删目录项的父目录」的 realpath，不是文件内容的 realpath：
 * unlink 删的是目录项本身，不跟随最后一级符号链接。目录内一个指向外面
 * 的符号链接删掉它自己是安全的；目录外一个指向里面的符号链接去删它就是
 * 删了目录外的条目。
 *
 * 父目录不存在时文件也不可能存在（目录项得在某个目录里）：如果字面上
 * 就在输出目录内，返回 missing 让记录被清掉；否则下不了结论。
 */
async function isPathInsideOutputDir(
    filepath: string,
    env: Record<string, string | undefined>
): Promise<OutputDirVerdict> {
    const resolvedOutputDir = path.resolve(resolveImageOutputDir(env));
    const realOutputDir = await fs.realpath(resolvedOutputDir).catch(() => undefined);
    if (realOutputDir === undefined) {
        // 输出目录解析不出来（暂时读不到、目录不存在）：下不了结论。
        return 'indeterminate';
    }
    // 不要先用 path.resolve 把 .. 词法折叠掉：内核解析 unlink 时是先展开
    // 符号链接再处理 ..（<输出目录>/link/../victim 实际在目录外），词法折叠
    // 会把它算成 <输出目录>/victim，把越界路径判成目录内。
    let realParentDir: string | undefined;
    let parentErrorCode: string | undefined;
    try {
        realParentDir = await fs.realpath(path.dirname(filepath));
    } catch (error) {
        parentErrorCode = (error as NodeJS.ErrnoException).code;
    }
    if (realParentDir === undefined) {
        // 只有「路径不存在」类错误才能说父目录没了；EACCES/EIO 这类暂时性
        // 失败下不了结论，不能把记录删掉（恢复权限后孤儿就没人管了）。
        if (parentErrorCode !== 'ENOENT' && parentErrorCode !== 'ENOTDIR') return 'indeterminate';
        const lexical = path.resolve(filepath);
        if (!lexical.startsWith(`${resolvedOutputDir}${path.sep}`)) return 'indeterminate';
        // 字面上就在输出目录内、父目录又解析不出来：这个路径上不会有文件，
        // 记录删掉。输出目录本身不可用时更早就会拿到 indeterminate（挂载
        // 点/盘不在的情况在上一层已经兜住）。
        return 'missing';
    }
    return realParentDir === realOutputDir || realParentDir.startsWith(`${realOutputDir}${path.sep}`)
        ? 'inside'
        : 'outside';
}

/**
 * 同一个文件在清单里可能是另一种符号链接写法（比如 /srv/current 指向
 * /srv/data）：字面比较对不上时，按 realpath 规范化后再比一次。
 */
type CanonicalMatch = 'match' | 'no-match' | 'indeterminate';

async function matchesByCanonicalPath(snapshot: Set<string>, filepath: string): Promise<CanonicalMatch> {
    const basename = path.basename(filepath);
    const targetParent = await fs.realpath(path.dirname(filepath)).catch(() => undefined);
    if (targetParent === undefined) return 'indeterminate';
    for (const candidate of snapshot) {
        if (path.basename(candidate) !== basename) continue;
        const candidateParent = await fs.realpath(path.dirname(candidate)).catch(() => undefined);
        // 候选路径此刻解析不出来：无法排除它就是同一个文件，下不了结论，
        // 记录和文件都留着，下一轮再看。
        if (candidateParent === undefined) return 'indeterminate';
        if (candidateParent === targetParent) return 'match';
    }
    return 'no-match';
}

/**
 * 这次请求还在跑吗。
 *
 * 返回三种结果：
 * - running：还在跑，不能删它的产物文件。
 * - not-running：请求已经结束（成功、失败或已清理），产物文件可以回收。
 * - unknown：状态库读不到这条请求（记录损坏等）。这时按「还在跑」处理，
 *   但不能永远这样：记录坏掉的请求会让它的产物文件永远回收不掉。
 *   所以 unknown 时给一个更长的宽限期，超过之后按孤儿回收。
 */
async function isRequestStillRunning(
    store: AgentStateStore,
    requestId: string
): Promise<'running' | 'not-running' | 'unknown'> {
    if (!requestId) return 'not-running';
    let record: Awaited<ReturnType<AgentStateStore['getRequest']>>;
    try {
        record = await store.getRequest(requestId);
    } catch {
        return 'unknown';
    }
    if (!record) return 'not-running';
    return record.status === 'pending' || record.status === 'running' ? 'running' : 'not-running';
}

/**
 * 启动恢复：把记录里那些状态库里查不到产物记录的文件删掉。
 * 已经入库的（状态库里有记录）只是记录没来得及清掉，文件要留着。
 */
export async function cleanupPendingAgentArtifacts(
    store: AgentStateStore,
    env: Record<string, string | undefined> = process.env,
    now: number = Date.now()
): Promise<{ deletedCount: number; keptCount: number; skippedCount: number }> {
    const journalDir = resolveAgentArtifactJournalDir(env);
    let entries: string[];
    try {
        entries = await fs.readdir(journalDir);
    } catch {
        entries = [];
    }
    let deletedCount = 0;
    let keptCount = 0;
    let skippedCount = 0;
    if (entries.length === 0) {
        deletedCount += await cleanupAbandonedQuarantineFiles(env, now);
        return { deletedCount, keptCount, skippedCount };
    }
    let recordedFilepaths: Set<string>;
    try {
        recordedFilepaths = new Set(await store.listArtifactFilepaths());
    } catch (error) {
        appLogger.warn('读取 Agent 产物文件清单失败，待清理记录保持原样。', error);
        deletedCount += await cleanupAbandonedQuarantineFiles(env, now);
        return { deletedCount, keptCount, skippedCount: entries.length };
    }
    // 通过所有检查、待删除的记录：先收集起来，最后统一对着「最新清单」
    // 复核一遍再删。这样整轮清理最多读两次清单（开头的快照 + 删除前的
    // 一次刷新），不会变成 记录数 x 清单大小。
    const deleteCandidates: { journalPath: string; filepath: string }[] = [];
    for (const entry of entries) {
        if (!entry.endsWith('.json')) {
            // 写一半留下的临时文件（*.json.tmp-*）：进程在中途退出时不会
            // 有人来收尾。等过宽限期还在的话按残留删掉。
            if (entry.includes('.json.tmp-')) {
                const tmpPath = path.join(journalDir, entry);
                const stat = await fs.stat(tmpPath).catch(() => undefined);
                if (stat && now - stat.mtimeMs > PENDING_AGENT_ARTIFACT_GRACE_MS) {
                    await deleteFileIfExists(tmpPath).catch(() => false);
                }
            } else if (!JOURNAL_JUNK_NAMES.has(entry)) {
                // 认不出来的杂项（手写文件等）：不删，但要说出来。系统随手
                // 生成的 .DS_Store 之类不报，免得盖住真问题。
                warnJournalEntryOnce(entry, '不是待清理记录也不是临时文件');
            }
            continue;
        }
        const journalPath = path.join(journalDir, entry);
        const read = await readPendingAgentArtifact(journalPath);
        if (read.kind === 'missing') continue;
        if (read.kind === 'unreadable') {
            // 暂时读不到（权限、IO 错误）：先留着，下一轮再读。
            // 一直读不到就是永久留盘，得让人知道。
            warnJournalEntryOnce(entry, '记录暂时读不到');
            skippedCount += 1;
            continue;
        }
        if (read.kind === 'corrupted') {
            // 内容坏了：这条记录里没有可用的产物路径，留着也回收不了什么，
            // 而且它会一直躺在 pending 目录里。删掉记录本身。
            appLogger.error('待清理的 Agent 产物记录已损坏，删除该记录。', { journalPath });
            await deleteFileIfExists(journalPath).catch(() => false);
            continue;
        }
        const pending = read.record;
        if (!(pending.recordedAt > 0) || !Number.isFinite(pending.recordedAt) || pending.recordedAt > now) {
            // 记录里没有可用时间（手写坏、旧格式或未来时间）：拿记录文件的
            // 修改时间顶上。当成 0 会让两道宽限期全部失效（请求还在跑也会
            // 删）；未来时间会让 now - recordedAt 永远是负数，记录永远被跳过。
            const stat = await fs.stat(journalPath).catch(() => undefined);
            pending.recordedAt = stat?.mtimeMs ?? now;
        }
        if (recordedFilepaths.has(pending.filepath)) {
            // 已经入库：文件是正式产物，只是记录没清掉。
            keptCount += 1;
            await deleteFileIfExists(journalPath).catch(() => false);
            continue;
        }
        if (now - pending.recordedAt < PENDING_AGENT_ARTIFACT_GRACE_MS) {
            // 刚记录不久：另一个进程可能正在处理这次请求，先留着。
            skippedCount += 1;
            continue;
        }
        const requestState = await isRequestStillRunning(store, pending.requestId);
        if (requestState === 'running') {
            // 这次请求还在跑（一个大批次可能十几分钟才落完盘）：产物行
            // 还没入库，现在删掉文件，响应里就会指向一个不存在的文件。
            skippedCount += 1;
            continue;
        }
        if (requestState === 'unknown') {
            // 状态库读不到这条请求：无法证明它已经结束，也就无法证明文件
            // 没入库。删掉可能丢已交付的产物（数据丢失），留着只是占盘。
            // 所以这里永远保留并告警，交给人工确认；不再按宽限期回收。
            warnUnrecoverableJournalOnce(pending.filepath, '请求状态读不到');
            skippedCount += 1;
            continue;
        }
        const verdict = await isPathInsideOutputDir(pending.filepath, env);
        if (verdict === 'indeterminate') {
            // 路径解析不出来（暂时读不到、输出目录不可用）：先留着，下一轮再看。
            // 长期解析不出来就是永久留盘，得让人知道（每个进程每路径只报一次）。
            warnIndeterminatePathOnce(pending.filepath);
            skippedCount += 1;
            continue;
        }
        if (verdict === 'missing') {
            // 父目录都不存在：这个文件不可能存在，删掉记录就行。
            await deleteFileIfExists(journalPath).catch(() => false);
            continue;
        }
        if (verdict === 'outside') {
            // 指向图片目录外的记录不能删文件（记录被改坏时不能拿它删任意路径），
            // 但它也不会变成可删的：删掉记录本身，不要每轮恢复都重试一遍。
            appLogger.error('待清理的 Agent 产物文件位于图片目录之外，放弃删除。', {
                filepath: pending.filepath
            });
            await deleteFileIfExists(journalPath).catch(() => false);
            continue;
        }
        deleteCandidates.push({ journalPath, filepath: pending.filepath });
    }
    await deleteCandidateFiles(store, deleteCandidates, env, (counts) => {
        deletedCount += counts.deletedCount;
        keptCount += counts.keptCount;
        skippedCount += counts.skippedCount;
    });
    deletedCount += await cleanupAbandonedQuarantineFiles(env, now);
    return { deletedCount, keptCount, skippedCount };
}

/**
 * 真正删文件之前拿一份最新的产物清单复核：快照之后、删除之前这段时间里，
 * 这次请求可能已经把产物行写进库里了（正在交付的文件不能删）。同一文件
 * 换了符号链接写法的，按 realpath 规范化后再比一次。
 */
async function deleteCandidateFiles(
    store: AgentStateStore,
    candidates: { journalPath: string; filepath: string }[],
    env: Record<string, string | undefined>,
    onCounts: (counts: { deletedCount: number; keptCount: number; skippedCount: number }) => void
): Promise<void> {
    if (candidates.length === 0) return;
    const loadManifest = async (): Promise<Set<string> | undefined> => {
        try {
            return new Set(await store.listArtifactFilepaths());
        } catch (error) {
            appLogger.warn('读取 Agent 产物文件清单失败，待清理记录保持原样。', error);
            return undefined;
        }
    };
    let fresh = await loadManifest();
    if (!fresh) {
        onCounts({ deletedCount: 0, keptCount: 0, skippedCount: candidates.length });
        return;
    }
    let aliasRefreshDone = false;
    const lexicalOutputDir = path.resolve(resolveImageOutputDir(env));
    const realOutputDir = await fs.realpath(lexicalOutputDir).catch(() => lexicalOutputDir);
    // 输出目录本身用了符号链接写法：库里可能用另一种写法存，需要刷新一次。
    const outputAliased = realOutputDir !== lexicalOutputDir;
    // 同名文件在清单里用的是符号链接写法吗（父目录字面路径和 realpath
    // 不一样）：只有在确实存在别名时，才为了并发写入的那几行重读清单。
    const hasAliasEvidence = async (snapshot: Set<string>, basename: string): Promise<boolean> => {
        for (const candidate of snapshot) {
            if (path.basename(candidate) !== basename) continue;
            const lexicalParent = path.resolve(path.dirname(candidate));
            const realParent = await fs.realpath(lexicalParent).catch(() => lexicalParent);
            if (realParent !== lexicalParent) return true;
        }
        return false;
    };
    for (const candidate of candidates) {
        try {
            // 删除前再看一眼日志记录还在不在：产物入库后 clearPending 会删
            // 掉这条记录，记录不在就说明已经入库了，文件不能删。
            const journalExists = await fs
                .access(candidate.journalPath)
                .then(() => true)
                .catch(() => false);
            if (!journalExists) {
                onCounts({ deletedCount: 0, keptCount: 1, skippedCount: 0 });
                continue;
            }
            // 逐条实时查一次入库状态：快照之后、删前一条和下一条之间，
            // 并发请求可能已经把这一条入库了。
            let recorded: boolean | 'indeterminate';
            if (store.hasArtifactFilepath) {
                try {
                    recorded = await store.hasArtifactFilepath(candidate.filepath);
                } catch {
                    recorded = 'indeterminate';
                }
            } else {
                recorded = fresh.has(candidate.filepath);
            }
            if (recorded === 'indeterminate') {
                onCounts({ deletedCount: 0, keptCount: 0, skippedCount: 1 });
                continue;
            }
            if (recorded) {
                onCounts({ deletedCount: 0, keptCount: 1, skippedCount: 0 });
                await deleteFileIfExists(candidate.journalPath).catch(() => false);
                continue;
            }
            if (fresh.has(candidate.filepath)) {
                onCounts({ deletedCount: 0, keptCount: 1, skippedCount: 0 });
                await deleteFileIfExists(candidate.journalPath).catch(() => false);
                continue;
            }
            // 只有确实存在别名写法（或本路径本身带别名）时，才重读一次
            // 清单，把「快照之后以别名写法入库」的那几行也纳入比较。
            const resolvedParent = path.resolve(path.dirname(candidate.filepath));
            const realParent = await fs.realpath(resolvedParent).catch(() => resolvedParent);
            const needsAliasRefresh =
                !aliasRefreshDone &&
                (outputAliased ||
                    realParent !== resolvedParent ||
                    (await hasAliasEvidence(fresh, path.basename(candidate.filepath))));
            if (needsAliasRefresh) {
                aliasRefreshDone = true;
                const latest = await loadManifest();
                if (!latest) {
                    onCounts({ deletedCount: 0, keptCount: 0, skippedCount: 1 });
                    continue;
                }
                fresh = latest;
            }
            const canonical = await matchesByCanonicalPath(fresh, candidate.filepath);
            if (canonical === 'indeterminate') {
                onCounts({ deletedCount: 0, keptCount: 0, skippedCount: 1 });
                continue;
            }
            if (canonical === 'match') {
                onCounts({ deletedCount: 0, keptCount: 1, skippedCount: 0 });
                await deleteFileIfExists(candidate.journalPath).catch(() => false);
                continue;
            }
            // 删之前按当前文件系统状态再判一次路径：收集之后目录项可能被
            // 换成了指向输出目录外的符号链接。
            const verdict = await isPathInsideOutputDir(candidate.filepath, env);
            if (verdict !== 'inside') {
                onCounts({ deletedCount: 0, keptCount: 0, skippedCount: 1 });
                continue;
            }
            // 最后一次未入库确认，紧贴 unlink：上面这些 await 期间并发请求
            // 可能刚把产物行写进库并清掉了日志记录。
            const journalStillThere = await fs
                .access(candidate.journalPath)
                .then(() => true)
                .catch(() => false);
            if (!journalStillThere) {
                onCounts({ deletedCount: 0, keptCount: 1, skippedCount: 0 });
                continue;
            }
            // 终局实时复查：状态库支持单文件查询就用它；没有这个能力的
            // 实现退回「重读整张清单」，不能因为接口可选就跳过这道。
            let recordedAtTheEnd: boolean | 'indeterminate';
            if (store.hasArtifactFilepath) {
                try {
                    recordedAtTheEnd = await store.hasArtifactFilepath(candidate.filepath);
                } catch {
                    recordedAtTheEnd = 'indeterminate';
                }
            } else {
                const latest = await loadManifest();
                recordedAtTheEnd = latest ? latest.has(candidate.filepath) : 'indeterminate';
            }
            if (recordedAtTheEnd === 'indeterminate') {
                onCounts({ deletedCount: 0, keptCount: 0, skippedCount: 1 });
                continue;
            }
            if (recordedAtTheEnd) {
                onCounts({ deletedCount: 0, keptCount: 1, skippedCount: 0 });
                continue;
            }
            // 这里到 unlink 之间仍有最后一次 await 的窗口（并发入库 + 清日志
            // 恰好落在其中）。不引入数据库侧锁就只能把它缩到一个系统调用，
            // 入库方的租约/终态围栏是另一道保护。
            // 文件可能压根没写出来（登记在写盘前，进程在写盘前退出）：
            // 这种记录直接清掉，不用报错。
            const removed = await deleteFileIfExists(candidate.filepath);
            onCounts({ deletedCount: removed ? 1 : 0, keptCount: 0, skippedCount: 0 });
            await deleteFileIfExists(candidate.journalPath).catch(() => false);
        } catch (error) {
            appLogger.error('启动恢复时删除未入库的 Agent 产物文件失败。', error);
        }
    }
}

/**
 * 清理改名后没走完流程的 .orphan-delete-* 临时文件。
 *
 * 进程在改成临时名之后、删掉之前退出时，临时名没有任何持久记录：
 * 这里扫输出目录，把超过宽限期还在的临时名删掉。
 */
/** 清扫时核验内容摘要用（和产物写盘同一种 sha256）。 */
async function hashFileForSweep(filepath: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    const handle = await fs.open(filepath, 'r');
    try {
        const buffer = Buffer.alloc(64 * 1024);
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
        }
    } finally {
        await handle.close().catch(() => undefined);
    }
    return hash.digest('hex');
}

const QUARANTINE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let quarantineSweepRunning = false;
/**
 * 孤儿标记（目标临时名还不存在）留多久才清。
 *
 * 标记在改名之前写，两个动作之间正常是微秒级；但进程可能被挂起很久。
 * 时间放宽到一天，避免把「标记已写、还没改名」的活标记清掉，让后续
 * rename 出来的临时名没有标记、永远没人回收。
 */
const QUARANTINE_ORPHAN_MARKER_GRACE_MS = 24 * 60 * 60 * 1000;
const lastQuarantineSweepAt = new Map<string, number>();

export function resetQuarantineSweepForTests(): void {
    lastQuarantineSweepAt.clear();
}

/**
 * 隔离名还在、但没有可信标记（或身份对不上）时，没有任何自动路径能回收它。
 * 一条告警说明要人工确认，避免磁盘悄悄只增不减。
 */
// 只增不减会让长跑进程慢慢攒名字：给个上限，超了丢最早的一条（会再报
// 一次，换来内存有界）。
const WARNED_UNRECOVERABLE_ORPHANS_LIMIT = 1024;
const warnedIndeterminatePaths = new Set<string>();
const WARNED_INDETERMINATE_LIMIT = 1024;

function rememberBounded(target: Set<string>, entry: string, limit: number): void {
    target.add(entry);
    if (target.size <= limit) return;
    const oldest = target.values().next().value;
    if (oldest !== undefined) target.delete(oldest);
}

function warnIndeterminatePathOnce(filepath: string): void {
    if (warnedIndeterminatePaths.has(filepath)) return;
    rememberBounded(warnedIndeterminatePaths, filepath, WARNED_INDETERMINATE_LIMIT);
    appLogger.warn('待清理产物的路径暂时无法判定，记录继续保留。', { filepath });
}

async function readsAsMarkerFile(filepath: string): Promise<boolean> {
    let raw: string;
    try {
        raw = await fs.readFile(filepath, 'utf8');
    } catch {
        return false;
    }
    if (raw.trim().length === 0) return true; // 写了一半的空文件：按残渣处理
    try {
        const parsed = JSON.parse(raw) as { size?: unknown; mtimeMs?: unknown };
        return (
            typeof parsed === 'object' &&
            parsed !== null &&
            typeof parsed.size === 'number' &&
            typeof parsed.mtimeMs === 'number'
        );
    } catch {
        return false;
    }
}

const keepResidueCounts = new Map<string, number>();
const lastKeepResidueWarnAt = new Map<string, number>();
let keepResidueWarnDirLimit = 256;

const warnedJournalPaths = new Set<string>();

/** 待清理记录无法判断能否删除时：每个进程每路径报一次，交给人工确认。 */
function warnUnrecoverableJournalOnce(filepath: string, reason: string): void {
    if (warnedJournalPaths.has(filepath)) return;
    rememberBounded(warnedJournalPaths, filepath, WARNED_INDETERMINATE_LIMIT);
    appLogger.warn('待清理产物的归属无法确认，记录保留，需要人工确认。', { filepath, reason });
}

const warnedJournalEntries = new Map<string, number>();
const JOURNAL_ENTRY_REWARN_MS = 24 * 60 * 60 * 1000;
// 系统随手生成的杂项，不是待清理记录，也不是产物，报它们只会制造噪声。
const JOURNAL_JUNK_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/**
 * 待清理目录里的异常条目：同一「条目 + 原因」每天最多报一次。
 *
 * 常驻进程跑几周也不会彻底没信号，同时不会每轮刷屏。key 带原因：同一个
 * 文件先被当成杂项报过，之后读不到时仍然会再报。
 */
function warnJournalEntryOnce(entry: string, reason: string): void {
    const key = `${entry}\u0000${reason}`;
    const lastWarnedAt = warnedJournalEntries.get(key);
    if (lastWarnedAt !== undefined && Date.now() - lastWarnedAt < JOURNAL_ENTRY_REWARN_MS) return;
    warnedJournalEntries.set(key, Date.now());
    if (warnedJournalEntries.size > WARNED_INDETERMINATE_LIMIT) {
        const oldest = warnedJournalEntries.keys().next().value;
        if (oldest !== undefined) warnedJournalEntries.delete(oldest);
    }
    appLogger.warn('待清理目录里有无法处理的条目，需要人工确认。', { entry, reason });
}

const warnedUnrecoverableOrphans = new Set<string>();

/** 测试用：清空「已告警」记录。 */
export function setKeepResidueWarnDirLimitForTests(limit: number): void {
    keepResidueWarnDirLimit = limit;
}

export function resetUnrecoverableOrphanWarningsForTests(): void {
    warnedUnrecoverableOrphans.clear();
    warnedIndeterminatePaths.clear();
    warnedJournalEntries.clear();
    warnedJournalPaths.clear();
    keepResidueCounts.clear();
    lastKeepResidueWarnAt.clear();
    keepResidueWarnDirLimit = 256;
}

function rememberWarnedOrphan(entry: string): void {
    warnedUnrecoverableOrphans.add(entry);
    if (warnedUnrecoverableOrphans.size <= WARNED_UNRECOVERABLE_ORPHANS_LIMIT) return;
    const oldest = warnedUnrecoverableOrphans.values().next().value;
    if (oldest !== undefined) warnedUnrecoverableOrphans.delete(oldest);
}

function warnUnrecoverableOrphan(entry: string, reason: string): void {
    // 同一个残留每轮都报会刷屏：每个进程只报一次（重启后再报一次，够了）。
    if (warnedUnrecoverableOrphans.has(entry)) return;
    rememberWarnedOrphan(entry);
    appLogger.warn('隔离文件无法自动回收，需要人工确认。', { entry, reason });
}

async function cleanupAbandonedQuarantineFiles(env: Record<string, string | undefined>, now: number): Promise<number> {
    // 崩溃遗留的隔离文件只需要偶尔扫一次：每条恢复都全量列一遍产物目录
    // 在产物多的时候代价太大。进程内的隔离文件本来就有重试链管着。
    // 同一进程里两路恢复可能并发进来：清扫彼此重叠会把计数算重。
    if (quarantineSweepRunning) return 0;
    const outputDir = resolveImageOutputDir(env);
    const lastSweepAt = lastQuarantineSweepAt.get(outputDir) ?? 0;
    if (lastSweepAt !== 0 && now - lastSweepAt < QUARANTINE_SWEEP_INTERVAL_MS) return 0;
    quarantineSweepRunning = true;
    try {
        let entries: string[];
        try {
            entries = await fs.readdir(outputDir);
        } catch {
            // 目录暂时不可用：不置位，下一次恢复再试。
            return 0;
        }
        lastQuarantineSweepAt.set(outputDir, now);
        const entrySet = new Set(entries);
        let deletedCount = 0;
        for (const entry of entries) {
            try {
                // 名字里带改名时间戳（.orphan-delete-<毫秒>-<hex>）：不能用文件
                // 修改时间，那是内容修改时间，老文件刚改名过来会被当成陈旧文件。
                // .orphan-keep-* 是身份不匹配、明确不能删的残留，不归这里管。
                const renamedAt = parseOrphanDeleteRenamedAt(entry);
                if (renamedAt !== undefined) {
                    if (!Number.isFinite(renamedAt) || now - renamedAt < PENDING_AGENT_ARTIFACT_GRACE_MS) continue;
                    const marker = `${entry}.verified`;
                    // 标记在改名之前就写好了：读它，核验磁盘上的临时名确实就是
                    // 标记里那份文件。没标记或身份对不上（可能是别人的文件）都不删，
                    // 但要说出来，别让磁盘悄悄只增不减。
                    if (!entrySet.has(marker)) {
                        warnUnrecoverableOrphan(entry, '缺少身份标记');
                        continue;
                    }
                    const markerPath = path.join(outputDir, marker);
                    const markerRaw = await fs.readFile(markerPath, 'utf8').catch(() => undefined);
                    if (!markerRaw) {
                        // 标记名被目录/符号链接占了：留给标记名分支去报，别重复。
                        const markerStat = await fs.lstat(markerPath).catch(() => undefined);
                        if (markerStat && !markerStat.isFile()) continue;
                        warnUnrecoverableOrphan(entry, '身份标记读不到');
                        continue;
                    }
                    let parsedMarker: unknown;
                    try {
                        parsedMarker = JSON.parse(markerRaw);
                    } catch {
                        warnUnrecoverableOrphan(entry, '身份标记内容损坏');
                        continue;
                    }
                    // null/数字/字符串（旧格式内容只是 '1'）都没有身份信息：没法核验，不删。
                    if (typeof parsedMarker !== 'object' || parsedMarker === null) {
                        warnUnrecoverableOrphan(entry, '身份标记不是对象');
                        continue;
                    }
                    const markerIdentity = parsedMarker as {
                        size?: number;
                        mtimeMs?: number;
                        ino?: number;
                        sha256?: string;
                    };
                    if (typeof markerIdentity.size !== 'number' || typeof markerIdentity.mtimeMs !== 'number') {
                        warnUnrecoverableOrphan(entry, '身份标记缺少字段');
                        continue;
                    }
                    const tmpPath = path.join(outputDir, entry);
                    const stat = await fs.lstat(tmpPath).catch(() => undefined);
                    // 普通文件和符号链接都可以：unlink 删的是目录项本身。目录不碰。
                    if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) {
                        warnUnrecoverableOrphan(entry, '隔离名不是文件');
                        continue;
                    }
                    if (stat.size !== markerIdentity.size || stat.mtimeMs !== markerIdentity.mtimeMs) {
                        warnUnrecoverableOrphan(entry, '隔离文件身份与标记不符');
                        continue;
                    }
                    if (markerIdentity.ino && stat.ino !== markerIdentity.ino) {
                        warnUnrecoverableOrphan(entry, '隔离文件 inode 与标记不符');
                        continue;
                    }
                    // 标记里带了内容摘要就以摘要为准（inode 会被复用，只当补充证据）。
                    if (typeof markerIdentity.sha256 === 'string' && markerIdentity.sha256.length > 0) {
                        const digest = await hashFileForSweep(tmpPath).catch(() => undefined);
                        if (digest !== markerIdentity.sha256) {
                            warnUnrecoverableOrphan(entry, '隔离文件内容与标记不符');
                            continue;
                        }
                    }
                    const removed = await deleteFileIfExists(tmpPath).catch((error) => {
                        appLogger.warn('清理崩溃遗留的隔离文件失败。', error);
                        return false;
                    });
                    if (removed) {
                        deletedCount += 1;
                        await deleteFileIfExists(path.join(outputDir, marker)).catch(() => false);
                        entrySet.delete(entry);
                    }
                    continue;
                }
                // 写标记时留下的临时文件（.verified.tmp-<pid>-<hex>）：进程崩溃
                // 会把它留在磁盘上，没有任何别的地方认领它。过宽限期清掉。
                if (isOrphanMarkerTmpName(entry)) {
                    const tmpMarkerPath = path.join(outputDir, entry);
                    const tmpStat = await fs.lstat(tmpMarkerPath).catch(() => undefined);
                    if (tmpStat && !tmpStat.isFile()) {
                        // 目录/符号链接占了这个名字：不删，也别静默当没见过。
                        warnJournalEntryOnce(entry, '标记临时名不是普通文件');
                        continue;
                    }
                    if (tmpStat?.isFile() && now - tmpStat.mtimeMs >= QUARANTINE_ORPHAN_MARKER_GRACE_MS) {
                        if (await readsAsMarkerFile(tmpMarkerPath)) {
                            await deleteFileIfExists(tmpMarkerPath).catch((error) => {
                                appLogger.warn('清理隔离文件标记的临时文件失败。', error);
                                return false;
                            });
                        } else {
                            // 认不出内容：不删，但要说出来，别静默留着。
                            warnJournalEntryOnce(entry, '标记临时文件内容不认领');
                        }
                    }
                    continue;
                }
                // 目标文件已经没了的孤儿标记：过了宽限期再清，避免删掉另一个
                // 进程「刚写好标记、还没改名」的活标记。
                if (isOrphanMarkerName(entry)) {
                    const markerPath = path.join(outputDir, entry);
                    // 先看名字本身被什么占了：目录/符号链接占名时，目标在不在
                    // 都不能静默留着，要告警。
                    const markerStat = await fs.lstat(markerPath).catch(() => undefined);
                    if (!markerStat) continue;
                    if (!markerStat.isFile()) {
                        warnJournalEntryOnce(entry, '标记名不是普通文件');
                        continue;
                    }
                    const target = entry.slice(0, -ORPHAN_MARKER_SUFFIX.length);
                    if (!entrySet.has(target)) {
                        if (now - markerStat.mtimeMs < QUARANTINE_ORPHAN_MARKER_GRACE_MS) continue;
                        // 只清「看起来确实是我们写的标记」：别的同名文件不碰。
                        if (!(await readsAsMarkerFile(markerPath))) {
                            warnJournalEntryOnce(entry, '孤儿标记内容不认领');
                            continue;
                        }
                        await deleteFileIfExists(markerPath).catch(() => false);
                    }
                }
                // 标记分支自成一路：不管删没删都要离开，不能落到下面的未归类告警。
                if (isOrphanMarkerName(entry)) continue;
                // 认不出来的 .orphan-* 名字（旧版本遗留的无标记临时名、命名
                // 规则变体）：不删（无法核验归属），但要说出来，别静默留着。
                if (isOrphanKeepName(entry)) {
                    // keep 是有意保留的终态，但不等于永远不用管：扫完一遍按
                    // 「本目录有多少个」汇总，每个目录每天最多报一次，新增的
                    // 残留不会永久静默。
                    keepResidueCounts.set(outputDir, (keepResidueCounts.get(outputDir) ?? 0) + 1);
                    continue;
                }
                if (entry.startsWith('.orphan-')) {
                    if (!warnedUnrecoverableOrphans.has(entry)) {
                        rememberWarnedOrphan(entry);
                        appLogger.warn('发现无法自动回收的隔离文件残留，需要人工确认。', {
                            entry,
                            legacy: isLegacyOrphanDeleteName(entry)
                        });
                    }
                }
            } catch (error) {
                // 单条目录项读坏了（权限、内容异常）不能拖死整轮清扫。
                appLogger.warn('清扫隔离文件时跳过一条异常目录项。', { entry, error });
            }
        }
        const keepCount = keepResidueCounts.get(outputDir) ?? 0;
        if (keepCount > 0) {
            const lastWarnedAt = lastKeepResidueWarnAt.get(outputDir);
            if (lastWarnedAt === undefined || now - lastWarnedAt >= 24 * 60 * 60 * 1000) {
                lastKeepResidueWarnAt.set(outputDir, now);
                if (lastKeepResidueWarnAt.size > keepResidueWarnDirLimit) {
                    // 不能把当前目录自己裁掉，否则同一天会重复告警：
                    // 跳过当前键，删下一个最旧的。
                    const stale = [...lastKeepResidueWarnAt.keys()].find((dir) => dir !== outputDir);
                    if (stale !== undefined) lastKeepResidueWarnAt.delete(stale);
                }
                appLogger.warn('检测到 .orphan-keep-* 保留残留，需要人工确认是否可以清理。', {
                    outputDir,
                    count: keepCount
                });
            }
        }
        keepResidueCounts.delete(outputDir);
        return deletedCount;
    } finally {
        quarantineSweepRunning = false;
    }
}
