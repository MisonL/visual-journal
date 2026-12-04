import type { HistoryMetadata } from './history-metadata';
import Dexie, { type EntityTable } from 'dexie';

export interface ImageRecord {
    filename: string;
    blob: Blob;
}

export interface ThumbnailRecord {
    filename: string;
    blob: Blob;
    updatedAt: number;
    width: number;
    height: number;
}

export class ImageDB extends Dexie {
    images!: EntityTable<ImageRecord, 'filename'>;
    thumbnails!: EntityTable<ThumbnailRecord, 'filename'>;
    history!: EntityTable<HistoryMetadata, 'id'>;

    constructor() {
        super('ImageDB');

        this.version(1).stores({
            images: '&filename'
        });
        this.version(2).stores({
            images: '&filename',
            thumbnails: '&filename, updatedAt'
        });
        // 历史记录原来放在 localStorage，2MB 就把旧记录裁掉，连带把图片当孤儿删了。
        // 挪到 IndexedDB 之后配额大得多，按条数/字节设的预算只作兜底。
        this.version(3).stores({
            images: '&filename',
            thumbnails: '&filename, updatedAt',
            history: '&id, timestamp'
        });

        this.images = this.table('images');
        this.thumbnails = this.table('thumbnails');
        this.history = this.table('history');
    }
}

export const db = new ImageDB();
