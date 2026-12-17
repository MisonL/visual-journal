/**
 * Dexie 只在浏览器里真正读写 IndexedDB 时才需要。首屏并不碰本地库，
 * 所以把 `dexie` 拆成按需 chunk：调用方在需要读写时 await 本模块的加载函数，
 * 首屏 JS 里就不会带上 Dexie（约 30KB gzip）。
 */
import type { ImageDB } from './db';

let dbPromise: Promise<ImageDB> | null = null;

/** 加载（并在后续复用）IndexedDB 实例。 */
export async function loadImageDb(): Promise<ImageDB> {
    if (!dbPromise) {
        dbPromise = import('./db').then((module) => module.db);
    }
    return dbPromise;
}
