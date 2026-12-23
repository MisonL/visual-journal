import { resetAgentStateStoreForTests } from './agent-state-runtime';
import { clearAppLogEntriesForTest, readAppLogEntries } from './app-logger';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

let originalCwd = '';
let tempDir = '';

beforeEach(async () => {
    originalCwd = process.cwd();
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'image-share-'));
    process.chdir(tempDir);
});

afterEach(async () => {
    await resetAgentStateStoreForTests();
    process.chdir(originalCwd);
    await rm(tempDir, { recursive: true, force: true });
});

describe('image share store', { concurrency: false }, () => {
    it('stores a copied image share with hashed access code and expiry', async () => {
        const { createImageShare, isImageShareExpired, readImageShare, readImageShareContent, verifyImageShareAccess } =
            await import('./share-store');
        const now = new Date('2026-05-14T08:00:00.000Z');

        const created = await createImageShare({
            imageBuffer: Buffer.from('image-bytes'),
            sourceFilename: 'source.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: 60,
            now
        });

        assert.match(created.token, /^[a-f0-9]{24}$/);
        assert.equal(created.accessCodeRequired, true);
        assert.equal(created.expiresAt, '2026-05-14T09:00:00.000Z');

        const record = await readImageShare(created.token);
        assert.ok(record);
        assert.equal(record.sourceFilename, 'source.png');
        assert.equal(record.mimeType, 'image/png');
        assert.notEqual(record.accessCodeHash, '123456');
        assert.equal(await verifyImageShareAccess(record, '123456'), true);
        assert.equal(await verifyImageShareAccess(record, 'bad-code'), false);
        assert.equal(isImageShareExpired(record, new Date('2026-05-14T08:59:59.000Z')), false);
        assert.equal(isImageShareExpired(record, new Date('2026-05-14T09:00:01.000Z')), true);

        const content = await readImageShareContent(record);
        assert.equal(content.mimeType, 'image/png');
        assert.equal(content.buffer.toString(), 'image-bytes');
    });

    it('creates public shares without access code or expiry', async () => {
        const { createImageShare, isImageShareExpired, readImageShare, readImageShareContent, verifyImageShareAccess } =
            await import('./share-store');

        const created = await createImageShare({
            imageBuffer: Buffer.from('public-image'),
            sourceFilename: 'public',
            mimeType: 'image/webp',
            expiresInMinutes: null,
            now: new Date('2026-05-14T08:00:00.000Z')
        });

        const record = await readImageShare(created.token);
        assert.ok(record);
        assert.equal(record.accessCodeRequired, false);
        assert.equal(record.expiresAt, undefined);
        assert.equal(await verifyImageShareAccess(record, ''), true);
        assert.equal(isImageShareExpired(record, new Date('2027-05-14T08:00:00.000Z')), false);
        assert.equal(record.contentFilename.endsWith('.webp'), true);
        assert.equal((await readImageShareContent(record)).buffer.toString(), 'public-image');
    });

    it('treats malformed expiry timestamps as expired', async () => {
        const { isImageShareExpired } = await import('./share-store');

        assert.equal(
            isImageShareExpired({
                token: 'a'.repeat(24),
                sourceFilename: 'source.png',
                contentFilename: 'source.png',
                mimeType: 'image/png',
                sizeBytes: 1,
                createdAt: '2026-05-14T08:00:00.000Z',
                accessCodeRequired: false,
                expiresAt: 'not-a-date'
            }),
            true
        );
    });

    it('rejects unsafe share tokens', async () => {
        const { readImageShare } = await import('./share-store');

        assert.equal(await readImageShare('../escape'), undefined);
    });

    it('keeps share content inside WORKBENCH_ROOT so a rebuild cannot delete it', async () => {
        // standalone 的 cwd 是会被重建删掉的 .next/standalone，
        // 分享内容必须跟着 WORKBENCH_ROOT 走。
        const previousRoot = process.env.WORKBENCH_ROOT;
        const root = await mkdtemp(path.join(os.tmpdir(), 'image-share-root-'));
        process.env.WORKBENCH_ROOT = root;
        try {
            const { createImageShare, readImageShareContent } = await import('./share-store');
            const share = await createImageShare({
                imageBuffer: Buffer.from('rooted-image'),
                sourceFilename: 'rooted.png',
                mimeType: 'image/png',
                expiresInMinutes: null
            });
            const contentPath = path.join(root, 'generated-images', '.shares', share.contentFilename);
            const content = await readImageShareContent(share);
            assert.equal(content.buffer.toString(), 'rooted-image');
            assert.equal(
                await access(contentPath).then(
                    () => true,
                    () => false
                ),
                true
            );
            assert.equal(contentPath.startsWith(root), true);
        } finally {
            if (previousRoot === undefined) delete process.env.WORKBENCH_ROOT;
            else process.env.WORKBENCH_ROOT = previousRoot;
            await rm(root, { recursive: true, force: true });
        }
    });

    it('resolves the share directory from the active working directory', async () => {
        const { createImageShare, readImageShare, readImageShareContent } = await import('./share-store');

        const first = await createImageShare({
            imageBuffer: Buffer.from('first-image'),
            sourceFilename: 'first.png',
            mimeType: 'image/png',
            expiresInMinutes: null
        });
        const secondDir = await mkdtemp(path.join(os.tmpdir(), 'image-share-second-'));

        try {
            await resetAgentStateStoreForTests();
            process.chdir(secondDir);
            assert.equal(await readImageShare(first.token), undefined);
            const second = await createImageShare({
                imageBuffer: Buffer.from('second-image'),
                sourceFilename: 'second.png',
                mimeType: 'image/png',
                expiresInMinutes: null
            });
            const secondRecord = await readImageShare(second.token);
            assert.ok(secondRecord);
            const secondContent = await readImageShareContent(secondRecord);

            assert.equal(secondContent.buffer.toString(), 'second-image');
            await resetAgentStateStoreForTests();
            process.chdir(tempDir);
            assert.equal(await readImageShare(second.token), undefined);
            assert.ok(await readImageShare(first.token));
        } finally {
            await resetAgentStateStoreForTests();
            process.chdir(tempDir);
            await rm(secondDir, { recursive: true, force: true });
        }
    });

    it('rejects share content paths outside the share directory', async () => {
        const { createImageShare, readImageShareContent } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('image-bytes'),
            sourceFilename: 'source.png',
            mimeType: 'image/png',
            expiresInMinutes: null
        });

        await assert.rejects(
            () => readImageShareContent({ ...created, contentFilename: '../outside.png' }),
            /分享目录之外/
        );
    });

    it('purges expired share metadata and share files', async () => {
        const { createImageShare, purgeExpiredImageShares, readImageShare } = await import('./share-store');
        const expired = await createImageShare({
            imageBuffer: Buffer.from('expired-image'),
            sourceFilename: 'expired.png',
            mimeType: 'image/png',
            expiresInMinutes: 1,
            now: new Date('2026-05-14T08:00:00.000Z')
        });
        const active = await createImageShare({
            imageBuffer: Buffer.from('active-image'),
            sourceFilename: 'active.png',
            mimeType: 'image/png',
            expiresInMinutes: 60,
            now: new Date('2026-05-14T08:00:00.000Z')
        });
        const expiredPath = path.join(tempDir, 'generated-images', '.shares', expired.contentFilename);
        const activePath = path.join(tempDir, 'generated-images', '.shares', active.contentFilename);

        const purged = await purgeExpiredImageShares(new Date('2026-05-14T08:02:00.000Z'));

        assert.equal(purged, 1);
        assert.equal(await readImageShare(expired.token), undefined);
        assert.ok(await readImageShare(active.token));
        await assert.rejects(() => access(expiredPath));
        await assert.doesNotReject(() => access(activePath));
    });

    it('purges orphaned share files without deleting active files', async () => {
        const { createImageShare, purgeExpiredImageShares } = await import('./share-store');
        const active = await createImageShare({
            imageBuffer: Buffer.from('active-image'),
            sourceFilename: 'active.png',
            mimeType: 'image/png',
            expiresInMinutes: null
        });
        const shareDir = path.join(tempDir, 'generated-images', '.shares');
        const orphanPath = path.join(shareDir, `${'a'.repeat(24)}.png`);
        const activePath = path.join(shareDir, active.contentFilename);
        await writeFile(orphanPath, 'orphan-image');
        // 孤儿扫描默认有 10 分钟宽限期，测试里把文件时间推到窗口之外
        // （相对于用例传入的 now，而不是真实时间）。
        const past = new Date('2026-05-14T06:00:00.000Z');
        await utimes(orphanPath, past, past);

        const purged = await purgeExpiredImageShares(new Date('2026-05-14T08:02:00.000Z'));

        assert.equal(purged, 0);
        await assert.rejects(() => access(orphanPath));
        await assert.doesNotReject(() => access(activePath));
    });
    it('hashes new access codes with scrypt and still accepts legacy sha256 records', async () => {
        const crypto = await import('node:crypto');
        const { createImageShare, verifyImageShareAccess } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('scrypt-image'),
            sourceFilename: 'scrypt.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });

        assert.ok(created.accessCodeHash?.startsWith('scrypt:'), '新分享必须用慢哈希');
        // 慢哈希必须走异步派生：同步版会把整个事件循环卡住几十毫秒。
        const pending = verifyImageShareAccess(created, '123456');
        assert.equal(typeof pending.then, 'function', '校验不能是同步派生');
        assert.equal(await pending, true);
        assert.equal(await verifyImageShareAccess(created, '123456'), true);
        assert.equal(await verifyImageShareAccess(created, '123457'), false);

        const salt = crypto.randomBytes(16).toString('hex');
        const legacy = {
            token: 'c'.repeat(24),
            sourceFilename: 'legacy.png',
            contentFilename: 'legacy.png',
            mimeType: 'image/png',
            sizeBytes: 1,
            createdAt: '2026-05-14T08:00:00.000Z',
            accessCodeRequired: true,
            accessCodeSalt: salt,
            accessCodeHash: crypto.createHash('sha256').update(`${salt}:654321`).digest('hex')
        };
        assert.equal(await verifyImageShareAccess(legacy, '654321'), true, '旧记录不能因为升级而失效');
        assert.equal(await verifyImageShareAccess(legacy, '000000'), false);
    });

    it('keeps the file when the pre-delete recheck cannot read the record', async () => {
        const { createImageShare, purgeExpiredImageSharesForStore } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('flaky-store-share'),
            sourceFilename: 'flaky.png',
            mimeType: 'image/png',
            expiresInMinutes: null
        });
        const shareDir = path.join(tempDir, 'generated-images', '.shares');
        const contentPath = path.join(shareDir, created.contentFilename);
        const old = new Date(Date.now() - 60 * 60_000);
        await utimes(contentPath, old, old);
        const store = {
            deleteExpiredImageShareRecords: async () => [],
            listImageShareRecords: async () => [],
            // 复查时库读不到：必须当成记录还在，不能删。
            readImageShareRecord: async () => {
                throw new Error('database busy');
            }
        };

        await purgeExpiredImageSharesForStore(store, new Date(), { orphanGraceMs: 0 });

        await assert.doesNotReject(() => access(contentPath), '复查失败时必须跳过删除');
    });

    it('deletes aged files that cannot map back to a share token', async () => {
        const { purgeExpiredImageSharesForStore } = await import('./share-store');
        const shareDir = path.join(tempDir, 'generated-images', '.shares');
        await mkdir(shareDir, { recursive: true });
        const strayPath = path.join(shareDir, 'manual-upload.png');
        await writeFile(strayPath, 'stray');
        const old = new Date(Date.now() - 60 * 60_000);
        await utimes(strayPath, old, old);
        let reads = 0;
        const store = {
            deleteExpiredImageShareRecords: async () => [],
            listImageShareRecords: async () => [],
            readImageShareRecord: async () => {
                reads += 1;
                return undefined;
            }
        };

        await purgeExpiredImageSharesForStore(store, new Date(), { orphanGraceMs: 0 });

        await assert.rejects(() => access(strayPath));
        assert.equal(reads, 0, '不像分享内容名的条目不该发无谓查询');
    });

    it('caps concurrent access-code derivations', async () => {
        const {
            createImageShare,
            verifyImageShareAccess,
            scryptConcurrencyStatsForTests,
            resetScryptConcurrencyStatsForTests,
            resetAccessCodeDerivationLimitsForTests,
            setAccessCodeDerivationLimitsForTests
        } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('throttle-image'),
            sourceFilename: 'throttle.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        resetScryptConcurrencyStatsForTests();
        try {
            // 排队预算给足：这条只验证并发上限，不能因为机器慢、单次派生耗时就变成「忙」。
            setAccessCodeDerivationLimitsForTests({ concurrency: 2, queue: 32, waitMs: 30_000 });
            await Promise.all(
                Array.from({ length: 6 }, async () =>
                    verifyImageShareAccess({ ...created, accessCodeHash: 'scrypt:' + '0'.repeat(64) }, 'wrong-code')
                )
            );
        } finally {
            resetAccessCodeDerivationLimitsForTests();
        }

        assert.equal(scryptConcurrencyStatsForTests().peak <= 2, true, '并发派生必须有上限');
        assert.equal(scryptConcurrencyStatsForTests().active, 0, '派生完成后槽位要还回去');
    });

    it('rechecks the record before deleting an aged orphan', async () => {
        const { createImageShare, purgeExpiredImageSharesForStore } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('slow-commit-share'),
            sourceFilename: 'slow.png',
            mimeType: 'image/png',
            expiresInMinutes: null
        });
        const shareDir = path.join(tempDir, 'generated-images', '.shares');
        const contentPath = path.join(shareDir, created.contentFilename);
        // 文件已经「老过宽限期」，模拟创建时记录写入被拖了很久。
        const old = new Date(Date.now() - 60 * 60_000);
        await utimes(contentPath, old, old);
        const store = {
            deleteExpiredImageShareRecords: async () => [],
            // 快照里没有这条记录，但删除前的单条复查能读到它。
            listImageShareRecords: async () => [],
            readImageShareRecord: async (token: string) => (token === created.token ? created : undefined)
        };

        await purgeExpiredImageSharesForStore(store, new Date(), { orphanGraceMs: 0 });

        await assert.doesNotReject(() => access(contentPath), '删除前必须复查记录');
    });

    it('never disables the orphan grace window', async () => {
        const { createImageShare, purgeExpiredImageSharesForStore } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('fresh-share'),
            sourceFilename: 'fresh.png',
            mimeType: 'image/png',
            expiresInMinutes: null
        });
        const shareDir = path.join(tempDir, 'generated-images', '.shares');
        const freshPath = path.join(shareDir, created.contentFilename);
        // 记录「还没写进去」：模拟创建与扫描重叠，文件刚落地。
        const emptyStore = {
            deleteExpiredImageShareRecords: async () => [],
            listImageShareRecords: async () => []
        };

        await purgeExpiredImageSharesForStore(emptyStore, new Date(), { orphanGraceMs: 0 });

        await assert.doesNotReject(() => access(freshPath), '刚写好的分享文件不能被孤儿扫描删掉');
    });

    it('fails closed when a record requires an access code it cannot verify', async () => {
        const { verifyImageShareAccess } = await import('./share-store');
        const record = {
            token: 'b'.repeat(24),
            sourceFilename: 'locked.png',
            contentFilename: 'locked.png',
            mimeType: 'image/png',
            sizeBytes: 1,
            createdAt: '2026-05-14T08:00:00.000Z',
            accessCodeRequired: true
        };

        assert.equal(await verifyImageShareAccess(record, '123456'), false);
        assert.equal(await verifyImageShareAccess(record, undefined), false);
        assert.equal(
            await verifyImageShareAccess({ ...record, accessCodeRequired: false }, undefined),
            true,
            '公开分享不需要访问码'
        );
    });

    it('warns once per store when the pre-delete recheck is unavailable', async () => {
        const { purgeExpiredImageSharesForStore } = await import('./share-store');
        clearAppLogEntriesForTest();
        const makeStore = () => ({
            deleteExpiredImageShareRecords: async () => [],
            listImageShareRecords: async () => []
        });
        const first = makeStore();
        const second = makeStore();

        await purgeExpiredImageSharesForStore(first, new Date());
        await purgeExpiredImageSharesForStore(first, new Date());
        await purgeExpiredImageSharesForStore(second, new Date());

        const warnings = readAppLogEntries().filter((entry) => String(entry.message).includes('不支持按记录复查'));
        assert.equal(warnings.length, 2, '同一个 store 只报一次，换 store 要能再报');
    });

    it('rejects instead of queueing forever when access-code derivations are backed up', async () => {
        const {
            createImageShare,
            isAccessCodeDerivationBusy,
            resetAccessCodeDerivationLimitsForTests,
            setAccessCodeDerivationLimitsForTests,
            verifyImageShareAccess
        } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('busy-share'),
            sourceFilename: 'busy.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        let holderSettled = false;
        try {
            // 一个槽、零排队：槽是被同步占住的，所以第二个请求当场就该拿到「忙」，
            // 不依赖任何真实等待。
            setAccessCodeDerivationLimitsForTests({ concurrency: 1, queue: 0 });
            const holder = verifyImageShareAccess(created, '123456').finally(() => {
                holderSettled = true;
            });
            await assert.rejects(
                () => verifyImageShareAccess(created, '123456'),
                (error) => isAccessCodeDerivationBusy(error),
                '队满必须按忙拒绝，不能无声等待'
            );
            assert.equal(holderSettled, false, '拒绝要立刻发生，不是等前一个做完');
            await holder;
        } finally {
            resetAccessCodeDerivationLimitsForTests();
        }
        assert.equal(await verifyImageShareAccess(created, '123456'), true);
    });

    it('gives up queued derivations once the wait deadline passes', async () => {
        const {
            createImageShare,
            isAccessCodeDerivationBusy,
            resetAccessCodeDerivationLimitsForTests,
            setAccessCodeDerivationLimitsForTests,
            verifyImageShareAccess
        } = await import('./share-store');
        const created = await createImageShare({
            imageBuffer: Buffer.from('deadline-share'),
            sourceFilename: 'deadline.png',
            mimeType: 'image/png',
            accessCode: '123456',
            expiresInMinutes: null
        });
        // 等待者的计时器是 unref 的（不拖住服务进程退出）：测试里得自己保活，
        // 否则 event loop 先空掉，node:test 会报 pending promise 而不是断言失败。
        const keepAlive = setInterval(() => {}, 1000);
        try {
            // 零槽位：没有任何派生会完成、也没有人会 release，请求只能从队列里
            // 靠自己的等待上限退出。这样断言不依赖单次 scrypt 到底跑多快。
            setAccessCodeDerivationLimitsForTests({ concurrency: 0, queue: 10, waitMs: 5 });
            const queued = [1, 2, 3, 4, 5].map(() =>
                verifyImageShareAccess(created, '123456').then(
                    () => 'resolved',
                    (error) => (isAccessCodeDerivationBusy(error) ? 'busy' : 'other')
                )
            );

            assert.deepEqual(await Promise.all(queued), ['busy', 'busy', 'busy', 'busy', 'busy']);
        } finally {
            clearInterval(keepAlive);
            resetAccessCodeDerivationLimitsForTests();
        }
    });
});
