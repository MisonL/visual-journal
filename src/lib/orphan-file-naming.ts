import crypto from 'node:crypto';

/**
 * 隔离文件（.orphan-delete-*）与保留文件（.orphan-keep-*）的命名与识别。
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

/** 只匹配隔离名本身（不含 .verified 标记）。 */
export const ORPHAN_DELETE_NAME_PATTERN = /^\.orphan-delete-(\d{13,})-[0-9a-f]+$/;
export const ORPHAN_MARKER_NAME_PATTERN = /^\.orphan-delete-(\d{13,})-[0-9a-f]+\.verified$/;
export const ORPHAN_MARKER_TMP_NAME_PATTERN = /^\.orphan-delete-(\d{13,})-[0-9a-f]+\.verified\.tmp-\d+-[0-9a-f]+$/;

export function isOrphanDeleteName(entry: string): boolean {
    return ORPHAN_DELETE_NAME_PATTERN.test(entry);
}

export function isOrphanMarkerName(entry: string): boolean {
    return ORPHAN_MARKER_NAME_PATTERN.test(entry);
}

export function isOrphanMarkerTmpName(entry: string): boolean {
    return ORPHAN_MARKER_TMP_NAME_PATTERN.test(entry);
}

/** 从隔离名里取出改名时间（毫秒）；不是隔离名返回 undefined。 */
export function parseOrphanDeleteRenamedAt(entry: string): number | undefined {
    const match = ORPHAN_DELETE_NAME_PATTERN.exec(entry);
    if (!match) return undefined;
    const renamedAt = Number(match[1]);
    return Number.isFinite(renamedAt) ? renamedAt : undefined;
}
