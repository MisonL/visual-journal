import { POSTGRES_SCHEMA, PostgresAgentStateStore, splitSqlStatements } from './agent-state-postgres';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Pool } from 'pg';

describe('PostgresAgentStateStore schema contract', () => {
    it('uses JSONB for request, response, error, and recovery event details', () => {
        assert.match(POSTGRES_SCHEMA, /request_json JSONB NOT NULL/);
        assert.match(POSTGRES_SCHEMA, /response_json JSONB/);
        assert.match(POSTGRES_SCHEMA, /error_json JSONB/);
        assert.match(POSTGRES_SCHEMA, /details_json JSONB NOT NULL/);
    });

    it('uses unique keys and indexes required for idempotency and artifact lookup', () => {
        assert.match(POSTGRES_SCHEMA, /idempotency_key TEXT NOT NULL UNIQUE/);
        assert.match(POSTGRES_SCHEMA, /filename TEXT NOT NULL UNIQUE/);
        assert.match(POSTGRES_SCHEMA, /content_filename TEXT NOT NULL UNIQUE/);
        assert.match(POSTGRES_SCHEMA, /PRIMARY KEY \(target_type, target_id\)/);
        assert.match(POSTGRES_SCHEMA, /checksum TEXT NOT NULL/);
        assert.match(POSTGRES_SCHEMA, /access_code_required = FALSE/);
        assert.match(POSTGRES_SCHEMA, /idx_agent_requests_status_locked_until/);
        assert.match(POSTGRES_SCHEMA, /idx_agent_artifacts_request_id/);
        assert.match(POSTGRES_SCHEMA, /idx_image_shares_expires_at/);
        assert.match(POSTGRES_SCHEMA, /idx_result_feedback_updated_at/);
    });

    it('uses SKIP LOCKED for recovery selection so concurrent workers do not block each other', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');

        assert.match(source, /FOR UPDATE SKIP LOCKED/);
    });

    it('fences completion writes to the exact lease owner after recovery', () => {
        // 回收会清空 lease_owner 并把带产物的记录恢复成 succeeded：完成写入若还允许
        // lease_owner IS NULL，迟到的旧执行就能覆盖已恢复的结果（SQLite 同一条围栏）。
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');
        const completeBody = source.slice(
            source.indexOf('async completeRequest'),
            source.indexOf('async saveArtifacts')
        );

        assert.match(completeBody, /AND lease_owner = \$4/);
        assert.equal(completeBody.includes('lease_owner IS NULL OR lease_owner = $4'), false);
    });

    it('reports post-commit artifact file failures without failing the request', () => {
        // 删除已提交后文件清理失败只能记日志（与 SQLite 一致）：
        // 冒泡出去会让业务请求 500，而记录已经没了，重试也救不回来。
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');
        const purgeBody = source.slice(
            source.indexOf('async purgeExpiredRequests'),
            source.indexOf('async beginRequest')
        );

        assert.match(
            purgeBody,
            /await client\.query\('COMMIT'\)[\s\S]*?try \{[\s\S]*?moveArtifactFilesForDeletion[\s\S]*?appLogger\.error[\s\S]*?\} catch/
        );
    });

    it('uses conflict-safe insertion for first idempotency acquisition', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');

        assert.match(source, /ON CONFLICT \(idempotency_key\) DO NOTHING/);
    });

    it('guards feedback upserts against stale retry writes and supports deletion', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');

        assert.match(source, /WHERE result_feedback\.updated_at <= EXCLUDED\.updated_at/);
        assert.match(source, /async upsertFeedbackBatch/);
        assert.match(source, /await client\.query\('BEGIN'\)/);
        assert.match(source, /UNNEST\(\$1::text\[\], \$2::text\[\]\)/);
        assert.match(source, /feedback\.updated_at <= \$3/);
    });

    it('reads feedback batches with one ordered query', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');
        const listFeedbackSource =
            source.match(/async listFeedbackByTargets[\s\S]*?\n    async deleteFeedbackByTargets/)?.[0] ?? '';

        assert.match(listFeedbackSource, /WITH ORDINALITY AS target/);
        assert.doesNotMatch(listFeedbackSource, /for \(const target of targets\)/);
    });

    it('lists distinct artifact filepaths in stable order for cleanup protection', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');

        assert.match(source, /SELECT DISTINCT filepath FROM agent_artifacts ORDER BY filepath ASC/);
    });

    it('checks a single artifact filepath with a parameterized lookup', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');

        assert.match(
            source,
            /SELECT 1 AS found FROM agent_artifacts WHERE filepath = \$1 LIMIT 1/,
            '单文件查询要参数化，不能拼字符串'
        );
    });

    it('removes feedback rows when deleting expired requests or artifact metadata', () => {
        const source = readFileSync(new URL('./agent-state-postgres.ts', import.meta.url), 'utf8');

        assert.match(
            source,
            /DELETE FROM result_feedback WHERE target_type = 'agent_artifact' AND target_id = ANY\(\$1\)/
        );
        assert.match(
            source,
            /DELETE FROM result_feedback WHERE target_type = 'agent_request' AND target_id = ANY\(\$1\)/
        );
        assert.match(source, /DELETE FROM result_feedback WHERE target_type = 'agent_artifact' AND target_id = \$1/);
    });

    it('splits migration SQL without breaking semicolons inside quoted SQL text', () => {
        const statements = splitSqlStatements(`
CREATE TABLE demo (
    value TEXT DEFAULT 'a;b',
    body TEXT DEFAULT $$x;y$$
);
-- comment with a semicolon;
CREATE INDEX "idx;demo" ON demo(value);
`);

        assert.equal(statements.length, 2);
        assert.match(statements[0], /DEFAULT 'a;b'/);
        assert.match(statements[0], /DEFAULT \$\$x;y\$\$/);
        assert.match(statements[1], /CREATE INDEX "idx;demo"/);
    });

    it('splits migration SQL without breaking semicolons inside Postgres E-strings', () => {
        const statements = splitSqlStatements(String.raw`
CREATE TABLE demo (
    value TEXT DEFAULT E'a\';b',
    path TEXT DEFAULT E'C:\\tmp;file'
);
CREATE INDEX demo_value_idx ON demo(value);
`);

        assert.equal(statements.length, 2);
        assert.match(statements[0], /DEFAULT E'a\\';b'/);
        assert.match(statements[0], /DEFAULT E'C:\\\\tmp;file'/);
        assert.match(statements[1], /CREATE INDEX demo_value_idx/);
    });
});

const livePostgresUrl = process.env.AGENT_POSTGRES_TEST_DATABASE_URL;

describe(
    'PostgresAgentStateStore live concurrency contract',
    { skip: livePostgresUrl ? false : 'AGENT_POSTGRES_TEST_DATABASE_URL is not set' },
    () => {
        it('releases a cancelled request so the idempotency key can be reused', async () => {
            assert.ok(livePostgresUrl);
            const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
            const schema = quoteIdent(schemaName);
            const pool = new Pool({ connectionString: livePostgresUrl, max: 1 });
            const admin = await pool.connect();
            const connectionString = `${livePostgresUrl}${livePostgresUrl.includes('?') ? '&' : '?'}options=-c%20search_path%3D${schemaName}`;
            const store = new PostgresAgentStateStore(connectionString);
            const input = {
                idempotencyKey: 'cancelled-key',
                requestHash: 'cancelled-hash',
                mode: 'generate' as const,
                requestJson: { prompt: 'cancelled run' },
                leaseMs: 60_000,
                ttlSeconds: 60
            };

            try {
                await admin.query(`CREATE SCHEMA ${schema}`);
                await store.init();
                const begin = await store.beginRequest(input);
                assert.equal(begin.type, 'acquired');
                if (begin.type !== 'acquired') return;

                await store.releaseRequest({ requestId: begin.record.requestId });

                const retry = await store.beginRequest(input);
                assert.equal(retry.type, 'acquired', '释放后同一个 key 应该能重新发起，而不是回放失败');
            } finally {
                await store.close();
                await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
                admin.release();
                await pool.end();
            }
        });

        it('enforces the lease owner against a real database', async () => {
            assert.ok(livePostgresUrl);
            const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
            const schema = quoteIdent(schemaName);
            const pool = new Pool({ connectionString: livePostgresUrl, max: 1 });
            const admin = await pool.connect();
            const connectionString = `${livePostgresUrl}${livePostgresUrl.includes('?') ? '&' : '?'}options=-c%20search_path%3D${schemaName}`;
            const store = new PostgresAgentStateStore(connectionString);
            const input = {
                idempotencyKey: 'owner-key',
                requestHash: 'owner-hash',
                mode: 'generate' as const,
                requestJson: { prompt: 'lease owner' },
                leaseMs: 60_000,
                ttlSeconds: 60
            };

            try {
                await admin.query(`CREATE SCHEMA ${schema}`);
                await store.init();
                const begin = await store.beginRequest(input);
                assert.equal(begin.type, 'acquired');
                if (begin.type !== 'acquired') return;
                const ownerId = begin.record.leaseOwner;
                assert.ok(ownerId, 'acquired records must carry a lease owner');

                // SQL 层必须拒绝别人的续约，只认同一个 owner。
                assert.equal(
                    await store.refreshRequestLease({
                        requestId: begin.record.requestId,
                        leaseMs: 60_000,
                        ownerId: 'stale-owner'
                    }),
                    false
                );
                assert.equal(
                    await store.refreshRequestLease({
                        requestId: begin.record.requestId,
                        leaseMs: 60_000,
                        ownerId
                    }),
                    true
                );

                const staleError = {
                    error: {
                        code: 'unexpected_error' as const,
                        message: 'stale failure',
                        retryable: false,
                        request_id: begin.record.requestId
                    }
                };
                await store.failRequest({
                    requestId: begin.record.requestId,
                    error: staleError,
                    ownerId: 'stale-owner'
                });
                assert.equal((await store.getRequest(begin.record.requestId))?.status, 'running');

                await store.failRequest({ requestId: begin.record.requestId, error: staleError, ownerId });
                assert.equal((await store.getRequest(begin.record.requestId))?.status, 'failed');
            } finally {
                await store.close();
                await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
                admin.release();
                await pool.end();
            }
        });

        it('keeps a succeeded request when release is attempted', async () => {
            assert.ok(livePostgresUrl);
            const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
            const schema = quoteIdent(schemaName);
            const pool = new Pool({ connectionString: livePostgresUrl, max: 1 });
            const admin = await pool.connect();
            const connectionString = `${livePostgresUrl}${livePostgresUrl.includes('?') ? '&' : '?'}options=-c%20search_path%3D${schemaName}`;
            const store = new PostgresAgentStateStore(connectionString);
            const input = {
                idempotencyKey: 'succeeded-key',
                requestHash: 'succeeded-hash',
                mode: 'generate' as const,
                requestJson: { prompt: 'succeeded run' },
                leaseMs: 60_000,
                ttlSeconds: 60
            };

            try {
                await admin.query(`CREATE SCHEMA ${schema}`);
                await store.init();
                const begin = await store.beginRequest(input);
                assert.equal(begin.type, 'acquired');
                if (begin.type !== 'acquired') return;
                await store.completeRequest({
                    requestId: begin.record.requestId,
                    artifacts: [],
                    response: {
                        request_id: begin.record.requestId,
                        status: 'succeeded',
                        images: []
                    } as unknown as Parameters<typeof store.completeRequest>[0]['response']
                });

                await store.releaseRequest({ requestId: begin.record.requestId });

                const replay = await store.beginRequest(input);
                assert.equal(replay.type, 'replay', '成功的结果不能被释放抹掉');
            } finally {
                await store.close();
                await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
                admin.release();
                await pool.end();
            }
        });

        it('allows only one winner for concurrent identical idempotency acquisition', async () => {
            assert.ok(livePostgresUrl);
            const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
            const schema = quoteIdent(schemaName);
            const pool = new Pool({ connectionString: livePostgresUrl, max: 2 });
            const admin = await pool.connect();
            const connectionString = `${livePostgresUrl}${livePostgresUrl.includes('?') ? '&' : '?'}options=-c%20search_path%3D${schemaName}`;
            const store = new PostgresAgentStateStore(connectionString);

            try {
                await admin.query(`CREATE SCHEMA ${schema}`);
                await store.init();
                const inputs = Array.from({ length: 6 }, () =>
                    store.beginRequest({
                        idempotencyKey: 'same-idempotency-key',
                        requestHash: 'same-request-hash',
                        mode: 'generate' as const,
                        requestJson: { prompt: 'same prompt' },
                        leaseMs: 60_000,
                        ttlSeconds: 60,
                        now: new Date('2026-05-12T00:00:00.000Z')
                    })
                );

                const results = await Promise.all(inputs);
                assert.equal(results.filter((result) => result.type === 'acquired').length, 1);
                assert.equal(results.filter((result) => result.type === 'in_progress').length, 5);

                const count = await admin.query(
                    `SELECT COUNT(*)::int AS count FROM ${schema}.agent_requests WHERE idempotency_key = $1`,
                    ['same-idempotency-key']
                );
                assert.equal(count.rows[0].count, 1);
            } finally {
                await store.close();
                await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
                admin.release();
                await pool.end();
            }
        });

        it('skips rows locked by another recovery worker', async () => {
            assert.ok(livePostgresUrl);
            const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
            const schema = quoteIdent(schemaName);
            const pool = new Pool({ connectionString: livePostgresUrl, max: 3 });
            const admin = await pool.connect();
            const workerA = await pool.connect();
            const workerB = await pool.connect();

            try {
                await admin.query(`CREATE SCHEMA ${schema}`);
                await workerA.query(`SET search_path TO ${schema}`);
                await workerA.query(POSTGRES_SCHEMA);
                await insertExpiredRunningRequest(workerA, 'locked-1');
                await insertExpiredRunningRequest(workerA, 'locked-2');

                await workerA.query('BEGIN');
                const locked = await selectExpiredForRecovery(workerA);
                assert.equal(locked.rowCount, 2);

                await workerB.query('BEGIN');
                await workerB.query(`SET search_path TO ${schema}`);
                const skipped = await selectExpiredForRecovery(workerB);
                assert.equal(skipped.rowCount, 0);

                await workerA.query('COMMIT');
                const availableAfterCommit = await selectExpiredForRecovery(workerB);
                assert.equal(availableAfterCommit.rowCount, 2);
                await workerB.query('ROLLBACK');
            } finally {
                await rollbackIfOpen(workerA);
                await rollbackIfOpen(workerB);
                await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
                workerA.release();
                workerB.release();
                admin.release();
                await pool.end();
            }
        });

        it('purges expired terminal requests and their artifact files', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup } = await createLivePostgresStore();
            const artifactPath = path.join(
                process.cwd(),
                'generated-images',
                '.pg-purge-test',
                `${crypto.randomUUID()}.png`
            );

            try {
                await mkdir(path.dirname(artifactPath), { recursive: true });
                await writeFile(artifactPath, 'stale image');
                const begin = await store.beginRequest({
                    idempotencyKey: 'pg-purge-file',
                    requestHash: 'pg-purge-file-hash',
                    mode: 'generate',
                    requestJson: { prompt: 'pg purge file' },
                    leaseMs: 1000,
                    ttlSeconds: 1,
                    now: new Date('2026-05-12T00:00:00.000Z')
                });
                assert.equal(begin.type, 'acquired');
                if (begin.type !== 'acquired') throw new Error('expected acquired');

                await store.completeRequest({
                    requestId: begin.record.requestId,
                    response: {
                        request_id: begin.record.requestId,
                        idempotency_key: 'pg-purge-file',
                        cached: false,
                        images: [],
                        created_at: '2026-05-12T00:00:00.500Z'
                    },
                    artifacts: [
                        buildArtifact({
                            id: 'pg-artifact-purge-file',
                            requestId: begin.record.requestId,
                            filepath: artifactPath
                        })
                    ],
                    now: new Date('2026-05-12T00:00:00.500Z')
                });

                const purged = await store.purgeExpiredRequests(new Date('2026-05-12T00:00:02.000Z'));

                assert.equal(purged, 1);
                assert.equal(await store.getArtifact('pg-artifact-purge-file'), undefined);
                await assert.rejects(() => access(artifactPath));
            } finally {
                await rm(path.dirname(artifactPath), { recursive: true, force: true });
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('purges directory artifact paths through the same relocation flow', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup } = await createLivePostgresStore();
            const artifactPath = path.join(
                process.cwd(),
                'generated-images',
                '.pg-purge-test',
                `${crypto.randomUUID()}-dir`
            );

            try {
                await mkdir(artifactPath, { recursive: true });
                const begin = await store.beginRequest({
                    idempotencyKey: 'pg-purge-directory-artifact',
                    requestHash: 'pg-purge-directory-artifact-hash',
                    mode: 'generate',
                    requestJson: { prompt: 'pg purge directory artifact' },
                    leaseMs: 1000,
                    ttlSeconds: 1,
                    now: new Date('2026-05-12T00:00:00.000Z')
                });
                assert.equal(begin.type, 'acquired');
                if (begin.type !== 'acquired') throw new Error('expected acquired');

                await store.completeRequest({
                    requestId: begin.record.requestId,
                    response: {
                        request_id: begin.record.requestId,
                        idempotency_key: 'pg-purge-directory-artifact',
                        cached: false,
                        images: [],
                        created_at: '2026-05-12T00:00:00.500Z'
                    },
                    artifacts: [
                        buildArtifact({
                            id: 'pg-artifact-purge-directory-artifact',
                            requestId: begin.record.requestId,
                            filepath: artifactPath
                        })
                    ],
                    now: new Date('2026-05-12T00:00:00.500Z')
                });

                const purged = await store.purgeExpiredRequests(new Date('2026-05-12T00:00:02.000Z'));
                assert.equal(purged, 1);
                await assert.rejects(() => access(artifactPath));
                assert.equal(await store.getArtifact('pg-artifact-purge-directory-artifact'), undefined);
                const entries = await readdir(path.dirname(artifactPath));
                assert.deepEqual(
                    entries.filter((entry) => entry.startsWith(`${path.basename(artifactPath)}.purge-`)),
                    []
                );
            } finally {
                await rm(artifactPath, { recursive: true, force: true });
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('restores moved artifact files when purge fails after file relocation', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup, schema } = await createLivePostgresStore();
            const artifactPath = path.join(
                process.cwd(),
                'generated-images',
                '.pg-purge-test',
                `${crypto.randomUUID()}.png`
            );

            try {
                await mkdir(path.dirname(artifactPath), { recursive: true });
                await writeFile(artifactPath, 'stale image');
                const begin = await store.beginRequest({
                    idempotencyKey: 'pg-purge-restore-file',
                    requestHash: 'pg-purge-restore-file-hash',
                    mode: 'generate',
                    requestJson: { prompt: 'pg purge restore file' },
                    leaseMs: 1000,
                    ttlSeconds: 1,
                    now: new Date('2026-05-12T00:00:00.000Z')
                });
                assert.equal(begin.type, 'acquired');
                if (begin.type !== 'acquired') throw new Error('expected acquired');

                await store.completeRequest({
                    requestId: begin.record.requestId,
                    response: {
                        request_id: begin.record.requestId,
                        idempotency_key: 'pg-purge-restore-file',
                        cached: false,
                        images: [],
                        created_at: '2026-05-12T00:00:00.500Z'
                    },
                    artifacts: [
                        buildArtifact({
                            id: 'pg-artifact-purge-restore-file',
                            requestId: begin.record.requestId,
                            filepath: artifactPath
                        })
                    ],
                    now: new Date('2026-05-12T00:00:00.500Z')
                });

                await admin.query(
                    `CREATE TABLE ${schema}.${quoteIdent('pg_purge_blockers_restore')} (
                    request_id TEXT NOT NULL REFERENCES ${schema}.${quoteIdent('agent_requests')}(request_id)
                )`
                );
                await admin.query(
                    `INSERT INTO ${schema}.${quoteIdent('pg_purge_blockers_restore')} (request_id) VALUES ($1)`,
                    [begin.record.requestId]
                );

                await assert.rejects(() => store.purgeExpiredRequests(new Date('2026-05-12T00:00:02.000Z')));
                await assert.doesNotReject(() => access(artifactPath));
                assert.ok(await store.getArtifact('pg-artifact-purge-restore-file'));
            } finally {
                await rm(path.dirname(artifactPath), { recursive: true, force: true });
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('stores and reads image share metadata', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup } = await createLivePostgresStore();

            try {
                await store.createImageShareRecord({
                    token: 'a'.repeat(24),
                    sourceFilename: 'source.png',
                    contentFilename: 'a'.repeat(24) + '.png',
                    mimeType: 'image/png',
                    sizeBytes: 12,
                    createdAt: '2026-05-14T08:00:00.000Z',
                    accessCodeRequired: true,
                    expiresAt: '2026-05-14T09:00:00.000Z',
                    accessCodeSalt: 'salt',
                    accessCodeHash: 'hash'
                });

                const record = await store.readImageShareRecord('a'.repeat(24));
                assert.ok(record);
                assert.equal(record.sourceFilename, 'source.png');
                assert.equal(record.accessCodeRequired, true);
                assert.equal(record.expiresAt, '2026-05-14T09:00:00.000Z');
            } finally {
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('rejects invalid protected image share metadata at the schema boundary', async () => {
            assert.ok(livePostgresUrl);
            const { admin, pool, cleanup, schema } = await createLivePostgresStore();

            try {
                await assert.rejects(
                    () =>
                        admin.query(
                            `INSERT INTO ${schema}.image_shares
                            (token, source_filename, content_filename, mime_type, size_bytes, created_at, access_code_required)
                         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                            [
                                'f'.repeat(24),
                                'source.png',
                                `${'f'.repeat(24)}.png`,
                                'image/png',
                                12,
                                '2026-05-14T08:00:00.000Z',
                                true
                            ]
                        ),
                    /check/i
                );
            } finally {
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('rejects applied migration checksum drift', async () => {
            assert.ok(livePostgresUrl);
            const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
            const schema = quoteIdent(schemaName);
            const pool = new Pool({ connectionString: livePostgresUrl });
            const admin = await pool.connect();
            const connectionString = `${livePostgresUrl}${livePostgresUrl.includes('?') ? '&' : '?'}options=-c%20search_path%3D${schemaName}`;
            const store = new PostgresAgentStateStore(connectionString);

            try {
                await admin.query(`CREATE SCHEMA ${schema}`);
                await admin.query(`CREATE TABLE ${schema}.state_schema_migrations (
                id TEXT PRIMARY KEY,
                checksum TEXT NOT NULL,
                applied_at TIMESTAMPTZ NOT NULL
            )`);
                await admin.query(
                    `INSERT INTO ${schema}.state_schema_migrations (id, checksum, applied_at) VALUES ($1, $2, $3)`,
                    ['001_agent_state_core', 'bad-checksum', '2026-05-14T08:00:00.000Z']
                );

                await assert.rejects(() => store.init(), /checksum/);
            } finally {
                await store.close().catch(() => {});
                await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
                admin.release();
                await pool.end();
            }
        });

        it('rejects attempts to rewrite an existing artifact id with different metadata', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup } = await createLivePostgresStore();

            try {
                const beginA = await store.beginRequest({
                    idempotencyKey: 'pg-stable-artifact-a',
                    requestHash: 'pg-stable-artifact-a-hash',
                    mode: 'generate',
                    requestJson: { prompt: 'pg stable artifact a' },
                    leaseMs: 1000,
                    ttlSeconds: 60
                });
                const beginB = await store.beginRequest({
                    idempotencyKey: 'pg-stable-artifact-b',
                    requestHash: 'pg-stable-artifact-b-hash',
                    mode: 'generate',
                    requestJson: { prompt: 'pg stable artifact b' },
                    leaseMs: 1000,
                    ttlSeconds: 60
                });
                assert.equal(beginA.type, 'acquired');
                assert.equal(beginB.type, 'acquired');
                if (beginA.type !== 'acquired' || beginB.type !== 'acquired') throw new Error('expected acquired');
                const first = buildArtifact({
                    id: 'pg-artifact-stable',
                    requestId: beginA.record.requestId,
                    filepath: path.join(process.cwd(), 'generated-images', 'pg-artifact-stable-a.png')
                });
                const rewritten = {
                    ...buildArtifact({
                        id: 'pg-artifact-stable',
                        requestId: beginB.record.requestId,
                        filepath: path.join(process.cwd(), 'generated-images', 'pg-artifact-stable-b.png')
                    }),
                    filename: 'pg-artifact-stable-b.png'
                };

                await store.saveArtifacts([first]);
                await assert.rejects(() => store.saveArtifacts([rewritten]), /artifact metadata conflict/);

                assert.deepEqual(await store.getArtifact('pg-artifact-stable'), first);
            } finally {
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('deletes expired image share records and lists active share records', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup } = await createLivePostgresStore();

            try {
                await store.createImageShareRecord({
                    token: 'd'.repeat(24),
                    sourceFilename: 'expired.png',
                    contentFilename: `${'d'.repeat(24)}.png`,
                    mimeType: 'image/png',
                    sizeBytes: 12,
                    createdAt: '2026-05-14T08:00:00.000Z',
                    accessCodeRequired: false,
                    expiresAt: '2026-05-14T09:00:00.000Z'
                });
                await store.createImageShareRecord({
                    token: 'e'.repeat(24),
                    sourceFilename: 'active.png',
                    contentFilename: `${'e'.repeat(24)}.png`,
                    mimeType: 'image/png',
                    sizeBytes: 12,
                    createdAt: '2026-05-14T08:00:00.000Z',
                    accessCodeRequired: false,
                    expiresAt: '2026-05-14T10:00:00.000Z'
                });

                const expired = await store.deleteExpiredImageShareRecords('2026-05-14T09:00:01.000Z');
                const active = await store.listImageShareRecords();

                assert.deepEqual(
                    expired.map((record) => record.token),
                    ['d'.repeat(24)]
                );
                assert.equal(
                    active.some((record) => record.token === 'e'.repeat(24)),
                    true
                );
            } finally {
                await cleanup();
                admin.release();
                await pool.end();
            }
        });

        it('records schema migrations and keeps repeated init idempotent', async () => {
            assert.ok(livePostgresUrl);
            const { store, admin, pool, cleanup, schema } = await createLivePostgresStore();

            try {
                await store.init();
                const result = await admin.query(`SELECT id FROM ${schema}.state_schema_migrations ORDER BY id ASC`);
                assert.deepEqual(
                    result.rows.map((row: { id: string }) => row.id),
                    [
                        '001_agent_state_core',
                        '002_image_shares',
                        '003_result_feedback',
                        '004_agent_request_lease_owner',
                        '005_listing_indexes'
                    ]
                );
            } finally {
                await cleanup();
                admin.release();
                await pool.end();
            }
        });
    }
);

async function createLivePostgresStore() {
    assert.ok(livePostgresUrl);
    const schemaName = `agent_pg_${crypto.randomUUID().replaceAll('-', '')}`;
    const schema = quoteIdent(schemaName);
    const pool = new Pool({ connectionString: livePostgresUrl });
    const admin = await pool.connect();
    const connectionString = `${livePostgresUrl}${livePostgresUrl.includes('?') ? '&' : '?'}options=-c%20search_path%3D${schemaName}`;
    const store = new PostgresAgentStateStore(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    await store.init();
    return {
        store,
        admin,
        pool,
        schema,
        async cleanup() {
            await store.close();
            await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        }
    };
}

function buildArtifact(input: { id: string; requestId: string; filepath: string }) {
    return {
        id: input.id,
        requestId: input.requestId,
        filename: `${input.id}.png`,
        filepath: input.filepath,
        contentUrl: `/api/agent/artifacts/${input.id}/content`,
        metadataUrl: `/api/agent/artifacts/${input.id}`,
        outputFormat: 'png',
        mimeType: 'image/png',
        sizeBytes: 10,
        width: 1,
        height: 1,
        model: 'gpt-image-2',
        promptHash: 'hash',
        createdAt: '2026-05-12T00:00:00.500Z'
    };
}

function quoteIdent(value: string): string {
    if (!/^[a-z_][a-z0-9_]*$/.test(value)) {
        throw new Error('invalid identifier');
    }
    return `"${value}"`;
}

async function insertExpiredRunningRequest(client: { query: Pool['query'] }, suffix: string): Promise<void> {
    await client.query(
        `INSERT INTO agent_requests
            (request_id, idempotency_key, request_hash, mode, status, request_json, locked_until, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, 'generate', 'running', $4, $5, $6, $7, $8)`,
        [
            crypto.randomUUID(),
            `idem-${suffix}`,
            `hash-${suffix}`,
            { prompt: suffix },
            '2026-05-12T00:00:01.000Z',
            '2026-05-12T00:00:00.000Z',
            '2026-05-12T00:00:00.000Z',
            '2026-05-13T00:00:00.000Z'
        ]
    );
}

function selectExpiredForRecovery(client: { query: Pool['query'] }) {
    return client.query(
        "SELECT request_id FROM agent_requests WHERE status = 'running' AND locked_until IS NOT NULL AND locked_until < $1 FOR UPDATE SKIP LOCKED",
        ['2026-05-12T00:00:02.000Z']
    );
}

async function rollbackIfOpen(client: { query: Pool['query'] }): Promise<void> {
    try {
        await client.query('ROLLBACK');
    } catch {
        // The cleanup path must not hide the original test failure.
    }
}
