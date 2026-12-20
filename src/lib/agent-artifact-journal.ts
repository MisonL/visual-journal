import { deleteFileIfExists } from './agent-file-utils';
import type { AgentStateStore } from './agent-state-store';
import { appLogger } from './app-logger';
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
const PENDING_AGENT_ARTIFACT_UNKNOWN_REQUEST_MIN_GRACE_MS = 24 * 60 * 60 * 1000;

/** 请求的存活上限（秒）：产物入库前请求可能一直活着，宽限期要盖过它。 */
function readRequestTtlSeconds(env: Record<string, string | undefined>): number {
    const raw = env.AGENT_REQUEST_TTL_SECONDS?.trim();
    if (!raw) return 24 * 60 * 60;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return 24 * 60 * 60;
    return parsed;
}

function unknownRequestGraceMs(env: Record<string, string | undefined>): number {
    const ttlMs = readRequestTtlSeconds(env) * 1000;
    return Math.max(PENDING_AGENT_ARTIFACT_UNKNOWN_REQUEST_MIN_GRACE_MS, ttlMs * 2);
}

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
type OutputDirVerdict = 'inside' | 'outside' | 'indeterminate';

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
    const realFile = await fs.realpath(filepath).catch(() => undefined);
    let realTargetDir: string | undefined;
    if (realFile !== undefined) {
        realTargetDir = path.dirname(realFile);
    } else {
        // 文件还没写出来（或读不到）：按原始路径的父目录取 realpath，再拼上
        // 文件名。目录不存在就下不了结论。
        const realParentDir = await fs.realpath(path.dirname(filepath)).catch(() => undefined);
        if (realParentDir === undefined) return 'indeterminate';
        realTargetDir = realParentDir;
    }
    return realTargetDir === realOutputDir || realTargetDir.startsWith(`${realOutputDir}${path.sep}`)
        ? 'inside'
        : 'outside';
}

/**
 * 同一个文件在清单里可能是另一种符号链接写法（比如 /srv/current 指向
 * /srv/data）：字面比较对不上时，按 realpath 规范化后再比一次。
 */
async function matchesByCanonicalPath(snapshot: Set<string>, filepath: string): Promise<boolean> {
    const basename = path.basename(filepath);
    const targetParent = await fs.realpath(path.dirname(filepath)).catch(() => undefined);
    if (targetParent === undefined) return false;
    for (const candidate of snapshot) {
        if (path.basename(candidate) !== basename) continue;
        const candidateParent = await fs.realpath(path.dirname(candidate)).catch(() => undefined);
        if (candidateParent === targetParent) return true;
    }
    return false;
}

/**
 * 这个文件现在入库了吗。
 *
 * 状态库优先用单文件查询；没有这个能力的实现退回全量清单比对。
 * 查询失败返回 undefined（调用方按「先留着」处理）。
 */
async function isFilepathRecordedNow(
    store: AgentStateStore,
    snapshot: Set<string>,
    filepath: string
): Promise<boolean | undefined> {
    try {
        if (store.hasArtifactFilepath) {
            if (await store.hasArtifactFilepath(filepath)) return true;
            // 字面查不到：可能是符号链接写法不同，用快照做一次规范化比对。
            return await matchesByCanonicalPath(snapshot, filepath);
        }
        const filepaths = await store.listArtifactFilepaths();
        if (filepaths.includes(filepath)) return true;
        return await matchesByCanonicalPath(new Set(filepaths), filepath);
    } catch {
        // 由调用方统一打一条带路径的告警，这里不重复打。
        return undefined;
    }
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
        return { deletedCount: 0, keptCount: 0, skippedCount: 0 };
    }
    if (entries.length === 0) return { deletedCount: 0, keptCount: 0, skippedCount: 0 };
    let recordedFilepaths: Set<string>;
    try {
        recordedFilepaths = new Set(await store.listArtifactFilepaths());
    } catch (error) {
        appLogger.warn('读取 Agent 产物文件清单失败，待清理记录保持原样。', error);
        return { deletedCount: 0, keptCount: 0, skippedCount: entries.length };
    }
    let deletedCount = 0;
    let keptCount = 0;
    let skippedCount = 0;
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
            }
            continue;
        }
        const journalPath = path.join(journalDir, entry);
        const read = await readPendingAgentArtifact(journalPath);
        if (read.kind === 'missing') continue;
        if (read.kind === 'unreadable') {
            // 暂时读不到（权限、IO 错误）：先留着，下一轮再读。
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
        if (requestState === 'unknown' && now - pending.recordedAt < unknownRequestGraceMs(env)) {
            // 状态库读不到这条请求：先按「还在跑」留着，但只留这么久。
            // 记录坏掉的请求如果永远跳过，它的产物文件就永远回收不掉。
            skippedCount += 1;
            continue;
        }
        const verdict = await isPathInsideOutputDir(pending.filepath, env);
        if (verdict === 'indeterminate') {
            // 路径解析不出来（暂时读不到、目录不存在）：先留着，下一轮再看。
            skippedCount += 1;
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
        // 删除前再查一次产物清单：快照之后、删除之前的这段时间里，这次请求
        // 可能已经把产物行写进库里了（正在交付的文件不能删）。
        // 删除前再查一次这个文件有没有入库：快照之后、删除之前的这段时间
        // 里，这次请求可能已经把产物行写进库里了（正在交付的文件不能删）。
        // 优先用单文件查询：待清理记录多的时候，整张清单每轮重读会变成
        // 记录数 x 清单大小。
        const recordedNow = await isFilepathRecordedNow(store, recordedFilepaths, pending.filepath);
        if (recordedNow === undefined) {
            appLogger.warn('查询 Agent 产物入库状态失败，待清理记录保持原样。', { filepath: pending.filepath });
            skippedCount += 1;
            continue;
        }
        if (recordedNow) {
            keptCount += 1;
            await deleteFileIfExists(journalPath).catch(() => false);
            continue;
        }
        try {
            // 文件可能压根没写出来（登记在写盘前，进程在写盘前退出）：
            // 这种记录直接清掉，不用报错。
            const removed = await deleteFileIfExists(pending.filepath);
            if (removed) deletedCount += 1;
            await deleteFileIfExists(journalPath).catch(() => false);
        } catch (error) {
            appLogger.error('启动恢复时删除未入库的 Agent 产物文件失败。', error);
        }
    }
    return { deletedCount, keptCount, skippedCount };
}
