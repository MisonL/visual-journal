import { deleteFileIfExists, writeFileAtomic } from './agent-file-utils';
import { ensureAgentStateStoreReady } from './agent-state-runtime';
import { appLogger } from './app-logger';
import { resolveWorkbenchRoot } from './server-runtime';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const deriveScrypt = promisify(crypto.scrypt) as (
    key: string | Buffer,
    salt: string | Buffer,
    keylen: number,
    options: ScryptParams
) => Promise<Buffer>;

const SHARE_TOKEN_BYTES = 12;

export type ImageShareRecord = {
    token: string;
    sourceFilename: string;
    contentFilename: string;
    mimeType: string;
    sizeBytes: number;
    createdAt: string;
    accessCodeRequired: boolean;
    expiresAt?: string;
    accessCodeSalt?: string;
    accessCodeHash?: string;
};

export type CreateImageShareInput = {
    imageBuffer: Buffer;
    sourceFilename: string;
    mimeType: string;
    accessCode?: string;
    expiresInMinutes: number | null;
    now?: Date;
};

export type ImageShareContent = {
    buffer: Buffer;
    mimeType: string;
};

export type ImageShareStateStore = {
    createImageShareRecord(record: ImageShareRecord): Promise<void>;
    readImageShareRecord(token: string): Promise<ImageShareRecord | undefined>;
    deleteExpiredImageShareRecords(nowIso: string): Promise<ImageShareRecord[]>;
    listImageShareRecords(): Promise<ImageShareRecord[]>;
};

function shareDir(): string {
    // 分享内容必须和图片一样钉在项目根：跟着 process.cwd() 走会落到
    // .next/standalone 里，下次 npm run build 直接连同分享文件一起删掉。
    return path.join(/* turbopackIgnore: true */ resolveWorkbenchRoot(), 'generated-images', '.shares');
}

function shareContentPath(contentFilename: string): string {
    return path.join(shareDir(), contentFilename);
}

function isShareToken(value: string): boolean {
    // 生成的 token 一律小写，库里也是小写：大写变体直接判非法，不再走一次注定 404 的查询。
    return /^[a-f0-9]{24}$/.test(value);
}

function shareContentFilename(token: string, mimeType: string): string {
    return `${token}${mimeTypeToExtension(mimeType)}`;
}

function mimeTypeToExtension(mimeType: string): string {
    if (mimeType === 'image/jpeg') return '.jpg';
    if (mimeType === 'image/webp') return '.webp';
    return '.png';
}

/** 访问码的统一口径：去掉首尾空白，纯空白等同于没填。路由的计次判定必须复用这里，别另写一份。 */
export function normalizeAccessCode(accessCode: string | undefined): string | undefined {
    const normalized = accessCode?.trim();
    return normalized ? normalized : undefined;
}

const ACCESS_CODE_SCYPHER_PREFIX = 'scrypt:';
// 派生本身很贵（约 16MB / 几十毫秒），而限流是按「同一访问码键」算的：
// 拿到大把 IP 的攻击者可以用错码把线程池占满，让全进程的 fs/crypto 排队。
// 这里把并发派生压到固定上限，多出来的请求排队等待。
const ACCESS_CODE_MAX_CONCURRENT_DERIVATIONS = 2;
// 排队也必须封顶：不设上限时，一波错码请求会把 Promise（连同整条请求上下文）
// 全挂在队列里，排空要几十秒，客户端只看到请求挂死。队满直接拒绝，让调用方
// 立刻拿到「忙」，而不是继续堆积。
const ACCESS_CODE_MAX_QUEUED_DERIVATIONS = 32;
let maxConcurrentDerivations = ACCESS_CODE_MAX_CONCURRENT_DERIVATIONS;
let maxQueuedDerivations = ACCESS_CODE_MAX_QUEUED_DERIVATIONS;
// 单个请求最多排队等待派生的时长，超时按忙处理，避免客户端已断开还占着队列。
const ACCESS_CODE_QUEUED_WAIT_MS = 2_000;
let maxQueuedDerivationWaitMs = ACCESS_CODE_QUEUED_WAIT_MS;
let activeDerivations = 0;
let peakDerivations = 0;
type DerivationWaiter = { resolve: () => void; timer: ReturnType<typeof setTimeout> };
const pendingDerivations: DerivationWaiter[] = [];

/** 派生排队已满：调用方应当按「暂时不可用」处理，而不是当成访问码错误。 */
export class AccessCodeDerivationBusyError extends Error {
    constructor() {
        super('访问码校验排队已满。');
        this.name = 'AccessCodeDerivationBusyError';
    }
}

export function isAccessCodeDerivationBusy(error: unknown): boolean {
    return error instanceof AccessCodeDerivationBusyError;
}

function acquireDerivationSlot(): Promise<void> | undefined {
    if (activeDerivations < maxConcurrentDerivations) {
        activeDerivations += 1;
        peakDerivations = Math.max(peakDerivations, activeDerivations);
        return Promise.resolve();
    }
    if (pendingDerivations.length >= maxQueuedDerivations) return undefined;
    // 排队有截止：超时就从队列里摘掉并按「忙」拒绝，别让断掉的请求占位。
    return new Promise<void>((resolve, reject) => {
        const waiter: DerivationWaiter = {
            resolve,
            timer: setTimeout(() => {
                const index = pendingDerivations.indexOf(waiter);
                if (index >= 0) pendingDerivations.splice(index, 1);
                reject(new AccessCodeDerivationBusyError());
            }, maxQueuedDerivationWaitMs)
        };
        waiter.timer.unref?.();
        pendingDerivations.push(waiter);
    });
}

/** 测试用：把派生上限压到指定值，验证队满拒绝路径。 */
export function setAccessCodeDerivationLimitsForTests(limits: {
    concurrency: number;
    queue: number;
    waitMs?: number;
}): void {
    maxConcurrentDerivations = limits.concurrency;
    maxQueuedDerivations = limits.queue;
    if (limits.waitMs !== undefined) maxQueuedDerivationWaitMs = limits.waitMs;
}

export function resetAccessCodeDerivationLimitsForTests(): void {
    maxConcurrentDerivations = ACCESS_CODE_MAX_CONCURRENT_DERIVATIONS;
    maxQueuedDerivations = ACCESS_CODE_MAX_QUEUED_DERIVATIONS;
    maxQueuedDerivationWaitMs = ACCESS_CODE_QUEUED_WAIT_MS;
}

function releaseDerivationSlot(): void {
    const next = pendingDerivations.shift();
    if (next) {
        // 槽位直接转交给等待者：计数不变，等待者自己负责超时退出。
        clearTimeout(next.timer);
        next.resolve();
        return;
    }
    activeDerivations -= 1;
}

/** 测试用：观察排队期间的峰值并发。 */
export function scryptConcurrencyStatsForTests(): { active: number; peak: number } {
    return { active: activeDerivations, peak: peakDerivations };
}

export function resetScryptConcurrencyStatsForTests(): void {
    // 只把峰值归到当前活跃数：不能清空等待队列或把 active 归零，
    // 否则还没跑完的派生永远不会被唤醒，归还槽位时计数还会变负。
    peakDerivations = activeDerivations;
}

async function deriveAccessCode(raw: string, salt: string): Promise<Buffer> {
    const slot = acquireDerivationSlot();
    if (!slot) throw new AccessCodeDerivationBusyError();
    await slot;
    try {
        return await deriveScrypt(raw, salt, ACCESS_CODE_HASH_BYTES, ACCESS_CODE_SCYPHER_PARAMS);
    } finally {
        releaseDerivationSlot();
    }
}
type ScryptParams = NonNullable<Parameters<typeof crypto.scrypt>[3]> & { N: number; r: number; p: number };
const ACCESS_CODE_SCYPHER_PARAMS: ScryptParams = { N: 16384, r: 8, p: 1 };
const ACCESS_CODE_HASH_BYTES = 32;

/**
 * 访问码摘要。
 *
 * 单轮 sha256 太便宜：状态库文件一旦外泄，几位数字的访问码几秒就能穷举完。
 * 新分享改用 scrypt（16MB / 约 50ms），旧记录里的 sha256 仍然按原样校验，
 * 老分享不会因为升级而失效。
 */
async function hashAccessCode(accessCode: string, salt: string): Promise<string> {
    const digest = await deriveAccessCode(accessCode, salt);
    return ACCESS_CODE_SCYPHER_PREFIX + digest.toString('hex');
}

function hashLegacyAccessCode(accessCode: string, salt: string): string {
    return crypto.createHash('sha256').update(`${salt}:${accessCode}`).digest('hex');
}

function isExpired(expiresAt: string | undefined, now: Date): boolean {
    if (!expiresAt) return false;
    const expiresAtMs = new Date(expiresAt).getTime();
    if (Number.isNaN(expiresAtMs)) return true;
    return now.getTime() >= expiresAtMs;
}

function assertShareContentPathAllowed(contentFilename: string): string {
    const resolvedShareDir = path.resolve(shareDir());
    const resolvedContentPath = path.resolve(shareContentPath(contentFilename));
    if (resolvedContentPath === resolvedShareDir || resolvedContentPath.startsWith(`${resolvedShareDir}${path.sep}`)) {
        return resolvedContentPath;
    }
    throw new Error('分享内容文件路径位于分享目录之外。');
}

export async function createImageShare(input: CreateImageShareInput): Promise<ImageShareRecord> {
    await fs.mkdir(shareDir(), { recursive: true });
    const token = crypto.randomBytes(SHARE_TOKEN_BYTES).toString('hex');
    const contentFilename = shareContentFilename(token, input.mimeType);
    const createdAt = (input.now || new Date()).toISOString();
    const expiresAt =
        typeof input.expiresInMinutes === 'number'
            ? new Date((input.now || new Date()).getTime() + input.expiresInMinutes * 60_000).toISOString()
            : undefined;
    const accessCode = normalizeAccessCode(input.accessCode);
    const accessCodeSalt = accessCode ? crypto.randomBytes(16).toString('hex') : undefined;
    const accessCodeHash = accessCode && accessCodeSalt ? await hashAccessCode(accessCode, accessCodeSalt) : undefined;
    const record: ImageShareRecord = {
        token,
        sourceFilename: input.sourceFilename,
        contentFilename,
        mimeType: input.mimeType,
        sizeBytes: input.imageBuffer.byteLength,
        createdAt,
        accessCodeRequired: Boolean(accessCodeHash && accessCodeSalt),
        ...(expiresAt ? { expiresAt } : {}),
        ...(accessCodeSalt ? { accessCodeSalt } : {}),
        ...(accessCodeHash ? { accessCodeHash } : {})
    };

    const contentPath = shareContentPath(contentFilename);
    await writeFileAtomic(contentPath, input.imageBuffer);
    try {
        await getImageShareStore().then((store) => store.createImageShareRecord(record));
    } catch (error) {
        await deleteFileIfExists(contentPath).catch(() => {});
        throw error;
    }

    return record;
}

export async function readImageShare(token: string): Promise<ImageShareRecord | undefined> {
    if (!isShareToken(token)) return undefined;
    return getImageShareStore().then((store) => store.readImageShareRecord(token));
}

export async function readImageShareContent(record: ImageShareRecord): Promise<ImageShareContent> {
    // 路径由校验函数算出，静态分析看不到范围；不抑制追踪会把整个仓库（含图片目录）
    // 打进服务端产物，镜像和 standalone 都会白白胖一圈。
    // realpath 复核：分享目录里的同名文件被换成指向目录外的符号链接时，
    // readFile 会跟随链接读到目标文件。
    const allowed = await resolveRealShareContentPath(record.contentFilename);
    const buffer = await fs.readFile(/* turbopackIgnore: true */ allowed);
    return { buffer, mimeType: record.mimeType };
}

/** 字符串级校验 + realpath 复核；流式回传的调用方拿真实路径去 stat / 建流。 */
export async function resolveRealShareContentPath(contentFilename: string): Promise<string> {
    const allowed = assertShareContentPathAllowed(contentFilename);
    const realDir = await fs.realpath(shareDir()).catch(() => undefined);
    const realFile = await fs.realpath(allowed).catch(() => undefined);
    if (!realFile) throw new Error('分享内容已不可用。');
    if (realDir && (realFile === realDir || realFile.startsWith(`${realDir}${path.sep}`))) {
        return realFile;
    }
    // 无法验证真实目录时拒绝读取，不能退回字符串校验放行。
    throw new Error('分享内容文件路径位于分享目录之外。');
}

export async function purgeExpiredImageShares(now = new Date()): Promise<number> {
    return purgeExpiredImageSharesForStore(await getImageShareStore(), now);
}

export async function purgeExpiredImageSharesForStore(
    store: unknown,
    now = new Date(),
    options: { purgeOrphanFiles?: boolean; orphanGraceMs?: number } = {}
): Promise<number> {
    if (!isImageShareCleanupStore(store)) return 0;
    await fs.mkdir(shareDir(), { recursive: true });
    const expiredRecords = await store.deleteExpiredImageShareRecords(now.toISOString());
    const fileResults = await Promise.allSettled(
        expiredRecords.map((record) => deleteFileIfExists(assertShareContentPathAllowed(record.contentFilename)))
    );
    fileResults.forEach((result, index) => {
        if (result.status === 'rejected') {
            // 记录已经删了，文件删不掉就只能靠下面的孤儿扫描兜底；至少要留下痕迹。
            appLogger.warn('删除过期分享文件失败，等待孤儿扫描重试。', {
                filename: expiredRecords[index]?.contentFilename
            });
        }
    });
    if (options.purgeOrphanFiles ?? true) {
        await purgeOrphanedShareFiles(
            await store.listImageShareRecords(),
            now.getTime(),
            readShareOrphanGraceMs(options.orphanGraceMs),
            makeRecordRechecker(store)
        );
    }
    return expiredRecords.length;
}

/**
 * 孤儿扫描的宽限窗口。
 *
 * 创建分享时先落文件、再写记录，扫描取记录和列目录之间也有窗口：落在窗口里的
 * 新文件「目录里有、记录里没有」。所以只清理比宽限期更旧的，且宽限期有下限：
 * 配成 0 等于关掉保护，正在建的分享会被直接删掉，因此最低保留 60 秒。
 */
const SHARE_ORPHAN_GRACE_MIN_MS = 60_000;
const SHARE_ORPHAN_GRACE_DEFAULT_MS = 10 * 60_000;

function readShareOrphanGraceMs(overrideMs?: number, env: Record<string, string | undefined> = process.env): number {
    const raw = env.SHARE_ORPHAN_GRACE_MS?.trim();
    let configured: number;
    if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs >= 0) {
        configured = overrideMs;
    } else if (!raw) {
        configured = SHARE_ORPHAN_GRACE_DEFAULT_MS;
    } else {
        const parsed = Number(raw);
        configured = Number.isFinite(parsed) && parsed >= 0 ? parsed : SHARE_ORPHAN_GRACE_DEFAULT_MS;
    }
    return Math.max(configured, SHARE_ORPHAN_GRACE_MIN_MS);
}

export async function verifyImageShareAccess(record: ImageShareRecord, accessCode?: string): Promise<boolean> {
    const normalizedAccessCode = normalizeAccessCode(accessCode);
    if (!record.accessCodeRequired) return true;
    // 记录说需要访问码却拿不到哈希/盐（旧数据、半截序列化）：必须拒绝，
    // 不能把「字段缺失」当成「不需要访问码」放行。
    if (!record.accessCodeHash || !record.accessCodeSalt) {
        return false;
    }
    if (!normalizedAccessCode) return false;
    if (record.accessCodeHash.startsWith(ACCESS_CODE_SCYPHER_PREFIX)) {
        const actual = Buffer.from(record.accessCodeHash.slice(ACCESS_CODE_SCYPHER_PREFIX.length), 'hex');
        if (actual.length !== ACCESS_CODE_HASH_BYTES) return false;
        // 慢哈希要挪出事件循环：同步版每次校验会把整个进程卡住几十毫秒，
        // 并发访问同一个分享时后面的人只能排队。
        const candidate = await deriveAccessCode(normalizedAccessCode, record.accessCodeSalt);
        return crypto.timingSafeEqual(actual, candidate);
    }
    // 旧记录：单轮 sha256，只用于校验历史分享，新分享不再产生这种摘要。
    const actual = Buffer.from(record.accessCodeHash, 'hex');
    const candidate = Buffer.from(hashLegacyAccessCode(normalizedAccessCode, record.accessCodeSalt), 'hex');
    return actual.length === candidate.length && crypto.timingSafeEqual(actual, candidate);
}

export function isImageShareExpired(record: ImageShareRecord, now = new Date()): boolean {
    return isExpired(record.expiresAt, now);
}

async function getImageShareStore(): Promise<ImageShareStateStore> {
    const store = await ensureAgentStateStoreReady();
    if (isImageShareStateStore(store)) {
        return store;
    }
    throw new Error('当前状态后端不支持图片分享元数据。');
}

function isImageShareStateStore(value: unknown): value is ImageShareStateStore {
    return (
        typeof value === 'object' &&
        value !== null &&
        'createImageShareRecord' in value &&
        'readImageShareRecord' in value &&
        'deleteExpiredImageShareRecords' in value &&
        'listImageShareRecords' in value &&
        typeof value.createImageShareRecord === 'function' &&
        typeof value.readImageShareRecord === 'function' &&
        typeof value.deleteExpiredImageShareRecords === 'function' &&
        typeof value.listImageShareRecords === 'function'
    );
}

function isImageShareCleanupStore(
    value: unknown
): value is Pick<ImageShareStateStore, 'deleteExpiredImageShareRecords' | 'listImageShareRecords'> {
    return (
        typeof value === 'object' &&
        value !== null &&
        'deleteExpiredImageShareRecords' in value &&
        'listImageShareRecords' in value &&
        typeof value.deleteExpiredImageShareRecords === 'function' &&
        typeof value.listImageShareRecords === 'function'
    );
}

/**
 * 记录快照之后、删除之前再按文件名复查一次：宽限期只保证「最近 60 秒」，
 * 万一某次创建卡了更久（数据库慢、事务排队），光靠快照会误删已入库的分享。
 */
function makeRecordRechecker(store: unknown): ((filename: string) => Promise<boolean>) | undefined {
    const candidate = store as Partial<ImageShareStateStore> | null;
    if (!candidate || typeof candidate.readImageShareRecord !== 'function') {
        if (candidate && !warnedRecheckerMissing.has(candidate)) {
            warnedRecheckerMissing.add(candidate);
            appLogger.warn('分享状态库不支持按记录复查，孤儿扫描只能依赖宽限期。');
        }
        return undefined;
    }
    const read = candidate.readImageShareRecord.bind(candidate);
    return async (filename) => {
        const token = filename.replace(/\.[a-z0-9]+$/i, '');
        // 不像分享内容名（旧数据、临时文件）：没有对应记录可查，也不必发无谓查询。
        if (!isShareToken(token)) return false;
        try {
            return Boolean(await read(token));
        } catch (error) {
            // 读不动就当记录还在：漏删一轮下次还会扫到，误删则是用户内容直接没了。
            appLogger.warn('孤儿扫描复查分享记录失败，本轮跳过该文件。', { filename, error });
            return true;
        }
    };
}

// 按 store 实例记录：换一个状态库时还要能再告一次警。
const warnedRecheckerMissing = new WeakSet<object>();

async function purgeOrphanedShareFiles(
    records: ImageShareRecord[],
    nowMs = Date.now(),
    graceMs = readShareOrphanGraceMs(),
    recordExists?: (filename: string) => Promise<boolean>
): Promise<void> {
    const entries = await fs.readdir(shareDir(), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const activeFilenames = new Set(records.map((record) => record.contentFilename));
    const candidates = entries.filter((entry) => entry.isFile() && !activeFilenames.has(entry.name));
    await Promise.allSettled(
        candidates.map(async (entry) => {
            const safePath = assertShareContentPathAllowed(entry.name);
            if (graceMs > 0) {
                const stat = await fs.stat(/* turbopackIgnore: true */ safePath).catch(() => undefined);
                if (!stat) return;
                if (nowMs - stat.mtimeMs < graceMs) return;
            }
            if (recordExists && (await recordExists(entry.name))) return;
            await deleteFileIfExists(safePath);
        })
    );
}
