import { SqliteAgentStateStore } from './agent-state-sqlite';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

let tempDir = '';

beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-wal-'));
});

afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
});

describe('sqlite WAL hygiene', () => {
    it('truncates the write-ahead log on close', async () => {
        const dbPath = path.join(tempDir, 'agent.sqlite');
        const store = new SqliteAgentStateStore(dbPath);
        await store.init();
        await store.beginRequest({
            idempotencyKey: 'wal-probe-key',
            requestHash: 'hash',
            mode: 'generate',
            requestJson: { prompt: 'wal probe' },
            leaseMs: 30_000,
            ttlSeconds: 3_600
        });
        await store.close();

        const walSize = await stat(`${dbPath}-wal`).then(
            (info) => info.size,
            () => 0
        );
        // TRUNCATE 之后 WAL 应当归零或消失，不能再攒着几百 KB 的旧页。
        assert.equal(walSize, 0, `关闭后 WAL 仍有 ${walSize} 字节`);
    });
});
