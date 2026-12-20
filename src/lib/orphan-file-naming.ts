import crypto from 'node:crypto';

/**
 * 隔离文件（.orphan-delete-*）、保留文件（.orphan-keep-*）以及它们旁边的
 * 身份标记（*.verified）的命名与识别。
 *
 * 写入端和清扫端共用这一份，避免两边各自硬编码名字模板：改了一边、另一边
 * 静默漏清。
 */
export const ORPHAN_DELETE_PREFIX = '.orphan-delete-';
export const ORPHAN_KEEP_PREFIX = '.orphan-keep-';
export const ORPHAN_MARKER_SUFFIX = '.verified';
export const ORPHAN_MARKER_TMP_MARK = '.verified.tmp-';

/** 改名时间戳以毫秒存在名字里：清扫按它算宽限期，不看文件 mtime。 */
export function createOrphanDeleteName(now: number = Date.now()): string {
    return `${ORPHAN_DELETE_PREFIX}${now}-${crypto.randomBytes(8).toString('hex')}`;
}

export function createOrphanKeepName(now: number = Date.now()): string {
    return `${ORPHAN_KEEP_PREFIX}${now}-${crypto.randomBytes(8).toString('hex')}`;
}

const DELETE_STEM = String.raw`\.orphan-delete-(\d{13,})-[0-9a-f]+`;
const KEEP_STEM = String.raw`\.orphan-keep-(\d{13,})-[0-9a-f]+`;
// 更早的版本用过不带时间戳的 .orphan-delete-<16hex>：升级后仍可能有残留。
const LEGACY_DELETE_STEM = String.raw`\.orphan-delete-[0-9a-f]{16}`;

/** 只匹配隔离名本身（不含 .verified 标记）；时间戳是 24 小时宽限期的依据。 */
export const ORPHAN_DELETE_NAME_PATTERN = new RegExp(`^${DELETE_STEM}$`);
const LEGACY_ORPHAN_DELETE_NAME_PATTERN = new RegExp(`^${LEGACY_DELETE_STEM}$`);
export const ORPHAN_KEEP_NAME_PATTERN = new RegExp(`^${KEEP_STEM}$`);
/** 标记：隔离名或保留名 + .verified。 */
export const ORPHAN_MARKER_NAME_PATTERN = new RegExp(`^(?:${DELETE_STEM}|${KEEP_STEM})\\.verified$`);
const LEGACY_ORPHAN_MARKER_NAME_PATTERN = new RegExp(`^${LEGACY_DELETE_STEM}\\.verified$`);
/** 标记的临时文件：<标记名>.verified.tmp-<pid>-<hex>。 */
export const ORPHAN_MARKER_TMP_NAME_PATTERN = new RegExp(
    `^(?:${DELETE_STEM}|${KEEP_STEM})\\.verified\\.tmp-\\d+-[0-9a-f]+$`
);
const LEGACY_ORPHAN_MARKER_TMP_NAME_PATTERN = new RegExp(`^${LEGACY_DELETE_STEM}\\.verified\\.tmp-\\d+-[0-9a-f]+$`);

export function isOrphanDeleteName(entry: string): boolean {
    return ORPHAN_DELETE_NAME_PATTERN.test(entry);
}

export function isOrphanMarkerName(entry: string): boolean {
    return ORPHAN_MARKER_NAME_PATTERN.test(entry) || LEGACY_ORPHAN_MARKER_NAME_PATTERN.test(entry);
}

export function isOrphanMarkerTmpName(entry: string): boolean {
    return ORPHAN_MARKER_TMP_NAME_PATTERN.test(entry) || LEGACY_ORPHAN_MARKER_TMP_NAME_PATTERN.test(entry);
}

/** 保留残留（身份不匹配、明确不删）：清扫不碰，也不该告警。 */
export function isOrphanKeepName(entry: string): boolean {
    return ORPHAN_KEEP_NAME_PATTERN.test(entry);
}

/** 旧版本遗留的无时间戳隔离名：不自动删，但需要人工确认。 */
export function isLegacyOrphanDeleteName(entry: string): boolean {
    return LEGACY_ORPHAN_DELETE_NAME_PATTERN.test(entry);
}

/** 从隔离名里取出改名时间（毫秒）；不是隔离名返回 undefined。 */
export function parseOrphanDeleteRenamedAt(entry: string): number | undefined {
    const match = ORPHAN_DELETE_NAME_PATTERN.exec(entry);
    if (!match) return undefined;
    const renamedAt = Number(match[1]);
    return Number.isFinite(renamedAt) ? renamedAt : undefined;
}
