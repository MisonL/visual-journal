import {
    resolveExistingAgentRequest,
    buildEditRequestHash,
    completeAgentExecutionState,
    hydrateAgentReplayResponse,
    prepareAgentEdit,
    deleteAgentArtifactFiles,
    deleteUncommittedAgentExecutionFiles,
    parseAgentGenerateRequest,
    readIdempotencyKey
} from './agent-image-service';
import { MemoryAgentStateStore } from './agent-state-memory';
import { SqliteAgentStateStore } from './agent-state-sqlite';
import type { AgentArtifactRecord, AgentRequestRecord, AgentStateStore } from './agent-state-store';
import { AgentApiError } from './api-error-response';
import { RequestValidationError } from './image-request-utils';
import { resetServerChannelStateForTests } from './server-channel-router';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC';

describe('buildEditRequestHash', () => {
    it('includes uploaded file bytes so same metadata with different content conflicts', async () => {
        const first = await buildEditRequestHash(makeEditForm([1, 2, 3, 4]));
        const second = await buildEditRequestHash(makeEditForm([9, 8, 7, 6]));

        assert.notEqual(first, second);
    });

    it('keeps the hash stable for identical edit form content', async () => {
        const first = await buildEditRequestHash(makeEditForm([1, 2, 3, 4]));
        const second = await buildEditRequestHash(makeEditForm([1, 2, 3, 4]));

        assert.equal(first, second);
    });
});

describe('readIdempotencyKey', () => {
    it('rejects control characters before forwarding the value upstream', () => {
        const headers = new Headers({ 'Idempotency-Key': `agent${String.fromCharCode(31)}key` });

        assert.throws(
            () => readIdempotencyKey(headers),
            (error) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /控制字符/);
                return true;
            }
        );
    });
});

describe('prepareAgentEdit model routing validation', () => {
    it('does not validate edit input against a credential that excludes the requested model', async () => {
        const originalEnv = { ...process.env };
        try {
            Object.assign(process.env, {
                NODE_ENV: 'test',
                OPENAI_CHANNEL_1_ID: 'ineligible-matsca',
                OPENAI_CHANNEL_1_BASE_URL: 'https://matsca.example.com/v1',
                OPENAI_CHANNEL_1_API_KEYS: 'matsca-key',
                OPENAI_CHANNEL_1_MODELS: 'gpt-image-2-1k',
                OPENAI_CHANNEL_1_UPSTREAM_PROFILE: 'matsca',
                OPENAI_CHANNEL_2_ID: 'eligible-openai',
                OPENAI_CHANNEL_2_BASE_URL: 'https://openai.example.com/v1',
                OPENAI_CHANNEL_2_API_KEYS: 'openai-key',
                OPENAI_CHANNEL_2_MODELS: 'gpt-image-2',
                OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED: 'false'
            });
            for (const key of Object.keys(process.env)) {
                if (
                    key.startsWith('OPENAI_CHANNEL_') &&
                    !key.startsWith('OPENAI_CHANNEL_1_') &&
                    !key.startsWith('OPENAI_CHANNEL_2_') &&
                    key !== 'OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED'
                ) {
                    delete process.env[key];
                }
            }
            resetServerChannelStateForTests();

            const formData = new FormData();
            formData.set('prompt', 'validate the model-compatible profile');
            formData.set('model', 'gpt-image-2');
            formData.set('size', '3840x3840');
            formData.set('image_0', new File([Buffer.from(PNG_BASE64, 'base64')], 'input.png', { type: 'image/png' }));

            await assert.rejects(
                () => prepareAgentEdit(formData, new Headers()),
                (error) => {
                    assert.ok(error instanceof RequestValidationError);
                    assert.equal(error.status, 400);
                    assert.match(error.message, /size/);
                    return true;
                }
            );
        } finally {
            resetServerChannelStateForTests();
            restoreProcessEnv(originalEnv);
        }
    });
});

describe('prepareAgentGenerate upstream model family constraints', () => {
    const baseEnv = {
        NODE_ENV: 'test',
        OPENAI_CHANNEL_1_ID: 'family-channel',
        OPENAI_CHANNEL_1_BASE_URL: 'https://family.example.com/v1',
        OPENAI_CHANNEL_1_API_KEYS: 'family-key',
        OPENAI_CHANNEL_1_MODELS: 'gpt-image-2.5-flare,gpt-image-2.5-sunburst,gemini-3.1-flash-image,dall-e-3',
        OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED: 'false'
    };

    async function prepareGenerate(body: Record<string, unknown>) {
        const request = new Request('http://localhost/api/agent/image-requests', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Idempotency-Key': `family-${Math.random().toString(36).slice(2)}`
            },
            body: JSON.stringify(body)
        });
        return parseAgentGenerateRequest(request);
    }

    function withEnv<T>(overrides: Record<string, string>, run: () => Promise<T>): Promise<T> {
        const originalEnv = { ...process.env };
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('OPENAI_CHANNEL_')) delete process.env[key];
        }
        Object.assign(process.env, baseEnv, overrides);
        resetServerChannelStateForTests();
        return run().finally(() => {
            resetServerChannelStateForTests();
            restoreProcessEnv(originalEnv);
        });
    }

    it('keeps the extended 2.5 quality tiers for the gpt-image-2.5 family', async () => {
        await withEnv({}, async () => {
            const request = await prepareGenerate({
                model: 'gpt-image-2.5-flare',
                prompt: 'a wide landscape',
                quality: 'xhigh',
                size: '1536x1024'
            });
            assert.equal(request.model, 'gpt-image-2.5-flare');
            assert.equal(request.quality, 'xhigh');
            assert.equal(request.size, '1536x1024');
        });
    });

    it('rejects the extended quality tiers for models outside the 2.5 family', async () => {
        await withEnv({}, async () => {
            await assert.rejects(
                () => prepareGenerate({ model: 'gemini-3.1-flash-image', prompt: 'x', quality: 'max' }),
                (error) => {
                    assert.ok(error instanceof RequestValidationError);
                    assert.match(error.message, /quality/);
                    return true;
                }
            );
        });
    });
});
describe('hydrateAgentReplayResponse', () => {
    it('rejects base64 replay when stored artifact filepath escapes the image directory', async () => {
        const store = createReplayStore([
            {
                id: 'artifact-escape',
                requestId: 'request-escape',
                filename: 'escape.png',
                filepath: '/etc/passwd',
                contentUrl: '/api/agent/artifacts/artifact-escape/content',
                metadataUrl: '/api/agent/artifacts/artifact-escape',
                outputFormat: 'png',
                mimeType: 'image/png',
                sizeBytes: 1,
                width: 1,
                height: 1,
                model: 'gpt-image-2',
                promptHash: 'hash',
                createdAt: '2026-05-12T00:00:00.000Z'
            }
        ]);

        await assert.rejects(
            () =>
                hydrateAgentReplayResponse(
                    store,
                    { requestId: 'request-escape', requestJson: { response_mode: 'base64' } },
                    {
                        request_id: 'request-escape',
                        idempotency_key: 'idem-escape',
                        cached: false,
                        images: [
                            {
                                id: 'artifact-escape',
                                filename: 'escape.png',
                                content_url: '/api/agent/artifacts/artifact-escape/content',
                                metadata_url: '/api/agent/artifacts/artifact-escape',
                                output_format: 'png',
                                mime_type: 'image/png',
                                size_bytes: 1,
                                width: 1,
                                height: 1
                            }
                        ],
                        created_at: '2026-05-12T00:00:00.000Z'
                    }
                ),
            /目录之外/
        );
    });
});

describe('completeAgentExecutionState', () => {
    it('does not ask the state store to upsert artifacts a second time', async () => {
        let completedArtifacts: AgentArtifactRecord[] | undefined;
        const artifact: AgentArtifactRecord = {
            id: 'artifact-complete-no-upsert',
            requestId: 'request-complete-no-upsert',
            filename: 'artifact-complete-no-upsert.png',
            filepath: '/tmp/artifact-complete-no-upsert.png',
            contentUrl: '/api/agent/artifacts/artifact-complete-no-upsert/content',
            metadataUrl: '/api/agent/artifacts/artifact-complete-no-upsert',
            outputFormat: 'png',
            mimeType: 'image/png',
            sizeBytes: 1,
            width: 1,
            height: 1,
            model: 'gpt-image-2',
            promptHash: 'hash',
            createdAt: '2026-05-12T00:00:00.000Z'
        };
        const store: AgentStateStore = {
            ...createReplayStore([]),
            async completeRequest(input) {
                completedArtifacts = input.artifacts;
                return true;
            }
        };

        await completeAgentExecutionState(store, {
            response: {
                request_id: 'request-complete-no-upsert',
                idempotency_key: 'idem-complete-no-upsert',
                cached: false,
                images: [],
                created_at: '2026-05-12T00:00:00.000Z'
            },
            stateResponse: {
                request_id: 'request-complete-no-upsert',
                idempotency_key: 'idem-complete-no-upsert',
                cached: false,
                images: [],
                created_at: '2026-05-12T00:00:00.000Z'
            },
            artifacts: [artifact]
        });

        assert.deepEqual(completedArtifacts, []);
    });

    it('reports a store that does not confirm the write as not applied', async () => {
        // 存储没有确认真正写入（返回值是假值）时按被拒绝处理：误报 409 只会让
        // 客户端用同一幂等键重试拿到已落盘结果，误报成功则会把幽灵产物引用发出去。
        const store = {
            ...createReplayStore([]),
            async completeRequest() {
                return undefined as unknown as boolean;
            }
        } as AgentStateStore;

        const applied = await completeAgentExecutionState(
            store,
            {
                response: {
                    request_id: 'request-legacy-store',
                    idempotency_key: 'idem-legacy-store',
                    cached: false,
                    images: [],
                    created_at: '2026-05-12T00:00:00.000Z'
                },
                stateResponse: {
                    request_id: 'request-legacy-store',
                    idempotency_key: 'idem-legacy-store',
                    cached: false,
                    images: [],
                    created_at: '2026-05-12T00:00:00.000Z'
                },
                artifacts: []
            },
            'owner-legacy'
        );

        assert.equal(applied, false);
    });
});

function makeEditForm(bytes: number[]): FormData {
    const formData = new FormData();
    formData.append('prompt', 'same prompt');
    formData.append('model', 'gpt-image-2');
    formData.append('response_mode', 'path');
    formData.append('image_0', new File([Buffer.from(bytes)], 'input.png', { type: 'image/png' }));
    return formData;
}

function restoreProcessEnv(snapshot: NodeJS.ProcessEnv): void {
    for (const key of Object.keys(process.env)) {
        if (!(key in snapshot)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(snapshot)) {
        process.env[key] = value;
    }
}

function createReplayStore(artifacts: AgentArtifactRecord[]): AgentStateStore {
    return {
        async init() {},
        async recoverExpiredRequests() {
            return 0;
        },
        async purgeExpiredRequests() {
            return 0;
        },
        async beginRequest() {
            throw new Error('not implemented');
        },
        async refreshRequestLease() {
            return false;
        },
        async saveArtifacts() {},
        async completeRequest() {
            return true;
        },
        async failRequest() {},
        async releaseRequest() {},
        async getRequest() {
            return undefined;
        },
        async getRequestByIdempotencyKey() {
            return undefined;
        },
        async getArtifact() {
            return undefined;
        },
        async listArtifactsForRequest() {
            return artifacts;
        },
        async listArtifactFilepaths() {
            return artifacts.map((artifact) => artifact.filepath);
        },
        async deleteArtifact() {
            return false;
        }
    };
}

describe('deleteUncommittedAgentExecutionFiles', () => {
    it('retries the cleanup later when both artifact lookups fail', async (t) => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-uncommitted-retry-'));
        const originalEnv = { ...process.env };
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            process.env.IMAGE_OUTPUT_DIR = 'generated-images';
            // 用 chdir 后的 cwd 拼路径：macOS 上 /var 是 /private/var 的软链，
            // resolveImageOutputDir 走的是真实路径。
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            const filepath = path.join(outputDir, 'uncommitted.png');
            await writeFile(filepath, Buffer.from(PNG_BASE64, 'base64'));
            let lookupAttempts = 0;
            const store = {
                ...createReplayStore([]),
                async listArtifactsForRequest() {
                    lookupAttempts += 1;
                    if (lookupAttempts === 1) throw new Error('store down');
                    return [];
                },
                async listArtifactFilepaths(): Promise<string[]> {
                    if (lookupAttempts <= 2) throw new Error('store down');
                    return [];
                }
            };
            t.mock.timers.enable({ apis: ['setTimeout'] });

            await deleteUncommittedAgentExecutionFiles(store, {
                response: {
                    request_id: 'request-retry-cleanup',
                    idempotency_key: 'idem-retry-cleanup',
                    cached: false,
                    images: [],
                    created_at: '2026-05-12T00:00:00.000Z'
                },
                artifacts: [
                    {
                        id: 'artifact-retry-cleanup',
                        requestId: 'request-retry-cleanup',
                        filename: 'uncommitted.png',
                        filepath,
                        contentUrl: '/api/agent/artifacts/artifact-retry-cleanup/content',
                        metadataUrl: '/api/agent/artifacts/artifact-retry-cleanup',
                        outputFormat: 'png',
                        mimeType: 'image/png',
                        sizeBytes: 12,
                        width: 1,
                        height: 1,
                        model: 'gpt-image-2',
                        promptHash: 'hash',
                        createdAt: '2026-05-12T00:00:00.000Z'
                    }
                ]
            } as never);
            // 两条查询都失败：第一轮不删文件，只排重试。
            await access(filepath);

            t.mock.timers.tick(5_000);
            let removed = false;
            for (let attempt = 0; attempt < 200 && !removed; attempt += 1) {
                await new Promise((resolve) => setImmediate(resolve));
                removed = await access(filepath).then(
                    () => false,
                    () => true
                );
            }
            assert.equal(removed, true);
        } finally {
            t.mock.timers.reset();
            for (const key of Object.keys(process.env)) {
                if (!(key in originalEnv)) delete process.env[key];
            }
            Object.assign(process.env, originalEnv);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });
});

describe('deleteUncommittedAgentExecutionFiles retry on failed delete', () => {
    it('schedules another attempt when the file deletion itself fails', async (t) => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-uncommitted-delete-retry-'));
        const originalEnv = { ...process.env };
        const originalCwd = process.cwd();
        try {
            process.chdir(directory);
            process.env.IMAGE_OUTPUT_DIR = 'generated-images';
            const outputDir = path.join(process.cwd(), 'generated-images');
            await mkdir(outputDir, { recursive: true });
            // 先放一个同名目录：unlink 会失败（EISDIR/EPERM），触发删除失败重试。
            const filepath = path.join(outputDir, 'uncommitted.png');
            await mkdir(filepath);
            let lookups = 0;
            const store = {
                ...createReplayStore([]),
                async listArtifactsForRequest() {
                    lookups += 1;
                    return [];
                },
                async listArtifactFilepaths(): Promise<string[]> {
                    return [];
                }
            };
            t.mock.timers.enable({ apis: ['setTimeout'] });
            await deleteUncommittedAgentExecutionFiles(store, {
                response: {
                    request_id: 'request-delete-retry',
                    idempotency_key: 'idem-delete-retry',
                    cached: false,
                    images: [],
                    created_at: '2026-05-12T00:00:00.000Z'
                },
                artifacts: [
                    {
                        id: 'artifact-delete-retry',
                        requestId: 'request-delete-retry',
                        filename: 'uncommitted.png',
                        filepath,
                        contentUrl: '/api/agent/artifacts/artifact-delete-retry/content',
                        metadataUrl: '/api/agent/artifacts/artifact-delete-retry',
                        outputFormat: 'png',
                        mimeType: 'image/png',
                        sizeBytes: 12,
                        width: 1,
                        height: 1,
                        model: 'gpt-image-2',
                        promptHash: 'hash',
                        createdAt: '2026-05-12T00:00:00.000Z'
                    }
                ]
            } as never);
            // 第一轮删除失败：目录还在。
            await access(filepath);

            // 换成真正的文件后放行重试。
            await rmdir(filepath);
            await writeFile(filepath, Buffer.from(PNG_BASE64, 'base64'));
            t.mock.timers.tick(5_000);
            let removed = false;
            for (let attempt = 0; attempt < 200 && !removed; attempt += 1) {
                await new Promise((resolve) => setImmediate(resolve));
                removed = await access(filepath).then(
                    () => false,
                    () => true
                );
            }
            assert.equal(removed, true);
            assert.ok(lookups >= 1);
        } finally {
            t.mock.timers.reset();
            for (const key of Object.keys(process.env)) {
                if (!(key in originalEnv)) delete process.env[key];
            }
            Object.assign(process.env, originalEnv);
            process.chdir(originalCwd);
            await rm(directory, { recursive: true, force: true });
        }
    });
});

describe('failRequest', () => {
    it('does not let a late failure overwrite a succeeded result', async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-fail-guard-'));
        try {
            const store = new SqliteAgentStateStore(path.join(directory, 'agent.sqlite'));
            await store.init();
            const began = await store.beginRequest({
                idempotencyKey: 'guard-key',
                requestHash: 'hash-a',
                mode: 'generate',
                requestJson: { prompt: 'guard' },
                leaseMs: 60_000,
                ttlSeconds: 60
            });
            assert.equal(began.type, 'acquired');
            await store.completeRequest({
                requestId: began.record.requestId,
                response: { request_id: began.record.requestId, images: [], cached: false } as never,
                artifacts: []
            });

            await store.failRequest({
                requestId: began.record.requestId,
                error: { error: { code: 'unknown_transport', message: '晚到的失败', retryable: false } } as never
            });
            const afterFailure = await store.getRequest(began.record.requestId);
            assert.equal(afterFailure?.status, 'succeeded');
            assert.notEqual(afterFailure?.responseJson, null);

            await store.failRequest({
                requestId: began.record.requestId,
                releaseSucceededResult: true,
                error: { error: { code: 'artifact_not_found', message: '产物已删除', retryable: false } } as never
            });
            const afterRelease = await store.getRequest(began.record.requestId);
            assert.equal(afterRelease?.status, 'failed');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});

describe('deleteAgentArtifactFiles', () => {
    it('keeps a multi-image request replayable when one artifact is deleted', async () => {
        const first = makeArtifact('artifact-1', 'request-multi');
        const second = makeArtifact('artifact-2', 'request-multi');
        let artifacts = [first, second];
        const failed: string[] = [];
        const completed: string[] = [];
        const store: AgentStateStore = {
            ...createReplayStore([]),
            async getArtifact(id) {
                return artifacts.find((artifact) => artifact.id === id);
            },
            async deleteArtifact(id) {
                artifacts = artifacts.filter((artifact) => artifact.id !== id);
                return true;
            },
            async listArtifactsForRequest() {
                return artifacts;
            },
            async getRequest() {
                return { ...makeRequestRecord('request-multi') };
            },
            async failRequest(input) {
                failed.push(input.requestId);
            },
            async completeRequest(input) {
                completed.push(input.requestId);
                return true;
            }
        };

        const deleted = await deleteAgentArtifactFiles(store, first.id);

        assert.equal(deleted, true);
        assert.deepEqual(completed, ['request-multi']);
        assert.deepEqual(failed, []);
    });

    it('marks the request failed once the last artifact is gone', async () => {
        const only = makeArtifact('artifact-only', 'request-single');
        let artifacts = [only];
        const failed: string[] = [];
        const store: AgentStateStore = {
            ...createReplayStore([]),
            async getArtifact(id) {
                return artifacts.find((artifact) => artifact.id === id);
            },
            async deleteArtifact(id) {
                artifacts = artifacts.filter((artifact) => artifact.id !== id);
                return true;
            },
            async listArtifactsForRequest() {
                return artifacts;
            },
            async getRequest() {
                return { ...makeRequestRecord('request-single') };
            },
            async failRequest(input) {
                failed.push(input.requestId);
            }
        };

        await deleteAgentArtifactFiles(store, only.id);

        assert.deepEqual(failed, ['request-single']);
    });
});

function makeArtifact(id: string, requestId: string): AgentArtifactRecord {
    return {
        id,
        requestId,
        filename: `${id}.png`,
        filepath: `${process.cwd()}/generated-images/${id}.png`,
        contentUrl: `/api/agent/artifacts/${id}/content`,
        metadataUrl: `/api/agent/artifacts/${id}`,
        outputFormat: 'png',
        mimeType: 'image/png',
        sizeBytes: 1,
        width: 1,
        height: 1,
        model: 'gpt-image-2',
        promptHash: 'hash',
        createdAt: '2026-05-12T00:00:00.000Z'
    };
}

function makeRequestRecord(requestId: string): AgentRequestRecord {
    return {
        requestId,
        idempotencyKey: requestId,
        mode: 'generate',
        status: 'succeeded',
        requestHash: 'hash',
        responseJson: null,
        errorJson: null,
        attemptCount: 1,
        leaseOwner: null,
        lockedUntil: null,
        createdAt: '2026-05-12T00:00:00.000Z',
        updatedAt: '2026-05-12T00:00:00.000Z',
        expiresAt: '2026-05-13T00:00:00.000Z'
    } as unknown as AgentRequestRecord;
}

describe('resolveExistingAgentRequest', () => {
    const baseRecord = {
        requestId: 'req-1',
        idempotencyKey: 'idem-1',
        requestHash: 'hash-1',
        mode: 'generate' as const,
        status: 'succeeded' as const,
        requestJson: { prompt: 'x' },
        responseJson: { images: [] } as never,
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString()
    };

    it('replays a fresh succeeded record', () => {
        const result = resolveExistingAgentRequest(baseRecord, 'hash-1');
        assert.equal(result?.type, 'replay');
    });

    it('treats an expired succeeded record as a conflict, not a replay', () => {
        // 路由预检必须先判过期：否则过期记录会被当成命中缓存返回，
        // 与读路径的 state=expired 自相矛盾。
        const expired = { ...baseRecord, expiresAt: new Date(Date.now() - 1000).toISOString() };
        const result = resolveExistingAgentRequest(expired, 'hash-1');
        assert.equal(result?.type, 'conflict');
        if (result?.type !== 'conflict') return;
        assert.equal(result.reason, 'expired');
    });

    it('keeps a running record with a still-expired TTL in progress', () => {
        // TTL 小于任务时长时，running 记录不该被当成过期冲突（否则客户端换新键重复计费）。
        const running = {
            ...baseRecord,
            status: 'running' as const,
            responseJson: undefined,
            lockedUntil: new Date(Date.now() + 30_000).toISOString(),
            expiresAt: new Date(Date.now() - 1000).toISOString()
        };
        const result = resolveExistingAgentRequest(running, 'hash-1');
        assert.equal(result?.type, 'in_progress');
    });
});

describe('deleteAgentArtifactFiles', () => {
    it('refuses to delete an artifact while its request is running', async () => {
        const store = new MemoryAgentStateStore();
        await store.init();
        const requestJson = { prompt: 'running delete guard' };
        const begin = await store.beginRequest({
            idempotencyKey: 'idem-running-delete',
            requestHash: 'hash-running-delete',
            mode: 'generate',
            requestJson,
            leaseMs: 1000,
            ttlSeconds: 60
        });
        if (begin.type !== 'acquired') throw new Error('expected acquired');
        await store.saveArtifacts(
            [
                {
                    id: 'running-artifact',
                    requestId: begin.record.requestId,
                    filename: '1781567999000-aaaaaaaaaaaaaaaa-0.png',
                    filepath: '/tmp/does-not-matter.png',
                    contentUrl: '/api/agent/artifacts/running-artifact/content',
                    metadataUrl: '/api/agent/artifacts/running-artifact',
                    outputFormat: 'png',
                    mimeType: 'image/png',
                    sizeBytes: 12,
                    width: 1,
                    height: 1,
                    model: 'gpt-image-2',
                    promptHash: 'hash',
                    createdAt: new Date().toISOString()
                }
            ],
            begin.record.leaseOwner
        );

        await assert.rejects(
            () => deleteAgentArtifactFiles(store, 'running-artifact'),
            (error) => error instanceof AgentApiError && error.status === 409
        );
        assert.equal((await store.getArtifact('running-artifact'))?.id, 'running-artifact');
    });
});
