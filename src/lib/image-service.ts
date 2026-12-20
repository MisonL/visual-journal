import { readAcceptedImageTaskDetails } from './accepted-image-task';
import {
    deleteFileIfExists,
    detectImageFormat,
    hasSupportedImageMagic,
    readImageDimensions,
    writeFileAtomicExclusive
} from './agent-file-utils';
import { appLogger } from './app-logger';
import {
    createImageResult,
    RequestValidationError,
    type StorageMode,
    type ValidOutputFormat
} from './image-request-utils';
import type { UpstreamRequestHeaders } from './image-upstream-profile';
import { downloadSameOriginImageAsBase64 } from './image-url-result';
import {
    createOrphanDeleteName,
    createOrphanKeepName,
    ORPHAN_DELETE_PREFIX,
    ORPHAN_MARKER_SUFFIX,
    ORPHAN_MARKER_TMP_MARK
} from './orphan-file-naming';
import { createBatchId, createImageFilename, resolveImageOutputDir } from './server-runtime';
import { validatePositiveIntegerImageSize } from './size-utils';
import crypto from 'crypto';
import fs from 'fs/promises';
import type OpenAI from 'openai';
import path from 'path';

export { readAcceptedImageTaskDetails } from './accepted-image-task';
export type { AcceptedImageTaskDetails } from './accepted-image-task';

const DEFAULT_ACCEPTED_IMAGE_TASK_MAX_ATTEMPTS = 3;
const DEFAULT_ACCEPTED_IMAGE_TASK_RETRY_DELAY_MS = 5_000;

/** 测试场景用环境变量压低默认等待（路由级测试无法注入 sleep）；部署不设置时保持 5 秒。 */
function readDefaultAcceptedImageTaskRetryDelayMs(env: Record<string, string | undefined> = process.env): number {
    const raw = env.IMAGE_ACCEPTED_TASK_RETRY_DELAY_MS?.trim();
    if (!raw) return DEFAULT_ACCEPTED_IMAGE_TASK_RETRY_DELAY_MS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_ACCEPTED_IMAGE_TASK_RETRY_DELAY_MS;
    return Math.min(parsed, MAX_ACCEPTED_IMAGE_TASK_RETRY_DELAY_MS);
}
const MAX_ACCEPTED_IMAGE_TASK_RETRY_DELAY_MS = 15_000;
const MAX_ACCEPTED_IMAGE_TASK_RETRY_AFTER_SECONDS = 300;
// Some upstreams round each output edge independently. Allow only the small
// pixel drift that can be corrected with transparent/opaque padding; larger
// aspect-ratio changes must still fail instead of distorting the subject.
const MIN_NORMALIZABLE_ASPECT_DRIFT_PX = 8;
const MAX_NORMALIZABLE_ASPECT_DRIFT_RATIO = 0.01;

export type PersistedOpenAiImage = {
    filename: string;
    b64Json: string;
    responseJson?: string;
    path?: string;
    outputFormat: ValidOutputFormat;
    filepath: string;
    mimeType: string;
    sizeBytes: number;
    width: number | null;
    height: number | null;
};

type ValidImagesResponse = OpenAI.Images.ImagesResponse & {
    data: NonNullable<OpenAI.Images.ImagesResponse['data']>;
};

export class InvalidOpenAiImagesResponseError extends Error {
    readonly result: unknown;

    constructor(result: unknown) {
        super('Images 响应无效或为空。');
        this.name = 'InvalidOpenAiImagesResponseError';
        this.result = result;
    }
}

export class MissingOpenAiImageDataError extends Error {
    readonly index: number;
    readonly result: unknown;
    readonly status = 502;

    constructor(index: number, result?: unknown) {
        super(`索引 ${index} 的图片数据缺少 base64 数据。`);
        this.name = 'MissingOpenAiImageDataError';
        this.index = index;
        this.result = result;
    }
}

export class AcceptedImageTaskResponseError extends Error {
    readonly taskId?: string;
    readonly pollUrl?: string;
    readonly retryAfterSeconds?: number;
    readonly status = 502;

    constructor(input: { taskId?: string; pollUrl?: string; retryAfterSeconds?: number }) {
        super('上游返回了异步图片任务，但没有拿到可直接消费的最终图片结果。');
        this.name = 'AcceptedImageTaskResponseError';
        this.taskId = input.taskId;
        this.pollUrl = input.pollUrl;
        this.retryAfterSeconds = input.retryAfterSeconds;
    }
}

export type RequestedImageDimensions = {
    width: number;
    height: number;
};

export class ImageDimensionMismatchError extends Error {
    readonly code = 'image_dimension_mismatch';
    readonly status = 502;
    readonly expected: RequestedImageDimensions;
    readonly actual: { width: number | null; height: number | null };

    constructor(expected: RequestedImageDimensions, actual: { width: number | null; height: number | null }) {
        super(
            actual.width === null || actual.height === null
                ? `上游图片尺寸无法识别，无法满足请求尺寸 ${expected.width}x${expected.height}。`
                : `上游图片尺寸 ${actual.width}x${actual.height} 与请求尺寸 ${expected.width}x${expected.height} 的宽高比不一致，无法安全归一化。`
        );
        this.name = 'ImageDimensionMismatchError';
        this.expected = expected;
        this.actual = actual;
    }
}

export function readRequestedImageDimensions(size: string | null | undefined): RequestedImageDimensions | undefined {
    if (!size || size === 'auto') return undefined;
    const match = /^(\d+)x(\d+)$/.exec(size);
    if (!match) return undefined;
    const width = Number(match[1]);
    const height = Number(match[2]);
    const validation = validatePositiveIntegerImageSize(width, height);
    if (!validation.valid) {
        throw new RequestValidationError(`请求尺寸无效：${validation.reason}`, 422);
    }
    return { width, height };
}

export function assertOpenAiImagesResponse(result: unknown): asserts result is ValidImagesResponse {
    const candidate = result as Partial<OpenAI.Images.ImagesResponse> | null | undefined;
    if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.data) || candidate.data.length === 0) {
        throw new InvalidOpenAiImagesResponseError(result);
    }
}

export function readRetryAfterSecondsHeader(value: unknown): number | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim();
    if (!/^[1-9]\d*$/.test(normalized)) return undefined;
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
    return parsed;
}

export async function resolveAcceptedImageTaskResponse<T extends OpenAI.Images.ImagesResponse>(
    operation: () => Promise<{ data: T; response?: Response }>,
    options: {
        abortSignal?: AbortSignal;
        maxAttempts?: number;
        retryDelayMs?: number;
        sleep?: (ms: number, abortSignal?: AbortSignal) => Promise<void>;
        onAcceptedTask?: (details: AcceptedImageTaskResponseError, attempt: number, delayMs: number) => void;
    } = {}
): Promise<T> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_ACCEPTED_IMAGE_TASK_MAX_ATTEMPTS);
    const sleep = options.sleep ?? delayAcceptedImageTaskResponse;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        throwIfAcceptedImageTaskRetryAborted(options.abortSignal);
        const { data, response } = await operation();
        const acceptedTask = readAcceptedImageTaskDetails(data);
        if (!acceptedTask) return data;

        const retryDelayMs = readAcceptedImageTaskRetryDelayMs(
            response?.headers.get('retry-after'),
            options.retryDelayMs ?? readDefaultAcceptedImageTaskRetryDelayMs()
        );
        const error = new AcceptedImageTaskResponseError({
            ...acceptedTask,
            retryAfterSeconds: Math.ceil(retryDelayMs / 1000)
        });
        if (attempt >= maxAttempts) throw error;
        options.onAcceptedTask?.(error, attempt, retryDelayMs);
        await sleep(retryDelayMs, options.abortSignal);
    }

    throw new Error('UNREACHABLE: resolveAcceptedImageTaskResponse exhausted without return or throw.');
}

function delayAcceptedImageTaskResponse(ms: number, abortSignal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            abortSignal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);

        const onAbort = () => {
            clearTimeout(timeout);
            reject(readAbortReason(abortSignal));
        };

        if (abortSignal?.aborted) {
            onAbort();
            return;
        }
        abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
}

function throwIfAcceptedImageTaskRetryAborted(abortSignal?: AbortSignal): void {
    if (!abortSignal?.aborted) return;
    throw readAbortReason(abortSignal);
}

function readAbortReason(abortSignal?: AbortSignal): Error {
    if (abortSignal?.reason instanceof Error) return abortSignal.reason;
    if (abortSignal?.reason !== undefined) {
        return new DOMException(`The operation was aborted: ${String(abortSignal.reason)}`, 'AbortError');
    }
    return new DOMException('The operation was aborted.', 'AbortError');
}

function readAcceptedImageTaskRetryDelayMs(value: unknown, fallbackMs: number): number {
    const retryAfterSeconds = readRetryAfterSecondsHeader(value);
    if (retryAfterSeconds === undefined) return Math.min(fallbackMs, MAX_ACCEPTED_IMAGE_TASK_RETRY_DELAY_MS);
    return Math.min(retryAfterSeconds, MAX_ACCEPTED_IMAGE_TASK_RETRY_AFTER_SECONDS) * 1000;
}

// 批量落盘中途失败后的清理重试：一次 EACCES 或临时 I/O 失败会让没有元数据
// 引用的文件永久留在磁盘上（默认 WebUI 自动清理关闭，没有别的清理路径）。
const ORPHAN_FILE_CLEANUP_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** 测试用：注入删除失败（模拟 EACCES 等 I/O 错误）。 */
let orphanFileDeleteFailureHook: ((filepath: string) => void) | undefined;
/** 测试用：注入身份读取失败（模拟 EACCES 等 I/O 错误）。 */
let orphanFileIdentityReadFailureHook: ((filepath: string) => void) | undefined;
/** 测试用：注入删除临时名下链接失败。 */
let orphanFileQuarantineUnlinkFailureHook: ((filepath: string) => void) | undefined;
const ORPHAN_FILE_CLEANUP_MAX_PENDING = 200;
const ORPHAN_FILE_CLEANUP_MAX_ATTEMPTS = ORPHAN_FILE_CLEANUP_RETRY_DELAYS_MS.length;

/** 测试用：让删除操作按需失败（模拟权限或临时 I/O 错误）。 */
export function setOrphanFileDeleteFailureHookForTests(hook: ((filepath: string) => void) | undefined): void {
    orphanFileDeleteFailureHook = hook;
}

/** 测试用：让身份读取按需失败。 */
export function setOrphanFileIdentityReadFailureHookForTests(hook: ((filepath: string) => void) | undefined): void {
    orphanFileIdentityReadFailureHook = hook;
}

/** 测试用：让删除临时名下的链接按需失败。 */
export function setOrphanFileQuarantineUnlinkFailureHookForTests(hook: ((filepath: string) => void) | undefined): void {
    orphanFileQuarantineUnlinkFailureHook = hook;
}

/** 测试用：取消自动重试定时器（不影响待清理集合内容）。 */
export function clearPendingOrphanFileCleanupTimerForTests(): void {
    if (orphanCleanupTimer !== null) {
        clearTimeout(orphanCleanupTimer);
        orphanCleanupTimer = null;
    }
}

/** 测试用：看当前待清理集合里每条记录的路径与已用重试次数。 */
export function pendingOrphanFileCleanupEntriesForTests(): { filepath: string; attempts: number }[] {
    return [...pendingOrphanFileCleanup.values()].map((entry) => ({
        filepath: entry.filepath,
        attempts: entry.attempts
    }));
}
export type FileIdentity = { size: number; mtimeMs: number; ino: number; sha256: string };
type PendingOrphanFile = { filepath: string; identity: FileIdentity | undefined; attempts: number };
const pendingOrphanFileCleanup = new Map<string, PendingOrphanFile>();
let orphanCleanupTimer: ReturnType<typeof setTimeout> | null = null;
let orphanCleanupRunning = false;
/** 正在登记（已占容量、还没写进集合）的路径数。 */
let orphanCleanupReservedSlots = 0;

/** 当前还等着重试删除的文件数量（测试用）。 */
export function pendingOrphanFileCleanupCount(): number {
    return pendingOrphanFileCleanup.size;
}

/** 清空待清理集合（测试用）：不同用例之间互不影响。 */
export function resetPendingOrphanFileCleanupForTests(): void {
    pendingOrphanFileCleanup.clear();
    orphanCleanupReservedSlots = 0;
    if (orphanCleanupTimer !== null) {
        clearTimeout(orphanCleanupTimer);
        orphanCleanupTimer = null;
    }
    orphanCleanupRunning = false;
}

/** 批量落图失败后清理这一批已经写盘的文件；删不掉的会排重试。 */
export async function cleanupFailedBatchFiles(filepaths: string[]): Promise<void> {
    await Promise.all(filepaths.map((filepath) => deleteOrphanFile(filepath)));
    if (pendingOrphanFileCleanup.size > 0) {
        scheduleOrphanFileCleanupRetry();
    }
}

async function deleteOrphanFile(filepath: string, expected?: FileIdentity): Promise<boolean> {
    const previous = pendingOrphanFileCleanup.get(filepath);
    if (expected === undefined && previous?.identity === undefined && previous !== undefined) {
        // 一开始就没读到身份（权限、IO 错误）：不知道这个路径上现在是哪个
        // 文件，重试也不能删——删掉的可能正是另一批已经交付的结果。
        // 之后就算读得到身份，也无法确认还是原来那个文件，所以直接放弃。
        pendingOrphanFileCleanup.delete(filepath);
        appLogger.warn('产物文件身份读不到，放弃删除。', { filepath, attempts: previous.attempts + 1 });
        return false;
    }
    try {
        const outcome = await deleteFileIfIdentityMatchesDetailed(filepath, expected);
        if (outcome.kind === 'deleted' || outcome.kind === 'gone') {
            pendingOrphanFileCleanup.delete(filepath);
            return true;
        }
        if (outcome.kind === 'failed') {
            // 文件留在临时名下：登记临时路径，后面的重试直接删它。
            // 原路径上现在是别人的文件，不能再按原路径重试（会删错）。
            pendingOrphanFileCleanup.delete(filepath);
            const registered = registerPendingOrphanFile(
                outcome.quarantinePath,
                outcome.identity,
                (previous?.attempts ?? 0) + 1
            );
            if (!registered) {
                appLogger.error('产物文件清理重试用尽，放弃删除。', {
                    filepath: outcome.quarantinePath,
                    attempts: (previous?.attempts ?? 0) + 1
                });
            }
            return false;
        }
        // 那个路径上的文件已经不是我们登记的那一个：不再删，也不能重试。
        pendingOrphanFileCleanup.delete(filepath);
        return false;
    } catch (cleanupError) {
        appLogger.error('清理批量落盘中途失败的产物文件失败。', cleanupError);
        const attempts = (previous?.attempts ?? 0) + 1;
        if (attempts > ORPHAN_FILE_CLEANUP_MAX_ATTEMPTS) {
            // 这个文件重试这么多次都删不掉（多半是权限问题）：继续重试也只是
            // 反复报同一个错，把它从待清理集合里去掉，集合不会无限增长。
            pendingOrphanFileCleanup.delete(filepath);
            appLogger.error('产物文件清理重试用尽，放弃删除。', { filepath, attempts });
            return false;
        }
        // 身份沿用第一次读到的：中途文件被换掉时，重新读到的身份是新文件的，
        // 拿它当「要删的那个文件」，下一轮就会把别人的文件删掉。
        let identity = previous?.identity;
        if (!identity) {
            // 容量检查和占位必须同步做完：多个批次同时失败时，检查和登记
            // 之间只要有一次 await，就会一起挤进集合，上限形同虚设。
            if (pendingOrphanFileCleanup.size + orphanCleanupReservedSlots >= ORPHAN_FILE_CLEANUP_MAX_PENDING) {
                // 待清理集合有上限：磁盘上没元数据引用的文件是少数，多了说明是
                // 目录权限之类的问题，继续攒路径只会让每轮重试越来越重。
                appLogger.warn('待清理的产物文件过多，放弃登记新的路径。', { filepath });
                return false;
            }
            orphanCleanupReservedSlots += 1;
            try {
                // 读不到身份（权限、IO 错误）不是「文件没了」：这次先记着
                // 「身份未知」，下一轮重试时再读一次。
                identity = await readFileIdentity(filepath, { withDigest: true }).catch(() => undefined);
            } finally {
                orphanCleanupReservedSlots -= 1;
            }
        }
        pendingOrphanFileCleanup.set(filepath, { filepath, identity, attempts });
        return false;
    }
}

/**
 * 登记一条待清理记录。
 *
 * 容量检查和登记必须同步做完：多个批次同时失败时，检查和登记之间只要有
 * 一次 await，就会一起挤进集合，上限形同虚设。重试次数按已用的次数往上加，
 * 不重置——重置会让重试永远停不下来。
 */
function registerPendingOrphanFile(filepath: string, identity: FileIdentity | undefined, attempts: number): boolean {
    if (attempts > ORPHAN_FILE_CLEANUP_MAX_ATTEMPTS) return false;
    const isNewPath = !pendingOrphanFileCleanup.has(filepath);
    if (isNewPath) {
        if (pendingOrphanFileCleanup.size + orphanCleanupReservedSlots >= ORPHAN_FILE_CLEANUP_MAX_PENDING) {
            appLogger.warn('待清理的产物文件过多，放弃登记新的路径。', { filepath });
            return false;
        }
        orphanCleanupReservedSlots += 1;
    }
    pendingOrphanFileCleanup.set(filepath, { filepath, identity, attempts });
    if (isNewPath) orphanCleanupReservedSlots -= 1;
    return true;
}

/**
 * 记下文件的大小、修改时间和内容摘要：重试时文件已经换成别的内容就不能删。
 *
 * 内容摘要也记上：同一个路径上的文件被换掉时，新文件的大小和修改时间
 * 可能和旧文件一样（时间戳精度有限，inode 也可能被系统复用），
 * 只有内容不同才能确定换了。
 */
export async function readFileIdentity(
    filepath: string,
    options?: { withDigest?: boolean }
): Promise<FileIdentity | undefined> {
    try {
        if (orphanFileIdentityReadFailureHook) orphanFileIdentityReadFailureHook(filepath);
        const stat = await fs.stat(filepath);
        // 没有要跟别的身份比对时不用算摘要：读一遍几 MB 的图只为拿个
        // 「是不是同一个文件」的结论，是白花的 IO。
        const sha256 = options?.withDigest === false ? '' : await hashFileContents(filepath);
        return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, sha256 };
    } catch (error) {
        // 只有「文件不在了」才当作没有；权限、IO 错误这类读不到状态的
        // 情况当成「读不到」，不能当成文件已经没了（那样就再也不会删）。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** 测试用：统计算过多少次内容摘要。 */
let orphanFileDigestComputations = 0;

/** 测试用：看算过多少次内容摘要。 */
export function orphanFileDigestComputationCountForTests(): number {
    return orphanFileDigestComputations;
}

/** 测试用：清零内容摘要计数。 */
export function resetOrphanFileDigestComputationCountForTests(): void {
    orphanFileDigestComputations = 0;
}

/** 流式算文件内容摘要：图片有几 MB，一次读进内存没必要。 */
async function hashFileContents(filepath: string): Promise<string> {
    orphanFileDigestComputations += 1;
    const hash = crypto.createHash('sha256');
    const handle = await fs.open(filepath, 'r');
    try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
        }
    } finally {
        await handle.close();
    }
    return hash.digest('hex');
}

export type DeleteOutcome =
    { kind: 'deleted' | 'gone' | 'changed' } | { kind: 'failed'; quarantinePath: string; identity: FileIdentity };

/**
 * 只删确认是登记过的那一个文件。
 *
 * 先按身份核对，再把文件改名到临时名，最后删临时名：改名是原子的，
 * 中间没有「核对完又被别人换掉」的窗口。核对不上就把文件放回去（它不是
 * 我们的文件，可能是另一批已经交付出去的结果）。
 */
/**
 * 按身份删除一个产物文件。
 *
 * 返回 failed 时文件停在临时路径下（quarantinePath），调用方必须把它
 * 登记起来继续处理，否则那个文件就没人管了。
 */
export async function deleteFileIfIdentityMatches(filepath: string, expected?: FileIdentity): Promise<DeleteOutcome> {
    return deleteFileIfIdentityMatchesDetailed(filepath, expected);
}

async function deleteFileIfIdentityMatchesDetailed(filepath: string, expected?: FileIdentity): Promise<DeleteOutcome> {
    // 只有要跟已登记的身份比对时才需要摘要；首次尝试没有可比对象。
    const before = await readFileIdentity(filepath, { withDigest: expected !== undefined });
    if (!before) return { kind: 'gone' };
    if (expected && !isSameFileIdentity(before, expected)) return { kind: 'changed' };
    // 已经是临时名了：直接删，不要再改成新的随机名。每次重试都改名的话，
    // 删不掉的文件每轮都会多留一个名字。
    if (path.basename(filepath).startsWith(ORPHAN_DELETE_PREFIX)) {
        // 重试时身份已经核对过（上面的 expected 比对）：补打标记，进程再
        // 崩一次清扫也认得这是我们的文件。标记只是给清扫的保险，写不进去
        // 也要继续删（删掉就没有残留了）。
        await markQuarantineVerified(filepath, before).catch(() => undefined);
        if (orphanFileDeleteFailureHook) orphanFileDeleteFailureHook(filepath);
        await deleteFileIfExists(filepath);
        await clearQuarantineMarker(filepath);
        return { kind: 'deleted' };
    }
    // 名字里带改名时间戳：崩溃遗留的临时文件按这个时间算「有多旧」，
    // 不能拿文件修改时间（老文件刚改名会被当成陈旧文件）。
    const quarantine = path.join(path.dirname(filepath), createOrphanDeleteName());
    // 先写标记再改名：改名成功就一定带着「这是哪个文件」的身份信息，
    // 进程在改名后、核对前崩溃也能被清扫安全回收（身份不符就不删）。
    try {
        await markQuarantineVerified(quarantine, before);
    } catch (markerError) {
        await clearQuarantineMarker(quarantine);
        throw markerError;
    }
    try {
        await fs.rename(filepath, quarantine);
    } catch (renameError) {
        await clearQuarantineMarker(quarantine);
        if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'gone' };
        throw renameError;
    }
    let after: FileIdentity | undefined;
    try {
        after = await readFileIdentity(quarantine, { withDigest: expected !== undefined });
    } catch (identityError) {
        // 改完名之后读不到身份：先把它放回原处，不能让文件停在临时名下
        // 没人管（那会变成真正的孤儿文件）。放不回去（原处已被别的文件
        // 占用）时，保留临时路径和改名前的身份：外层不能去读原路径的身份
        // （那已经是别的批次的新文件了），只能继续盯着临时路径。
        const restored = await restoreQuarantinedFile(quarantine, filepath);
        if (restored === 'leftover') {
            // 原路径恢复好了，临时名还留着：两边都登记。
            registerQuarantineLeftover(quarantine, before, pendingOrphanFileCleanup.get(filepath)?.attempts ?? 0);
            throw identityError;
        }
        if (restored === 'blocked') {
            // 身份没读到（读身份这一步就失败了）：用改名前记下的那份，
            // 它至少是同一个文件的大小和修改时间。
            return { kind: 'failed', quarantinePath: quarantine, identity: before };
        }
        throw identityError;
    }
    if (!after) return { kind: 'gone' };
    if (!expected || isSameFileIdentity(after, expected)) {
        // 身份核对通过（这个临时名下的文件确实是该删的那个）：把标记更新
        // 成核对后的身份。这是锦上添花：before 的标记已经写过（rename 不改
        // 身份），更新失败不能反过来中止删除、把文件丢在临时名下。
        await markQuarantineVerified(quarantine, after).catch((markerError) => {
            appLogger.warn('更新隔离文件标记失败，继续按改名前的标记清理。', markerError);
        });
    }
    if (expected && !isSameFileIdentity(after, expected)) {
        // 改到的不是登记过的那个文件（期间被别的写入换掉了）：把它放回去，
        // 不能删——那可能是另一批已经交付出去的结果。
        const restored = await restoreQuarantinedFile(quarantine, filepath);
        if (restored === 'leftover') {
            // 临时名是那个被换过的文件的重复名字，本来就要删：把标记更新成
            // 核对后的身份，登记失败或崩溃时清扫也能核验后回收。
            await markQuarantineVerified(quarantine, after).catch(() => undefined);
        }
        if (restored === 'leftover') {
            // 原路径恢复好了（那是别人的文件，不能删）；临时名还留着，
            // 登记它去删这个多出来的名字。
            registerQuarantineLeftover(quarantine, after, pendingOrphanFileCleanup.get(filepath)?.attempts ?? 0);
        }
        if (restored === 'blocked') {
            // 放不回去：这不是我们的文件（身份不匹配），不能登记进待清理
            // 集合去删它。把名字改成 .orphan-keep-*，免得被崩溃清扫按
            // .orphan-delete-* 清掉。先改名、后清标记：改名失败时标记还在
            // （内容和文件对不上，清扫不会删），不会留下无标记的临时名。
            const keepPath = path.join(path.dirname(quarantine), createOrphanKeepName());
            let moved = false;
            try {
                if (orphanFileKeepRenameFailureHook) orphanFileKeepRenameFailureHook(quarantine);
                await fs.rename(quarantine, keepPath);
                moved = true;
            } catch (renameError) {
                appLogger.error('保留残留文件改名失败，标记保留在原临时名下。', renameError);
            }
            if (moved) {
                // keep 文件不在任何自动回收路径里，留下带原始路径的元数据
                // 标记，人工排查时能知道它是哪个文件、从哪来。
                await markQuarantineVerified(keepPath, after, filepath).catch((markerError) => {
                    appLogger.warn('保留残留文件写元数据标记失败。', markerError);
                });
                await clearQuarantineMarker(quarantine);
            }
            appLogger.error('产物文件被替换后无法放回原处，文件暂留在保留名下。', {
                quarantine,
                keepPath,
                moved,
                sourcePath: filepath
            });
        }
        return { kind: 'changed' };
    }
    try {
        if (orphanFileDeleteFailureHook) orphanFileDeleteFailureHook(filepath);
        await deleteFileIfExists(quarantine);
        await clearQuarantineMarker(quarantine);
    } catch (deleteError) {
        // 删不掉就放回原处：文件还在原路径上，后面的重试还能找到它。
        const restored = await restoreQuarantinedFile(quarantine, filepath);
        if (restored === 'leftover') {
            // 原路径恢复好了，临时名还留着：两边都登记。
            registerQuarantineLeftover(quarantine, after, pendingOrphanFileCleanup.get(filepath)?.attempts ?? 0);
        }
        if (restored === 'blocked') {
            // 原处已经被别的文件占了：文件留在临时名下，登记这个临时路径，
            // 后面的重试直接删它，不会变成没人管的孤儿。登记的身份要带
            // 摘要：首次尝试没算过，后面的重试才有得比对。
            // 补算摘要失败也不能把这条路径丢给外层：外层会转去读原路径
            // 的身份（原路径上可能是别的批次的新文件），登记进去就会误删。
            // 这里直接用改名前记下的那份身份返回，临时路径继续被跟踪。
            let identity = after;
            if (!identity.sha256) {
                identity = (await readFileIdentity(quarantine, { withDigest: true }).catch(() => undefined)) ?? before;
            }
            return { kind: 'failed', quarantinePath: quarantine, identity };
        }
        throw deleteError;
    }
    return { kind: 'deleted' };
}

export function isSameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
    if (left.size !== right.size || left.mtimeMs !== right.mtimeMs) return false;
    // 双方都有摘要时以摘要为准；只有一方没有摘要（摘要读失败的回退）时，
    // 至少再比一下 inode。inode 会被系统复用，所以它只在没有摘要的
    // 这条回退路径上当补充证据；连 inode 都拿不到就不删（宁可留着）。
    if (left.sha256 && right.sha256) return left.sha256 === right.sha256;
    if (left.ino > 0 && right.ino > 0) return left.ino === right.ino;
    return false;
}

/**
 * 把改到临时名的文件放回原处。
 *
 * 用硬链接而不是改名：改名会覆盖原处已经存在的文件（那可能是别的批次
 * 刚写上去、已经交付给用户的结果）。
 *
 * 返回三种结果：
 * - restored：原路径恢复好了，临时名也删干净了。
 * - leftover：原路径恢复好了，但临时名删不掉（两个名字指向同一个文件）。
 *   调用方必须把临时名也登记进待清理集合，不能当没这回事。
 * - blocked：原路径被别的文件占了（或链接建不起来），文件只留在临时名下。
 */
type RestoreOutcome = 'restored' | 'leftover' | 'blocked';

async function restoreQuarantinedFile(quarantine: string, filepath: string): Promise<RestoreOutcome> {
    try {
        await fs.link(quarantine, filepath);
    } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
            // 临时名已经被别的清理者删掉了：没有东西要放回，也没有东西要登记。
            return 'restored';
        }
        if (code === 'EEXIST') {
            // 原处已经有别的文件了：不能覆盖，那个文件不是我们的。
            return 'blocked';
        }
        appLogger.warn('把改名的产物文件放回原处失败。', linkError);
        return 'blocked';
    }
    try {
        if (orphanFileQuarantineUnlinkFailureHook) orphanFileQuarantineUnlinkFailureHook(quarantine);
        await deleteFileIfExists(quarantine);
        await clearQuarantineMarker(quarantine);
    } catch (unlinkError) {
        appLogger.warn('删除临时名下的产物文件失败。', unlinkError);
        return 'leftover';
    }
    return 'restored';
}

/**
 * 临时名旁边的标记：名字、身份（大小/修改时间/inode）。
 *
 * 标记在改名之前就写好，所以「改名成功」必然带着标记；崩溃清扫读标记、
 * 核验磁盘上这个临时名的身份确实就是标记里那份，才敢删。
 */
function quarantineMarkerPath(quarantine: string): string {
    return `${quarantine}${ORPHAN_MARKER_SUFFIX}`;
}

let orphanFileMarkerWriteFailureHook: ((quarantine: string) => void) | undefined;
let orphanFileKeepRenameFailureHook: ((quarantine: string) => void) | undefined;

/** 测试用：注入「保留残留改名失败」。 */
export function setOrphanFileKeepRenameFailureHookForTests(hook: ((quarantine: string) => void) | undefined): void {
    orphanFileKeepRenameFailureHook = hook;
}

/** 测试用：注入「写标记失败」。 */
export function setOrphanFileMarkerWriteFailureHookForTests(hook: ((quarantine: string) => void) | undefined): void {
    orphanFileMarkerWriteFailureHook = hook;
}

async function markQuarantineVerified(quarantine: string, identity: FileIdentity, sourcePath?: string): Promise<void> {
    if (orphanFileMarkerWriteFailureHook) orphanFileMarkerWriteFailureHook(quarantine);
    const payload = JSON.stringify({
        size: identity.size,
        mtimeMs: identity.mtimeMs,
        ino: identity.ino,
        sha256: identity.sha256,
        ...(sourcePath ? { sourcePath } : {})
    });
    // 写不进去就让调用方停手：没有标记的临时名崩溃后没人认领。
    // 先写临时文件再改名：写到一半失败不会把之前有效的标记截成半截。
    const markerPath = quarantineMarkerPath(quarantine);
    const tmpMarkerPath = `${markerPath}${ORPHAN_MARKER_TMP_MARK}${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        await fs.writeFile(tmpMarkerPath, payload, 'utf8');
        await fs.rename(tmpMarkerPath, markerPath);
    } catch (error) {
        await deleteFileIfExists(tmpMarkerPath).catch(() => false);
        throw error;
    }
}

async function clearQuarantineMarker(quarantine: string): Promise<void> {
    await deleteFileIfExists(quarantineMarkerPath(quarantine)).catch((error) => {
        appLogger.warn('清理隔离文件标记失败。', error);
        return false;
    });
}

/** 原路径恢复成功但临时名没删掉：把临时名也登记进待清理集合。 */
function registerQuarantineLeftover(
    quarantine: string,
    identity: FileIdentity | undefined,
    previousAttempts: number
): void {
    const registered = registerPendingOrphanFile(quarantine, identity, previousAttempts + 1);
    if (!registered) {
        appLogger.warn('临时名下的产物文件无法登记进待清理集合。', { quarantine });
    }
}

/**
 * 整个待清理集合只走一条重试链：每批失败都另起一条链的话，一轮重试会把
 * 每个文件都试 N 次。新失败的文件直接并入同一个集合。
 */
function scheduleOrphanFileCleanupRetry(): void {
    if (orphanCleanupTimer !== null || orphanCleanupRunning) return;
    if (pendingOrphanFileCleanup.size === 0) return;
    // 取整组里最慢的退避：用最小值的话，每并入一个刚失败的文件就会把
    // 老条目的退避拉回 5 秒，顽固文件会在十几秒内把三次机会烧光。
    const nextAttempt = Math.max(...[...pendingOrphanFileCleanup.values()].map((entry) => entry.attempts - 1));
    const delay = ORPHAN_FILE_CLEANUP_RETRY_DELAYS_MS[nextAttempt];
    if (delay === undefined) return;
    orphanCleanupTimer = setTimeout(() => {
        orphanCleanupTimer = null;
        orphanCleanupRunning = true;
        void (async () => {
            try {
                await runPendingOrphanFileCleanupOnce();
            } finally {
                // 这轮跑完之前不能起下一轮：两轮同时跑会重复删除，也会让
                // 每个文件实际被删的次数超过上限。
                orphanCleanupRunning = false;
                scheduleOrphanFileCleanupRetry();
            }
        })();
    }, delay);
    (orphanCleanupTimer as { unref?: () => void }).unref?.();
}

/** 跑一轮待清理重试：逐个按登记时的身份核对后删除。 */
export async function runPendingOrphanFileCleanupOnce(): Promise<void> {
    for (const [filepath, entry] of [...pendingOrphanFileCleanup]) {
        await deleteOrphanFile(filepath, entry.identity);
    }
}

export async function persistOpenAiImages(options: {
    result: OpenAI.Images.ImagesResponse;
    outputFormat: ValidOutputFormat;
    storageMode: StorageMode;
    includeBase64: boolean;
    normalizeOutputFormat?: boolean;
    targetDimensions?: RequestedImageDimensions;
    /**
     * 渠道声明不遵循请求尺寸时置为 false：接受上游真实尺寸，
     * 不缩放、不因宽高比偏差报错，并把真实尺寸如实写进结果。
     */
    enforceTargetDimensions?: boolean;
    batchId?: string;
    apiBaseUrl?: string;
    apiKey?: string;
    upstreamProxyUrl?: string;
    upstreamHeaders?: UpstreamRequestHeaders;
    abortSignal?: AbortSignal;
    /**
     * 文件写盘前调用：调用方可以在文件出现在磁盘上之前登记这个路径
     * （比如登记「还没入库、待回收」的记录）。写盘和登记之间进程退出时，
     * 登记过的路径恢复时按「文件可能不存在」处理即可。
     */
    beforeWrite?: (filepath: string) => Promise<void>;
}): Promise<PersistedOpenAiImage[]> {
    const result = options.result;
    assertOpenAiImagesResponse(result);
    const outputDir = resolveImageOutputDir();
    if (options.storageMode === 'fs') {
        await fs.mkdir(outputDir, { recursive: true });
    }
    const batchId = options.batchId || createBatchId();
    const persisted: PersistedOpenAiImage[] = [];
    const imageItems = result.data;
    // 这一批里已经写盘的文件：中途失败时要把它们删掉，否则磁盘上留着没有
    // 任何元数据引用的图（用户没拿到结果，也没有历史条目指向它们）。
    const writtenFilepaths: string[] = [];

    // 逐张 准备→落盘→释放：以前先把 n 张都准备好再统一落盘，所有解码 buffer 和
    // base64 副本同时驻留内存（n=4 时 RSS 多涨约 20MB）。现在每一张处理完就写出，
    // 只保留结果元数据（b64Json 仅在调用方明确要求 includeBase64 时保留）。
    try {
        for (const [index, imageData] of imageItems.entries()) {
            const b64Json =
                imageData.b64_json ||
                (imageData.url
                    ? await downloadSameOriginImageAsBase64({
                          imageUrl: imageData.url,
                          apiBaseUrl: options.apiBaseUrl,
                          apiKey: options.apiKey,
                          upstreamProxyUrl: options.upstreamProxyUrl,
                          upstreamHeaders: options.upstreamHeaders,
                          abortSignal: options.abortSignal
                      })
                    : undefined);
            if (!b64Json) {
                throw new MissingOpenAiImageDataError(index, result);
            }
            const sourceBuffer = Buffer.from(b64Json, 'base64');
            if (!hasSupportedImageMagic(sourceBuffer)) {
                // base64 解码是宽松的：'!!!!' 会解成空 buffer，以前会落一个 0 字节的「图片」并报成功。
                throw new InvalidOpenAiImagesResponseError(result);
            }
            const targetDimensions = options.enforceTargetDimensions === false ? undefined : options.targetDimensions;
            const buffer =
                options.normalizeOutputFormat || targetDimensions
                    ? await normalizeImageBuffer(sourceBuffer, options.outputFormat, targetDimensions)
                    : sourceBuffer;
            const detectedFormat = detectImageFormat(buffer, options.outputFormat);
            const filename = createImageFilename(batchId, index, detectedFormat.outputFormat);
            const filepath = path.join(outputDir, filename);
            if (options.storageMode === 'fs') {
                if (options.beforeWrite) await options.beforeWrite(filepath);
                // 排他写入：文件名撞上已有文件时直接失败，不覆盖那个文件
                // （它可能正被历史条目引用），也不会把它算进这一批的清理范围。
                await writeFileAtomicExclusive(filepath, buffer);
                writtenFilepaths.push(filepath);
            }
            const dimensions = readImageDimensions(buffer);
            // 调用方不要内联数据时完全不编码：Agent 的 path 模式只用 responseJson，
            // 以前每张图仍会生成一份 base64 字符串并留在结果里（10 张 1MiB 图 = 14MB）。
            const persistedB64Json = options.includeBase64 ? buffer.toString('base64') : '';
            const legacyResult = createImageResult(
                filename,
                persistedB64Json,
                detectedFormat.outputFormat,
                options.storageMode
            );
            persisted.push({
                filename,
                b64Json: persistedB64Json,
                ...(options.includeBase64 ? { responseJson: persistedB64Json } : {}),
                ...(legacyResult.path ? { path: legacyResult.path } : {}),
                outputFormat: detectedFormat.outputFormat,
                filepath,
                mimeType: detectedFormat.mimeType,
                sizeBytes: buffer.byteLength,
                width: dimensions.width,
                height: dimensions.height
            });
        }
    } catch (error) {
        // 这一批中途失败：已经写盘的前几张没有任何元数据引用（结果没返回，
        // 产物记录也没写），留着就是磁盘上的孤儿文件。删掉再把原始错误抛出去。
        await cleanupFailedBatchFiles(writtenFilepaths);
        throw error;
    }

    return persisted;
}

export async function normalizeImageBuffer(
    buffer: Buffer,
    outputFormat: ValidOutputFormat,
    targetDimensions?: RequestedImageDimensions
): Promise<Buffer> {
    const detectedFormat = detectImageFormat(buffer, outputFormat);
    const sourceDimensions = readImageDimensions(buffer);
    if (targetDimensions) {
        const targetValidation = validatePositiveIntegerImageSize(targetDimensions.width, targetDimensions.height);
        if (!targetValidation.valid) {
            throw new RequestValidationError(`请求尺寸无效：${targetValidation.reason}`, 422);
        }
    }
    const aspectRatioDrift = targetDimensions
        ? readAspectRatioDriftPixels(sourceDimensions, targetDimensions)
        : undefined;
    if (targetDimensions && aspectRatioDrift === undefined) {
        throw new ImageDimensionMismatchError(targetDimensions, sourceDimensions);
    }
    if (detectedFormat.outputFormat === outputFormat && dimensionsMatch(sourceDimensions, targetDimensions)) {
        return buffer;
    }
    const { default: sharp } = await import('sharp');
    let image = sharp(buffer);
    if (targetDimensions) {
        image = image.resize(targetDimensions.width, targetDimensions.height, {
            fit: aspectRatioDrift === 0 ? 'fill' : 'contain',
            ...(aspectRatioDrift === 0
                ? {}
                : { background: outputFormat === 'jpeg' ? '#ffffff' : { r: 0, g: 0, b: 0, alpha: 0 } })
        });
    }
    if (outputFormat === 'webp') return image.webp({ quality: 100 }).toBuffer();
    if (outputFormat === 'jpeg') return image.jpeg({ quality: 100 }).toBuffer();
    return image.png().toBuffer();
}

function dimensionsMatch(
    actual: { width: number | null; height: number | null },
    expected: RequestedImageDimensions | undefined
): boolean {
    return (
        expected === undefined ||
        (actual.width !== null &&
            actual.height !== null &&
            actual.width === expected.width &&
            actual.height === expected.height)
    );
}

function readAspectRatioDriftPixels(
    actual: { width: number | null; height: number | null },
    expected: RequestedImageDimensions
): number | undefined {
    if (actual.width === null || actual.height === null) return undefined;
    if (actual.width <= 0 || actual.height <= 0) return undefined;
    if (BigInt(actual.width) * BigInt(expected.height) === BigInt(actual.height) * BigInt(expected.width)) {
        return 0;
    }

    const heightDrift = Math.abs((actual.height * expected.width) / actual.width - expected.height);
    const widthDrift = Math.abs((actual.width * expected.height) / actual.height - expected.width);
    const drift = Math.min(heightDrift, widthDrift);
    const relativeDrift = drift / Math.min(expected.width, expected.height);
    const maxDriftPixels = Math.max(
        MIN_NORMALIZABLE_ASPECT_DRIFT_PX,
        Math.ceil(Math.min(expected.width, expected.height) * MAX_NORMALIZABLE_ASPECT_DRIFT_RATIO)
    );
    return drift <= maxDriftPixels && relativeDrift <= MAX_NORMALIZABLE_ASPECT_DRIFT_RATIO ? drift : undefined;
}

export function persistedImageToLegacyResponse(image: PersistedOpenAiImage): {
    filename: string;
    b64_json: string;
    path?: string;
    output_format: string;
} {
    return {
        filename: image.filename,
        b64_json: image.responseJson || image.b64Json,
        output_format: image.outputFormat,
        ...(image.path ? { path: image.path } : {})
    };
}
