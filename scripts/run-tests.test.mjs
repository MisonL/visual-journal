import { createSignalForwarder } from './child-signal-forwarder.mjs';
import {
    buildTestEnvironment,
    buildTestArguments,
    DEFAULT_TEST_CONCURRENCY,
    resolveTestConcurrency,
    DEFAULT_TEST_TIMEOUT_MS,
    findTestFiles,
    parseTestRunnerArguments,
    resolveTestTimeoutMs,
    selectTestFiles
} from './run-tests.mjs';
import { attachChildTermination } from './run-tests.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const testFiles = ['scripts/example.test.mjs', 'src/example.test.ts', 'src/example.test.tsx'];
const baseTestArguments = ['--test', '--import', 'tsx', ...testFiles];

describe('test runner shutdown', () => {
    function fakeTarget() {
        const target = new EventEmitter();
        target.pid = 4321;
        target.exitCode = undefined;
        target.kills = [];
        target.kill = (_pid, signal) => {
            target.kills.push(signal);
            return true;
        };
        return target;
    }

    it('停机信号转给测试子进程，退出状态按子进程结果交回去', () => {
        const target = fakeTarget();
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.kills = [];
        child.kill = (signal) => {
            child.kills.push(signal);
            return true;
        };

        attachChildTermination(child, { forwarder: createSignalForwarder(target), target });

        target.emit('SIGTERM');
        assert.deepEqual(child.kills, ['SIGTERM'], 'runner 自己退掉的话 node --test 会被过继给 PID 1 继续跑');

        // 子进程死于信号：runner 要把同款信号按默认处置抛回给自己，
        // 上层（npm / CI / $?）才看得见「测试进程是被信号杀掉的」。
        child.emit('exit', null, 'SIGTERM');
        assert.deepEqual(target.kills, ['SIGTERM'], '要按同款信号退出，而不是报成正常结束');
    });

    it('子进程正常退出时沿用它的退出码', () => {
        const target = fakeTarget();
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => true;

        attachChildTermination(child, { forwarder: createSignalForwarder(target), target });
        child.emit('exit', 3, null);

        assert.equal(target.exitCode, 3);
    });
});

describe('test runner arguments', () => {
    it('marks the standard suite as test-only and disables app-log console mirroring', () => {
        const environment = buildTestEnvironment({
            EXISTING_VALUE: 'kept',
            OPENAI_TUN_MODE: 'synthetic-dns',
            OPENAI_ALLOW_SYNTHETIC_DNS_IPS: 'true'
        });

        assert.equal(environment.EXISTING_VALUE, 'kept');
        assert.equal(environment.NODE_ENV, 'test');
        assert.equal(environment.APP_LOG_TEST_CONSOLE_MIRROR, 'false');
        assert.equal(environment.OPENAI_TUN_MODE, undefined);
        assert.equal(environment.OPENAI_ALLOW_SYNTHETIC_DNS_IPS, undefined);
    });

    it('limits concurrency and test duration when the current Node runtime supports both options', () => {
        assert.deepEqual(buildTestArguments(true, testFiles, [], true), [
            '--test',
            `--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`,
            `--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`,
            ...baseTestArguments.slice(1)
        ]);
    });

    it('keeps Node 20.10 compatible when the concurrency option is unavailable', () => {
        assert.deepEqual(buildTestArguments(false, testFiles), baseTestArguments);
    });

    it('forwards explicit test files and Node test options without adding the full suite', () => {
        const nodeArguments = ['--test-name-pattern=ShareDialog', 'src/components/share-dialog.test.tsx'];
        assert.deepEqual(parseTestRunnerArguments(nodeArguments), {
            scope: 'all',
            nodeArguments
        });
        assert.deepEqual(selectTestFiles(process.cwd(), 'all', nodeArguments), []);
        assert.deepEqual(buildTestArguments(true, [], nodeArguments, true), [
            '--test',
            `--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`,
            `--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`,
            '--import',
            'tsx',
            ...nodeArguments
        ]);
    });

    it('keeps the scripts scope while forwarding Node test options', () => {
        assert.deepEqual(
            parseTestRunnerArguments(['scripts', '--test-name-pattern=test runner', 'scripts/run-tests.test.mjs']),
            {
                scope: 'scripts',
                nodeArguments: ['--test-name-pattern=test runner', 'scripts/run-tests.test.mjs']
            }
        );
    });

    it('preserves an explicit Node test concurrency value', () => {
        assert.deepEqual(buildTestArguments(true, testFiles, ['--test-concurrency=1'], true), [
            '--test',
            `--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`,
            '--import',
            'tsx',
            '--test-concurrency=1',
            ...testFiles
        ]);
    });

    it('preserves an explicit Node test timeout value', () => {
        assert.deepEqual(buildTestArguments(true, testFiles, ['--test-timeout=120000'], true), [
            '--test',
            `--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`,
            '--import',
            'tsx',
            '--test-timeout=120000',
            ...testFiles
        ]);
    });

    it('finds supported test files without relying on Node test runner glob support', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-test-runner-'));
        try {
            await Promise.all([
                mkdir(path.join(root, 'src', 'nested'), { recursive: true }),
                mkdir(path.join(root, 'scripts'), { recursive: true })
            ]);
            await Promise.all([
                writeFile(path.join(root, 'src', 'unit.test.ts'), ''),
                writeFile(path.join(root, 'src', 'nested', 'component.test.tsx'), ''),
                writeFile(path.join(root, 'src', 'ignored.ts'), ''),
                writeFile(path.join(root, 'scripts', 'runner.test.mjs'), ''),
                writeFile(path.join(root, 'scripts', 'ignored.test.ts'), '')
            ]);

            assert.deepEqual(findTestFiles(root), [
                path.join('scripts', 'runner.test.mjs'),
                path.join('src', 'nested', 'component.test.tsx'),
                path.join('src', 'unit.test.ts')
            ]);
            assert.deepEqual(findTestFiles(root, 'scripts'), [path.join('scripts', 'runner.test.mjs')]);
            assert.deepEqual(selectTestFiles(root, 'all', ['--test-name-pattern=unit']), [
                path.join('scripts', 'runner.test.mjs'),
                path.join('src', 'nested', 'component.test.tsx'),
                path.join('src', 'unit.test.ts')
            ]);
            assert.throws(() => findTestFiles(root, 'unknown'), /未知测试范围：unknown/);
        } finally {
            await rm(root, { force: true, recursive: true });
        }
    });
});

describe('test runner timeout override', () => {
    it('keeps the default concurrency fixed and honours an override', () => {
        // 计时敏感用例不允许按 CPU 数自动放宽（见 run-tests.mjs 注释）。
        assert.equal(resolveTestConcurrency({}), DEFAULT_TEST_CONCURRENCY);
        assert.equal(resolveTestConcurrency({ VJ_TEST_CONCURRENCY: '5' }), 5);
        assert.equal(resolveTestConcurrency({ VJ_TEST_CONCURRENCY: '3' }, 16), 3);
        assert.throws(() => resolveTestConcurrency({ VJ_TEST_CONCURRENCY: '0' }, 16), /VJ_TEST_CONCURRENCY/);
        assert.throws(() => resolveTestConcurrency({ VJ_TEST_CONCURRENCY: 'many' }, 16), /VJ_TEST_CONCURRENCY/);
    });

    it('defaults to the built-in timeout when VJ_TEST_TIMEOUT_MS is absent', () => {
        assert.equal(resolveTestTimeoutMs({}), DEFAULT_TEST_TIMEOUT_MS);
        assert.equal(resolveTestTimeoutMs({ VJ_TEST_TIMEOUT_MS: '  ' }), DEFAULT_TEST_TIMEOUT_MS);
    });

    it('accepts a positive integer override', () => {
        assert.equal(resolveTestTimeoutMs({ VJ_TEST_TIMEOUT_MS: '180000' }), 180000);
        assert.deepEqual(buildTestArguments(true, ['a.test.ts'], [], true, 180000), [
            '--test',
            `--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`,
            '--test-timeout=180000',
            '--import',
            'tsx',
            'a.test.ts'
        ]);
    });

    it('rejects a non-numeric override instead of silently falling back', () => {
        assert.throws(() => resolveTestTimeoutMs({ VJ_TEST_TIMEOUT_MS: 'soon' }), /VJ_TEST_TIMEOUT_MS/);
        assert.throws(() => resolveTestTimeoutMs({ VJ_TEST_TIMEOUT_MS: '0' }), /VJ_TEST_TIMEOUT_MS/);
        assert.throws(() => resolveTestTimeoutMs({ VJ_TEST_TIMEOUT_MS: '-5' }), /VJ_TEST_TIMEOUT_MS/);
    });
});
