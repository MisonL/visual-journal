import { readImageDimensions } from './agent-file-utils';
import {
    AcceptedImageTaskResponseError,
    assertOpenAiImagesResponse,
    InvalidOpenAiImagesResponseError,
    MissingOpenAiImageDataError,
    cleanupFailedBatchFiles,
    pendingOrphanFileCleanupCount,
    persistOpenAiImages,
    ImageDimensionMismatchError,
    normalizeImageBuffer,
    readRequestedImageDimensions,
    readAcceptedImageTaskDetails,
    readRetryAfterSecondsHeader,
    resolveAcceptedImageTaskResponse
} from './image-service';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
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

    it('retries the cleanup and keeps a file whose content changed meanwhile', async (t) => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'image-persist-cleanup-retry-'));
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            // 用一个同名目录当「文件」：unlink 目录会失败，走清理失败分支。
            const filepath = path.join(outputDir, 'stuck.png');
            await mkdir(filepath);
            t.mock.timers.enable({ apis: ['setTimeout'] });
            await cleanupFailedBatchFiles([filepath]);
            assert.equal(pendingOrphanFileCleanupCount(), 1);
            // 第一次删除失败，重试后仍然失败：文件还在待清理集合里。
            t.mock.timers.tick(5_000);
            for (let attempt = 0; attempt < 200; attempt += 1) {
                await new Promise((resolve) => setImmediate(resolve));
            }
            assert.equal(pendingOrphanFileCleanupCount(), 1);
            // 那个路径上的内容换了（另一批写上去的）：不能删，删掉会毁掉结果。
            await rmdir(filepath);
            const replacement = Buffer.from(PNG_BASE64, 'base64');
            await writeFile(filepath, replacement);
            t.mock.timers.tick(30_000);
            for (let attempt = 0; attempt < 200; attempt += 1) {
                await new Promise((resolve) => setImmediate(resolve));
            }
            assert.deepEqual(await readFile(filepath), replacement);
            assert.equal(pendingOrphanFileCleanupCount(), 0);
        } finally {
            t.mock.timers.reset();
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
