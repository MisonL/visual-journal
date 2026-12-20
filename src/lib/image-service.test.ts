import { readImageDimensions } from './agent-file-utils';
import {
    AcceptedImageTaskResponseError,
    assertOpenAiImagesResponse,
    InvalidOpenAiImagesResponseError,
    MissingOpenAiImageDataError,
    cleanupFailedBatchFiles,
    clearPendingOrphanFileCleanupTimerForTests,
    deleteFileIfIdentityMatches,
    isSameFileIdentity,
    readFileIdentity,
    orphanFileDigestComputationCountForTests,
    pendingOrphanFileCleanupCount,
    pendingOrphanFileCleanupEntriesForTests,
    resetOrphanFileDigestComputationCountForTests,
    resetPendingOrphanFileCleanupForTests,
    setOrphanFileKeepRenameFailureHookForTests,
    setOrphanFileMarkerWriteFailureHookForTests,
    setOrphanFileQuarantineUnlinkFailureHookForTests,
    runPendingOrphanFileCleanupOnce,
    setOrphanFileDeleteFailureHookForTests,
    setOrphanFileIdentityReadFailureHookForTests,
    type FileIdentity,
    persistOpenAiImages,
    ImageDimensionMismatchError,
    normalizeImageBuffer,
    readRequestedImageDimensions,
    readAcceptedImageTaskDetails,
    readRetryAfterSecondsHeader,
    resolveAcceptedImageTaskResponse
} from './image-service';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type OpenAI from 'openai';

const PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

// 100x80（5:4），用于验证"上游尺寸与请求尺寸宽高比不一致"的场景。
const WIDE_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAGQAAABQCAIAAABga0e4AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAA5UlEQVR4nO3W0QnEQBDD0NT0+i9gy7oW8nN4A4KpQMgeP4fuvIPwROq81iVYguUfickswZJZtu+oGAqWzFIMfWUY11mCJbMUQ/MyqrMES2aZR6zpIFgyy/3XghcsmaUYmpdRnSVYMss8Yk0HwZJZ7r8WvGDJLMXQvIzqLMGSWeYRazoIlsxy/7XgBUtmKYbmZVRnCZbMMo9Y00GwZJb7rwUvWDJLMTQvozpLsGSWecSaDoIls9x/LXjBklmKoXkZ1VmCJbPMI9Z0ECyZ5f5rwQuWzFIMzcuozhIsmWUesaaDYFmZ9QOXk6EdH6BfcgAAAABJRU5ErkJggg==';

describe('readAcceptedImageTaskDetails', () => {
    it('extracts task metadata from async upstream image payloads', () => {
        assert.deepEqual(
            readAcceptedImageTaskDetails({
                object: 'image.task',
                status: 'pending',
                task_id: '  sync-gen-task  ',
                poll_url: '  /api/image-tasks?ids=sync-gen-task  '
            }),
            {
                taskId: 'sync-gen-task',
                pollUrl: '/api/image-tasks?ids=sync-gen-task'
            }
        );
    });

    it('ignores regular image responses', () => {
        assert.equal(readAcceptedImageTaskDetails({ data: [{ b64_json: 'abc' }] }), undefined);
    });

    it('requires accepted task object and pending status', () => {
        assert.equal(readAcceptedImageTaskDetails(null), undefined);
        assert.equal(readAcceptedImageTaskDetails([]), undefined);
        assert.equal(readAcceptedImageTaskDetails({ object: 'image.task', status: 'completed' }), undefined);
        assert.equal(readAcceptedImageTaskDetails({ object: 'image.job', status: 'pending' }), undefined);
        assert.deepEqual(readAcceptedImageTaskDetails({ object: 'image.task', status: 'pending' }), {});
        assert.deepEqual(readAcceptedImageTaskDetails({ object: ' image.task ', status: ' pending ' }), {});
    });
});

describe('assertOpenAiImagesResponse', () => {
    it('rejects async task payloads that are not final OpenAI Images results', () => {
        assert.throws(() =>
            assertOpenAiImagesResponse({
                object: 'image.task',
                status: 'pending',
                task_id: 'sync-gen-task'
            })
        );
    });
});

async function readImageServiceSource(): Promise<string> {
    return await readFile(new URL('./image-service.ts', import.meta.url), 'utf8');
}

async function readFileIdentityForTest(filepath: string): Promise<FileIdentity> {
    const identity = await readFileIdentity(filepath);
    assert.ok(identity, `读不到文件身份：${filepath}`);
    return identity;
}

async function fileExistsForTest(filepath: string): Promise<boolean> {
    try {
        await access(filepath);
        return true;
    } catch {
        return false;
    }
}

describe('persistOpenAiImages', () => {
    it('skips the base64 encoding when the caller does not inline image data', async () => {
        const [image] = await persistOpenAiImages({
            result: { data: [{ b64_json: PNG_BASE64 }] } as OpenAI.Images.ImagesResponse,
            outputFormat: 'png',
            storageMode: 'indexeddb',
            includeBase64: false
        });
        // path 模式只需要文件名/尺寸等元数据，base64 既不进响应也不该留在结果对象里。
        assert.equal(image.b64Json, '');
        assert.equal(image.responseJson, undefined);
        assert.ok(image.sizeBytes > 0);
    });

    it('normalizes upstream image bytes to the requested output format before returning base64', async () => {
        const [image] = await persistOpenAiImages({
            result: { data: [{ b64_json: PNG_BASE64 }] } as OpenAI.Images.ImagesResponse,
            outputFormat: 'webp',
            storageMode: 'indexeddb',
            includeBase64: true,
            normalizeOutputFormat: true
        });

        assert.equal(image.outputFormat, 'webp');
        assert.equal(image.mimeType, 'image/webp');
        assert.equal(image.filename.endsWith('.webp'), true);
        assert.equal(image.width, 1);
        assert.equal(image.height, 1);
        assert.equal(Buffer.from(image.b64Json, 'base64').toString('ascii', 8, 12), 'WEBP');
        assert.equal(Buffer.from(image.responseJson ?? '', 'base64').toString('ascii', 8, 12), 'WEBP');
    });

    it('rejects a base64 payload that decodes to no recognizable image', async () => {
        // base64 解码是宽松的：'!!!!' 解成空 buffer，以前会落一个 0 字节的「图片」并报成功。
        await assert.rejects(
            () =>
                persistOpenAiImages({
                    result: { data: [{ b64_json: '!!!!' }] } as OpenAI.Images.ImagesResponse,
                    outputFormat: 'png',
                    storageMode: 'indexeddb',
                    includeBase64: true
                }),
            (error) => error instanceof InvalidOpenAiImagesResponseError
        );
    });

    it('removes already written files when a later image in the batch fails', async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-partial-'));
        const originalCwd = process.cwd();
        const originalEnv = process.env.IMAGE_OUTPUT_DIR;
        try {
            process.chdir(directory);
            process.env.IMAGE_OUTPUT_DIR = 'generated-images';
            const outputDir = path.join(process.cwd(), 'generated-images');
            await assert.rejects(
                () =>
                    persistOpenAiImages({
                        result: {
                            data: [{ b64_json: PNG_BASE64 }, { b64_json: '!!!!' }]
                        } as OpenAI.Images.ImagesResponse,
                        outputFormat: 'png',
                        storageMode: 'fs',
                        includeBase64: false
                    }),
                (error) => error instanceof InvalidOpenAiImagesResponseError
            );
            // 第一张已经写盘，但整批失败、结果不会返回：不能留没有元数据引用的文件。
            const names = await readdir(outputDir).catch(() => []);
            assert.deepEqual(names, []);
        } finally {
            process.chdir(originalCwd);
            if (originalEnv === undefined) delete process.env.IMAGE_OUTPUT_DIR;
            else process.env.IMAGE_OUTPUT_DIR = originalEnv;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps one retry chain running at a time', async () => {
        // 这轮重试还在跑的时候又来一批失败：不能再起一条链，两条链会重复删
        // 同一个文件，也让每个文件实际被删的次数超过上限。
        const source = await readImageServiceSource();
        assert.match(source, /if \(orphanCleanupTimer !== null \|\| orphanCleanupRunning\) return;/);
        assert.match(source, /orphanCleanupRunning = true;/);
        assert.match(source, /orphanCleanupRunning = false;/);
    });

    it('calls beforeWrite before the file appears on disk', async () => {
        // 调用方要在文件出现之前登记路径：登记和写盘之间进程退出，恢复时
        // 才能按登记的路径找到这个还没有元数据引用的文件。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-before-write-'));
        const originalCwd = process.cwd();
        const originalEnv = process.env.IMAGE_OUTPUT_DIR;
        try {
            process.chdir(directory);
            process.env.IMAGE_OUTPUT_DIR = 'generated-images';
            const outputDir = path.join(process.cwd(), 'generated-images');
            const seen: { filepath: string; existed: boolean }[] = [];
            const persisted = await persistOpenAiImages({
                result: {
                    data: [{ b64_json: PNG_BASE64 }]
                } as OpenAI.Images.ImagesResponse,
                outputFormat: 'png',
                storageMode: 'fs',
                includeBase64: false,
                beforeWrite: async (filepath) => {
                    seen.push({ filepath, existed: await fileExistsForTest(filepath) });
                }
            });
            assert.equal(seen.length, 1);
            assert.equal(seen[0].existed, false);
            assert.equal((await readdir(outputDir)).length, 1);
            assert.equal(persisted.length, 1);
        } finally {
            process.chdir(originalCwd);
            if (originalEnv === undefined) delete process.env.IMAGE_OUTPUT_DIR;
            else process.env.IMAGE_OUTPUT_DIR = originalEnv;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('fails the batch instead of overwriting a file that already exists', async () => {
        // 文件名撞上已有文件时不能覆盖：那个文件可能正被历史条目引用，
        // 覆盖后用户看到的就不是当时那张图了。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-existing-'));
        const originalCwd = process.cwd();
        const originalEnv = process.env.IMAGE_OUTPUT_DIR;
        const originalNow = Date.now;
        try {
            process.chdir(directory);
            process.env.IMAGE_OUTPUT_DIR = 'generated-images';
            Date.now = () => 1_700_000_000_000;
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const existingPath = path.join(outputDir, '1700000000000-fixed-batch-0.png');
            const existingBytes = Buffer.from(WIDE_PNG_BASE64, 'base64');
            await writeFile(existingPath, existingBytes);
            await assert.rejects(() =>
                persistOpenAiImages({
                    result: {
                        data: [{ b64_json: PNG_BASE64 }]
                    } as OpenAI.Images.ImagesResponse,
                    outputFormat: 'png',
                    storageMode: 'fs',
                    includeBase64: false,
                    batchId: 'fixed-batch'
                })
            );
            // 已有文件的内容不能被这一批改掉。
            assert.deepEqual(await readFile(existingPath), existingBytes);
        } finally {
            Date.now = originalNow;
            process.chdir(originalCwd);
            if (originalEnv === undefined) delete process.env.IMAGE_OUTPUT_DIR;
            else process.env.IMAGE_OUTPUT_DIR = originalEnv;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('caps the number of files waiting for cleanup', async () => {
        // 每个文件都删不掉，全部进待清理集合。集合有上限，否则每批失败都会
        // 无限攒路径，重试一轮比一轮更重。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-cap-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const paths: string[] = [];
            for (let index = 0; index < 210; index += 1) {
                const filepath = path.join(outputDir, `stuck-${index}.png`);
                await writeFile(filepath, 'bytes');
                paths.push(filepath);
            }
            setOrphanFileDeleteFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles(paths);
            assert.ok(pendingOrphanFileCleanupCount() <= 200, `待清理集合超过上限：${pendingOrphanFileCleanupCount()}`);
        } finally {
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('deletes the file on retry once the deletion succeeds', async () => {
        // 文件没被换过（还是登记时那一个）：重试必须真的把它删掉，
        // 否则磁盘上留着没有元数据引用的付费图。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-retry-delete-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'orphan.png');
            await writeFile(filepath, 'original-bytes');
            let failNext = true;
            setOrphanFileDeleteFailureHookForTests(() => {
                if (!failNext) return;
                failNext = false;
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            assert.equal(pendingOrphanFileCleanupCount(), 1);
            assert.deepEqual(await readdir(outputDir), ['orphan.png']);
            // 重试这一轮：删除成功，文件消失，待清理集合也清空。
            clearPendingOrphanFileCleanupTimerForTests();
            await runPendingOrphanFileCleanupOnce();
            assert.equal(pendingOrphanFileCleanupCount(), 0);
            assert.deepEqual(await readdir(outputDir), []);
        } finally {
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps the quarantine path when the digest read fails', async () => {
        // 补算摘要失败也不能把临时路径丢给外层：外层会转去读原路径的身份
        // （原路径上可能是别的批次的新文件），登记进去就会误删它。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-digest-fail-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            let failNext = true;
            setOrphanFileDeleteFailureHookForTests(() => {
                if (!failNext) return;
                failNext = false;
                // 原路径被别的批次占了：放回原处会拿到 EEXIST。
                void writeFileSync(filepath, 'other-batch');
                throw new Error('EACCES');
            });
            let quarantineReads = 0;
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                // 第一次读临时名（看是不是原来那个文件）成功；补算摘要那
                // 一步（第二次读临时名）才失败。
                if (!path.basename(target).startsWith('.orphan-delete-')) return;
                quarantineReads += 1;
                if (quarantineReads < 2) return;
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            const entries = pendingOrphanFileCleanupEntriesForTests();
            assert.equal(entries.length, 1);
            assert.ok(path.basename(entries[0].filepath).startsWith('.orphan-delete-'));
            // 原路径上是别的批次的新文件：不能按原路径重试（会删错）。
            assert.equal(await readFile(filepath, 'utf8'), 'other-batch');
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps the quarantine path when the identity read fails after renaming', async () => {
        // 改名之后读身份失败、而原路径又被别的批次占用：这时不能去读原
        // 路径的身份（那是别人的新文件），只能继续盯着临时路径。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-quarantine-read-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                // 只在改完名之后（临时名）失败，并在原路径上放一个新文件。
                if (!path.basename(target).startsWith('.orphan-delete-')) return;
                void writeFileSync(filepath, 'other-batch');
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            const entries = pendingOrphanFileCleanupEntriesForTests();
            assert.equal(entries.length, 1);
            assert.ok(path.basename(entries[0].filepath).startsWith('.orphan-delete-'));
            // 原路径上是别的批次的新文件：不能按原路径重试（会删错）。
            assert.equal(await readFile(filepath, 'utf8'), 'other-batch');
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps the temporary link when it cannot be removed', async () => {
        // 硬链接建好了但临时名下的链接删不掉：两个名字指向同一个文件，
        // 只报成功的话临时名下的链接就没人管了。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-quarantine-unlink-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            let failNext = true;
            setOrphanFileDeleteFailureHookForTests(() => {
                if (!failNext) return;
                failNext = false;
                throw new Error('EACCES');
            });
            setOrphanFileQuarantineUnlinkFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            const entries = pendingOrphanFileCleanupEntriesForTests();
            // 两个名字指向同一个文件：原路径和临时名都得登记着，不能只留一个。
            assert.equal(entries.length, 2);
            const basenames = entries.map((entry) => path.basename(entry.filepath));
            assert.ok(basenames.includes('image.png'));
            assert.ok(basenames.some((name) => name.startsWith('.orphan-delete-')));
        } finally {
            setOrphanFileQuarantineUnlinkFailureHookForTests(undefined);
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('carries the attempt count when registering a quarantine alias', async () => {
        // 每次重试都新建一个硬链接名字：如果每次都从 1 重新计数，原来的
        // 名字重试用尽之后，新名字还能继续重试，永远停不下来。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-leftover-attempts-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            setOrphanFileDeleteFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            setOrphanFileQuarantineUnlinkFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            clearPendingOrphanFileCleanupTimerForTests();
            await runPendingOrphanFileCleanupOnce();
            const entries = pendingOrphanFileCleanupEntriesForTests();
            assert.equal(entries.length, 2);
            for (const entry of entries) {
                assert.equal(entry.attempts, 2, `重试次数应当接着往上加：${entry.filepath}`);
            }
        } finally {
            setOrphanFileQuarantineUnlinkFailureHookForTests(undefined);
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('still checks the inode when one side has no digest', async () => {
        // 摘要读失败时回退到只比大小和修改时间会放行同大小的替换文件；
        // 退一步至少拿 inode 当补充证据。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-ino-fallback-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const original = path.join(outputDir, 'original.png');
            const replacement = path.join(outputDir, 'replacement.png');
            await writeFile(original, 'original-bytes');
            await writeFile(replacement, 'replaced-bytes');
            // 整秒时间戳，两边修改时间严格相等，只有 inode 不同。
            await utimes(original, 1700000000, 1700000000);
            await utimes(replacement, 1700000000, 1700000000);
            const identity = await readFileIdentityForTest(original);
            // 两个文件同时存在，inode 不会撞（删掉再建时才可能被系统复用）。
            const replacementIdentity = await readFileIdentityForTest(replacement);
            assert.equal(replacementIdentity.mtimeMs, identity.mtimeMs);
            assert.equal(replacementIdentity.size, identity.size);
            assert.notEqual(replacementIdentity.ino, identity.ino);
            // 去掉摘要（模拟登记时摘要没算出来）后仍应认出不是同一个文件。
            const outcome = await deleteFileIfIdentityMatches(replacement, { ...identity, sha256: '' });
            assert.equal(outcome.kind, 'changed');
            assert.equal(await readFile(replacement, 'utf8'), 'replaced-bytes');
        } finally {
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('refuses to treat two files as the same when neither digest nor inode can be checked', async () => {
        // 既没有摘要也拿不到 inode：没有任何依据说这是同一个文件，不能删。
        const base = { size: 10, mtimeMs: 1700000000000, sha256: '' };
        assert.equal(isSameFileIdentity({ ...base, ino: 0 }, { ...base, ino: 0 }), false);
        assert.equal(isSameFileIdentity({ ...base, ino: 5 }, { ...base, ino: 5 }), true);
        assert.equal(isSameFileIdentity({ ...base, ino: 5 }, { ...base, ino: 6 }), false);
        assert.equal(isSameFileIdentity({ ...base, ino: 5, sha256: 'a' }, { ...base, ino: 6, sha256: 'a' }), true);
    });

    it('marks a verified quarantine name so crash cleanup may delete it', async () => {
        // 身份核对通过后要留下 .verified 标记：崩溃清扫只清理带标记的
        // 临时名，没核对过的临时名可能是别人的文件。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-verified-marker-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            setOrphanFileDeleteFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            // 放回原处时临时名也删不掉：临时名才会留在磁盘上被检查。
            setOrphanFileQuarantineUnlinkFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            const names = await readdir(outputDir);
            const quarantine = names.find((name) => name.startsWith('.orphan-delete-') && !name.endsWith('.verified'));
            assert.ok(quarantine, '应当留下临时名');
            assert.ok(names.includes(`${quarantine}.verified`), '应当留下身份核对标记');
        } finally {
            setOrphanFileQuarantineUnlinkFailureHookForTests(undefined);
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('writes the identity marker before renaming so a crash leaves a safe record', async () => {
        // 改名之后、读身份之前崩溃：标记已经在改名之前写好了，带着原文件
        // 的身份，清扫能核验后安全回收。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-marker-before-rename-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                if (!path.basename(target).startsWith('.orphan-delete-')) return;
                // 改名之后读身份失败，并且原路径被别的文件占住（恢复不了）。
                writeFileSync(filepath, 'squatter-bytes');
                throw new Error('EIO');
            });
            await cleanupFailedBatchFiles([filepath]);
            const names = await readdir(outputDir);
            const quarantine = names.find((name) => name.startsWith('.orphan-delete-') && !name.endsWith('.verified'));
            assert.ok(quarantine, '应当留下临时名');
            assert.equal(names.includes(`${quarantine}.verified`), true, '临时名旁边应当有身份标记');
            const marker = JSON.parse(await readFile(path.join(outputDir, `${quarantine}.verified`), 'utf8')) as {
                size: number;
                ino: number;
            };
            const quarantineStat = await stat(path.join(outputDir, quarantine));
            assert.equal(marker.size, quarantineStat.size);
            assert.equal(marker.ino, quarantineStat.ino);
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps the marker when the keep-rename fails so the file stays traceable', async () => {
        // 先改名、后清标记：改名失败时标记还在（内容和文件对不上，清扫
        // 不会删），不会留下无标记、永远没人认领的 .orphan-delete-*。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-keep-rename-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            const expected = await readFileIdentityForTest(filepath);
            let swapped = false;
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                if (swapped || !path.basename(target).startsWith('.orphan-delete-')) return;
                swapped = true;
                // 内容被换、原路径被占：restore 会 blocked。
                writeFileSync(target, 'swapped-bytes');
                writeFileSync(filepath, 'squatter-bytes');
            });
            setOrphanFileKeepRenameFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            const outcome = await deleteFileIfIdentityMatches(filepath, expected);
            assert.equal(outcome.kind, 'changed');
            const names = await readdir(outputDir);
            const quarantine = names.find((name) => name.startsWith('.orphan-delete-') && !name.endsWith('.verified'));
            assert.ok(quarantine, '改名失败时文件留在原临时名下');
            assert.equal(names.includes(`${quarantine}.verified`), true, '标记不能被提前清掉');
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            setOrphanFileKeepRenameFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('treats a vanished quarantine name as already restored', async () => {
        // 另一个清理者已经删掉临时名：没有东西要放回，也没有东西要登记。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-quarantine-gone-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'image-bytes');
            let vanished = false;
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                if (vanished || !path.basename(target).startsWith('.orphan-delete-')) return;
                vanished = true;
                unlinkSync(target);
                throw new Error('EIO');
            });
            await assert.rejects(() => deleteFileIfIdentityMatches(filepath));
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('still deletes when only the marker refresh fails after verification', async () => {
        // 核对通过后的标记更新只是锦上添花：写失败不能反过来中止删除，
        // 否则文件会留在临时名下（原路径已空）没人跟踪。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-marker-refresh-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'image-bytes');
            let calls = 0;
            setOrphanFileMarkerWriteFailureHookForTests(() => {
                calls += 1;
                if (calls >= 2) throw new Error('ENOSPC');
            });
            const outcome = await deleteFileIfIdentityMatches(filepath);
            assert.equal(outcome.kind, 'deleted');
            assert.deepEqual(await readdir(outputDir), []);
        } finally {
            setOrphanFileMarkerWriteFailureHookForTests(undefined);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps the file in place when the identity marker cannot be written', async () => {
        // 标记写不进去就不能改名：否则改名成功后崩溃会留下没人认领的
        // 临时名（永久残留）。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-marker-failure-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'image-bytes');
            setOrphanFileMarkerWriteFailureHookForTests(() => {
                throw new Error('ENOSPC');
            });
            await assert.rejects(() => deleteFileIfIdentityMatches(filepath));
            assert.deepEqual(await readdir(outputDir), ['image.png']);
            assert.equal(await readFile(filepath, 'utf8'), 'image-bytes');
        } finally {
            setOrphanFileMarkerWriteFailureHookForTests(undefined);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('marks an already-quarantined file when retrying its deletion', async () => {
        // 重试已是临时名的文件：身份核对通过后要补标记，进程再崩一次清扫
        // 才认得它。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-quarantine-remark-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const quarantinePath = path.join(outputDir, `.orphan-delete-${Date.now()}-0123456789abcdef`);
            await writeFile(quarantinePath, 'orphan-bytes');
            setOrphanFileDeleteFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await assert.rejects(() => deleteFileIfIdentityMatches(quarantinePath));
            assert.equal((await readdir(outputDir)).includes(`${path.basename(quarantinePath)}.verified`), true);
        } finally {
            setOrphanFileDeleteFailureHookForTests(undefined);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps the marker on a changed-file leftover name so cleanup can verify it', async () => {
        // 身份不匹配但原路径恢复成功、临时名删不掉：这个多出来的名字要
        // 被登记删除，标记必须更新成核对后的身份，不能提前清掉。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-changed-leftover-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            const expected = await readFileIdentityForTest(filepath);
            let swapped = false;
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                if (swapped || !path.basename(target).startsWith('.orphan-delete-')) return;
                swapped = true;
                writeFileSync(target, 'swapped-bytes');
            });
            setOrphanFileQuarantineUnlinkFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            const outcome = await deleteFileIfIdentityMatches(filepath, expected);
            assert.equal(outcome.kind, 'changed');
            const names = await readdir(outputDir);
            const quarantine = names.find((name) => name.startsWith('.orphan-delete-') && !name.endsWith('.verified'));
            assert.ok(quarantine, '应当留下临时名');
            assert.equal(names.includes(`${quarantine}.verified`), true, '临时名旁边应当保留身份标记');
            const marker = JSON.parse(await readFile(path.join(outputDir, `${quarantine}.verified`), 'utf8')) as {
                size: number;
            };
            const quarantineStat = await stat(path.join(outputDir, quarantine));
            assert.equal(marker.size, quarantineStat.size, '标记应当记录核对后的身份');
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            setOrphanFileQuarantineUnlinkFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('renames a blocked changed-file residue to .orphan-keep', async () => {
        // 改名后发现文件被换过、原路径又被别的文件占了：这不是我们的文件，
        // 不能留在 .orphan-delete-* 名下被崩溃清扫删掉。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-changed-blocked-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            const expected = await readFileIdentityForTest(filepath);
            let replaced = false;
            // 钩子是同步调用、不 await：这里必须用同步写，否则写入和读身份
            // 之间没有顺序保证。
            setOrphanFileIdentityReadFailureHookForTests((target) => {
                if (replaced) return;
                if (!path.basename(target).startsWith('.orphan-delete-')) return;
                replaced = true;
                // 改名之后、读身份之前：内容被换、原路径被另一个文件占住。
                writeFileSync(target, 'replaced-bytes');
                writeFileSync(filepath, 'squatter-bytes');
            });
            const outcome = await deleteFileIfIdentityMatches(filepath, expected);
            assert.equal(outcome.kind, 'changed');
            const names = (await readdir(outputDir)).sort();
            assert.equal(names.includes('image.png'), true);
            assert.equal(
                names.some((name) => name.startsWith('.orphan-delete-')),
                false
            );
            const keepName = names.find((name) => name.startsWith('.orphan-keep-') && !name.endsWith('.verified'));
            assert.ok(keepName, '应当留下保留名');
            assert.equal(
                names.some((name) => name.startsWith('.orphan-delete-')),
                false,
                '不应当留下 .orphan-delete-* 名字'
            );
            // keep 旁边要留下带原始路径的元数据标记，人工排查能查到来源。
            const keepMarkerRaw = await readFile(path.join(outputDir, `${keepName}.verified`), 'utf8');
            const keepMarker = JSON.parse(keepMarkerRaw) as { sourcePath?: string };
            assert.equal(keepMarker.sourcePath, filepath);
            assert.equal(await readFile(filepath, 'utf8'), 'squatter-bytes');
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('deletes a quarantine name in place instead of renaming it again', async () => {
        // 临时名已经是随机名了：重试时直接删它，不要再改成新的随机名，
        // 否则删不掉的文件每轮都会多留一个名字。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-quarantine-inplace-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const quarantinePath = path.join(outputDir, '.orphan-delete-0123456789abcdef');
            await writeFile(quarantinePath, 'orphan-bytes');
            setOrphanFileDeleteFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            // 连恢复时的临时链接删除也失败：改名路线会留下两个名字。
            setOrphanFileQuarantineUnlinkFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await assert.rejects(() => deleteFileIfIdentityMatches(quarantinePath));
            // 还是原来那个临时名（外加身份核对标记），没有多出新的随机名。
            assert.deepEqual((await readdir(outputDir)).sort(), [
                '.orphan-delete-0123456789abcdef',
                '.orphan-delete-0123456789abcdef.verified'
            ]);
        } finally {
            setOrphanFileQuarantineUnlinkFailureHookForTests(undefined);
            setOrphanFileDeleteFailureHookForTests(undefined);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('does not compute the content digest on the first attempt', async () => {
        // 首次尝试没有可比对的身份：读一遍几 MB 的图算摘要是白花的 IO。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-digest-cost-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            resetOrphanFileDigestComputationCountForTests();
            await deleteFileIfIdentityMatches(filepath);
            assert.equal(orphanFileDigestComputationCountForTests(), 0);
        } finally {
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps a replacement file with the same size and mtime', async () => {
        // 同大小、同修改时间（时间戳精度有限）的替换文件：光比大小和时间
        // 看不出来，得靠 inode。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-identity-same-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            const identity = await readFileIdentityForTest(filepath);
            await rm(filepath);
            await writeFile(filepath, 'replaced-bytes');
            // 用秒数（带小数）设置时间，大小和修改时间都和原来一样。
            await utimes(filepath, identity.mtimeMs / 1000, identity.mtimeMs / 1000);
            const replacementIdentity = await readFileIdentityForTest(filepath);
            assert.equal(replacementIdentity.size, identity.size);
            // 修改时间只保证亚毫秒级一致：不同平台的时间戳精度不同，
            // 这里不拿它当区分依据，内容摘要才是。
            assert.ok(
                Math.abs(replacementIdentity.mtimeMs - identity.mtimeMs) < 1,
                `修改时间应当一致：${replacementIdentity.mtimeMs} vs ${identity.mtimeMs}`
            );
            assert.notEqual(replacementIdentity.sha256, identity.sha256);
            const outcome = await deleteFileIfIdentityMatches(filepath, identity);
            assert.equal(outcome.kind, 'changed');
            assert.equal(await readFile(filepath, 'utf8'), 'replaced-bytes');
        } finally {
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('registers the temporary path when the original path is taken', async () => {
        // 删除失败、原路径又已经被别的文件占了：文件留在临时名下，
        // 登记临时路径让后面的重试删它，而不是停在临时名下没人管。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-restore-taken-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            let failNext = true;
            setOrphanFileDeleteFailureHookForTests(() => {
                // 模拟另一个写入在原路径上放了新文件。
                void writeFileSync(filepath, 'other-batch');
                if (!failNext) return;
                failNext = false;
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            assert.equal(pendingOrphanFileCleanupCount(), 1);
            // 重试次数要接着往上加：重置成 0 的话调度器算出的延迟下标是
            // -1，整个待清理集合的重试就都停了。
            const entries = pendingOrphanFileCleanupEntriesForTests();
            assert.equal(entries[0].attempts, 1);
            assert.equal(await readFile(filepath, 'utf8'), 'other-batch');
            // 重试删掉临时名下的那个旧文件，原路径上的新文件不能动。
            clearPendingOrphanFileCleanupTimerForTests();
            await runPendingOrphanFileCleanupOnce();
            assert.equal(pendingOrphanFileCleanupCount(), 0);
            assert.equal(await readFile(filepath, 'utf8'), 'other-batch');
            assert.deepEqual(await readdir(outputDir), ['image.png']);
        } finally {
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('does not delete when the file identity could never be read', async () => {
        // 读身份一直失败（权限、IO 错误）：不知道路径上现在是谁的文件，
        // 重试也不能盲删——删掉的可能正是另一批已经交付的结果。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-no-identity-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            let failNext = true;
            setOrphanFileDeleteFailureHookForTests(() => {
                if (!failNext) return;
                failNext = false;
                throw new Error('EACCES');
            });
            setOrphanFileIdentityReadFailureHookForTests(() => {
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            assert.equal(pendingOrphanFileCleanupCount(), 1);
            // 换成别的文件；身份读取恢复正常也不能删（不知道是不是原来那个）。
            await rm(filepath);
            await writeFile(filepath, 'replacement-bytes');
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            clearPendingOrphanFileCleanupTimerForTests();
            await runPendingOrphanFileCleanupOnce();
            assert.equal(await readFile(filepath, 'utf8'), 'replacement-bytes');
            assert.equal(pendingOrphanFileCleanupCount(), 0);
        } finally {
            setOrphanFileIdentityReadFailureHookForTests(undefined);
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('does not treat a stat failure as a missing file', async () => {
        // 路径的父级不是目录（ENOTDIR）：读不到状态不等于文件没了，
        // 当成「没了」的话这个文件就再也不会被清理。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-stat-error-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const notADirectory = path.join(outputDir, 'plain-file');
            await writeFile(notADirectory, 'bytes');
            const filepath = path.join(notADirectory, 'child.png');
            await assert.rejects(() => deleteFileIfIdentityMatches(filepath));
            // 读不到状态不是「文件没了」：这次会抛错，不会当成已删除。
        } finally {
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps a file that was replaced after the identity was recorded', async () => {
        // 登记之后那个路径上的文件被换掉了（另一批写上去的）：删掉就毁了
        // 已经返回给用户的结果，所以只能放弃删除。
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-identity-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'image.png');
            await writeFile(filepath, 'original-bytes');
            const identity = await readFileIdentityForTest(filepath);
            // 换成一个新文件（大小和修改时间都变了）。
            await rm(filepath);
            const replacement = Buffer.from(PNG_BASE64, 'base64');
            await writeFile(filepath, replacement);
            const outcome = await deleteFileIfIdentityMatches(filepath, identity);
            assert.equal(outcome.kind, 'changed');
            // 换上去的文件还在。
            assert.deepEqual(await readFile(filepath), replacement);
        } finally {
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('retries the cleanup and keeps a file whose content changed meanwhile', async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-cleanup-retry-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'stuck.png');
            await writeFile(filepath, 'original-bytes');
            let failNext = true;
            setOrphanFileDeleteFailureHookForTests(() => {
                if (!failNext) return;
                failNext = false;
                throw new Error('EACCES');
            });
            await cleanupFailedBatchFiles([filepath]);
            assert.equal(pendingOrphanFileCleanupCount(), 1);
            // 那个路径上的文件换成了另一个（另一批写上去的）：不能删，
            // 删掉会毁掉已经返回给用户的结果。
            const replacement = Buffer.from(PNG_BASE64, 'base64');
            await rm(filepath);
            await writeFile(filepath, replacement);
            clearPendingOrphanFileCleanupTimerForTests();
            await runPendingOrphanFileCleanupOnce();
            assert.equal(pendingOrphanFileCleanupCount(), 0);
            assert.deepEqual(await readFile(filepath), replacement);
        } finally {
            setOrphanFileDeleteFailureHookForTests(undefined);
            resetPendingOrphanFileCleanupForTests();
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('preserves the upstream response on missing image data errors', async () => {
        const result = {
            data: [{ status: 'done' }]
        } as unknown as OpenAI.Images.ImagesResponse;

        await assert.rejects(
            () =>
                persistOpenAiImages({
                    result,
                    outputFormat: 'webp',
                    storageMode: 'indexeddb',
                    includeBase64: true
                }),
            (error) => {
                assert.ok(error instanceof MissingOpenAiImageDataError);
                assert.equal(error.index, 0);
                assert.equal(error.result, result);
                return true;
            }
        );
    });
});

describe('fixed image dimensions', () => {
    it('parses fixed WxH sizes and ignores auto or invalid values', () => {
        assert.deepEqual(readRequestedImageDimensions('1024x1536'), { width: 1024, height: 1536 });
        assert.equal(readRequestedImageDimensions('auto'), undefined);
        assert.equal(readRequestedImageDimensions('1024'), undefined);
        assert.equal(readRequestedImageDimensions(null), undefined);
        assert.throws(() => readRequestedImageDimensions('100000x100000'), /请求尺寸无效.*单边最大值/);
    });

    it('resizes a same-aspect image to the requested dimensions without changing its aspect ratio', async () => {
        const normalized = await normalizeImageBuffer(Buffer.from(PNG_BASE64, 'base64'), 'webp', {
            width: 2,
            height: 2
        });

        assert.deepEqual(readImageDimensions(normalized), { width: 2, height: 2 });
    });

    it('accepts small upstream rounding drift and pads without stretching', async () => {
        const { default: sharp } = await import('sharp');
        const source = await sharp({
            create: {
                width: 1027,
                height: 1531,
                channels: 4,
                background: { r: 255, g: 0, b: 0, alpha: 1 }
            }
        })
            .png()
            .toBuffer();

        const normalized = await normalizeImageBuffer(source, 'webp', {
            width: 1536,
            height: 2288
        });

        assert.deepEqual(readImageDimensions(normalized), { width: 1536, height: 2288 });
    });

    it('accepts a provider portrait preset rounded to 1024x1536 for the 1536x2288 contract', async () => {
        const { default: sharp } = await import('sharp');
        const source = await sharp({
            create: {
                width: 1024,
                height: 1536,
                channels: 4,
                background: { r: 255, g: 0, b: 0, alpha: 1 }
            }
        })
            .png()
            .toBuffer();

        const normalized = await normalizeImageBuffer(source, 'webp', {
            width: 1536,
            height: 2288
        });

        assert.deepEqual(readImageDimensions(normalized), { width: 1536, height: 2288 });
    });

    it('rejects a large portrait ratio drift beyond the one-percent guardrail', async () => {
        const { default: sharp } = await import('sharp');
        const source = await sharp({
            create: {
                width: 1024,
                height: 1500,
                channels: 4,
                background: { r: 255, g: 0, b: 0, alpha: 1 }
            }
        })
            .png()
            .toBuffer();

        await assert.rejects(
            () => normalizeImageBuffer(source, 'webp', { width: 1536, height: 2288 }),
            (error) => error instanceof ImageDimensionMismatchError
        );
    });

    it('rejects a returned image with a different aspect ratio instead of stretching it', async () => {
        await assert.rejects(
            () =>
                normalizeImageBuffer(Buffer.from(PNG_BASE64, 'base64'), 'webp', {
                    width: 2,
                    height: 1
                }),
            (error) => {
                assert.ok(error instanceof ImageDimensionMismatchError);
                assert.deepEqual(error.expected, { width: 2, height: 1 });
                assert.deepEqual(error.actual, { width: 1, height: 1 });
                return true;
            }
        );
    });

    it('rejects oversized normalization targets before invoking sharp', async () => {
        await assert.rejects(
            () =>
                normalizeImageBuffer(Buffer.from(PNG_BASE64, 'base64'), 'webp', {
                    width: 100000,
                    height: 100000
                }),
            /请求尺寸无效.*单边最大值/
        );
    });
});

describe('resolveAcceptedImageTaskResponse', () => {
    it('retries accepted task payloads until the final image result arrives', async () => {
        const calls: number[] = [];
        const sleeps: number[] = [];
        const result = await resolveAcceptedImageTaskResponse(
            async () => {
                calls.push(Date.now());
                if (calls.length === 1) {
                    return {
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'sync-gen-task',
                            poll_url: '/api/image-tasks?ids=sync-gen-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('', { headers: { 'retry-after': '1' } })
                    };
                }
                return {
                    data: {
                        data: [{ b64_json: 'final-base64' }],
                        created: 123
                    } as OpenAI.Images.ImagesResponse,
                    response: new Response('', { headers: { 'retry-after': '1' } })
                };
            },
            {
                sleep: async (ms) => {
                    sleeps.push(ms);
                }
            }
        );

        assert.equal(calls.length, 2);
        assert.deepEqual(sleeps, [1000]);
        assert.equal(result.data?.[0]?.b64_json, 'final-base64');
    });

    it('throws a structured error after exhausting accepted-task retries', async () => {
        await assert.rejects(
            () =>
                resolveAcceptedImageTaskResponse(
                    async () => ({
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'sync-gen-task',
                            poll_url: '/api/image-tasks?ids=sync-gen-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('', { headers: { 'retry-after': '1' } })
                    }),
                    { maxAttempts: 1 }
                ),
            (error) => {
                assert.ok(error instanceof AcceptedImageTaskResponseError);
                assert.equal(error.taskId, 'sync-gen-task');
                assert.equal(error.pollUrl, '/api/image-tasks?ids=sync-gen-task');
                assert.equal(error.retryAfterSeconds, 1);
                return true;
            }
        );
    });

    it('uses the default retry delay for fractional Retry-After values', async () => {
        const sleeps: number[] = [];
        const result = await resolveAcceptedImageTaskResponse(
            async () => {
                if (sleeps.length === 0) {
                    return {
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'fractional-retry-after-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('', { headers: { 'retry-after': '0.5' } })
                    };
                }
                return {
                    data: {
                        data: [{ b64_json: 'final-base64' }],
                        created: 123
                    } as OpenAI.Images.ImagesResponse,
                    response: new Response('')
                };
            },
            {
                retryDelayMs: 2500,
                sleep: async (ms) => {
                    sleeps.push(ms);
                }
            }
        );

        assert.deepEqual(sleeps, [2500]);
        assert.equal(result.data?.[0]?.b64_json, 'final-base64');
    });

    it('caps fallback retry delays for accepted task responses', async () => {
        const sleeps: number[] = [];
        const result = await resolveAcceptedImageTaskResponse(
            async () => {
                if (sleeps.length === 0) {
                    return {
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'large-fallback-delay-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('')
                    };
                }
                return {
                    data: {
                        data: [{ b64_json: 'final-base64' }],
                        created: 123
                    } as OpenAI.Images.ImagesResponse,
                    response: new Response('')
                };
            },
            {
                retryDelayMs: 60_000,
                sleep: async (ms) => {
                    sleeps.push(ms);
                }
            }
        );

        assert.deepEqual(sleeps, [15_000]);
        assert.equal(result.data?.[0]?.b64_json, 'final-base64');
    });

    it('respects whole-second Retry-After values above the fallback cap', async () => {
        const sleeps: number[] = [];
        const result = await resolveAcceptedImageTaskResponse(
            async () => {
                if (sleeps.length === 0) {
                    return {
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'long-retry-after-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('', { headers: { 'retry-after': '30' } })
                    };
                }
                return {
                    data: {
                        data: [{ b64_json: 'final-base64' }],
                        created: 123
                    } as OpenAI.Images.ImagesResponse,
                    response: new Response('')
                };
            },
            {
                sleep: async (ms) => {
                    sleeps.push(ms);
                }
            }
        );

        assert.deepEqual(sleeps, [30_000]);
        assert.equal(result.data?.[0]?.b64_json, 'final-base64');
    });

    it('caps excessive Retry-After values for accepted task responses', async () => {
        const sleeps: number[] = [];
        const result = await resolveAcceptedImageTaskResponse(
            async () => {
                if (sleeps.length === 0) {
                    return {
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'excessive-retry-after-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('', { headers: { 'retry-after': '999' } })
                    };
                }
                return {
                    data: {
                        data: [{ b64_json: 'final-base64' }],
                        created: 123
                    } as OpenAI.Images.ImagesResponse,
                    response: new Response('')
                };
            },
            {
                sleep: async (ms) => {
                    sleeps.push(ms);
                }
            }
        );

        assert.deepEqual(sleeps, [300_000]);
        assert.equal(result.data?.[0]?.b64_json, 'final-base64');
    });

    it('stops accepted-task backoff when the caller aborts', async () => {
        const controller = new AbortController();
        let sleepSawSignal = false;

        await assert.rejects(
            () =>
                resolveAcceptedImageTaskResponse(
                    async () => ({
                        data: {
                            object: 'image.task',
                            status: 'pending',
                            task_id: 'abortable-task'
                        } as unknown as OpenAI.Images.ImagesResponse,
                        response: new Response('')
                    }),
                    {
                        abortSignal: controller.signal,
                        sleep: async (_ms, abortSignal) => {
                            sleepSawSignal = abortSignal === controller.signal;
                            controller.abort(new Error('caller aborted'));
                            if (abortSignal?.aborted) {
                                throw abortSignal.reason;
                            }
                        }
                    }
                ),
            /caller aborted/
        );

        assert.equal(sleepSawSignal, true);
    });

    it('preserves string abort reasons before retrying accepted tasks', async () => {
        const controller = new AbortController();
        let operationCalled = false;
        controller.abort('caller stopped');

        await assert.rejects(
            () =>
                resolveAcceptedImageTaskResponse(
                    async () => {
                        operationCalled = true;
                        return {
                            data: {
                                object: 'image.task',
                                status: 'pending',
                                task_id: 'abort-string-reason-task'
                            } as unknown as OpenAI.Images.ImagesResponse,
                            response: new Response('')
                        };
                    },
                    { abortSignal: controller.signal }
                ),
            /caller stopped/
        );
        assert.equal(operationCalled, false);
    });
});

describe('readRetryAfterSecondsHeader', () => {
    it('accepts positive whole seconds only', () => {
        assert.equal(readRetryAfterSecondsHeader('1'), 1);
        assert.equal(readRetryAfterSecondsHeader(' 3 '), 3);
        assert.equal(readRetryAfterSecondsHeader('15'), 15);
        assert.equal(readRetryAfterSecondsHeader('0'), undefined);
        assert.equal(readRetryAfterSecondsHeader('0.5'), undefined);
        assert.equal(readRetryAfterSecondsHeader('2.4'), undefined);
        assert.equal(readRetryAfterSecondsHeader('abc'), undefined);
        assert.equal(readRetryAfterSecondsHeader('999999999999999999999'), undefined);
        assert.equal(readRetryAfterSecondsHeader('Wed, 21 Oct 2015 07:28:00 GMT'), undefined);
        assert.equal(readRetryAfterSecondsHeader(3), undefined);
    });
});

describe('upstream-controlled output dimensions', () => {
    it('still rejects an aspect-ratio mismatch when the channel guarantees the requested size', async () => {
        await assert.rejects(
            () =>
                persistOpenAiImages({
                    result: { data: [{ b64_json: WIDE_PNG_BASE64 }] } as OpenAI.Images.ImagesResponse,
                    outputFormat: 'webp',
                    storageMode: 'indexeddb',
                    includeBase64: true,
                    normalizeOutputFormat: true,
                    targetDimensions: { width: 1024, height: 1024 }
                }),
            (error) => {
                assert.ok(error instanceof ImageDimensionMismatchError);
                assert.deepEqual(error.expected, { width: 1024, height: 1024 });
                assert.deepEqual(error.actual, { width: 100, height: 80 });
                return true;
            }
        );
    });

    it('accepts the upstream size instead of failing when the channel declares upstream_controlled', async () => {
        const [image] = await persistOpenAiImages({
            result: { data: [{ b64_json: WIDE_PNG_BASE64 }] } as OpenAI.Images.ImagesResponse,
            outputFormat: 'webp',
            storageMode: 'indexeddb',
            includeBase64: true,
            normalizeOutputFormat: true,
            targetDimensions: { width: 1024, height: 1024 },
            enforceTargetDimensions: false
        });

        // 不缩放：保留上游真实尺寸，并把真实尺寸如实上报。
        assert.equal(image.width, 100);
        assert.equal(image.height, 80);
        assert.equal(image.outputFormat, 'webp');
        assert.equal(image.filename.endsWith('.webp'), true);
    });
});
