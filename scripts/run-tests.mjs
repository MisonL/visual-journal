#!/usr/bin/env node
import { createSignalForwarder } from './child-signal-forwarder.mjs';
import { isMainModule } from './command-center-utils.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_TEST_TIMEOUT_MS = 60_000;
export const DEFAULT_TEST_CONCURRENCY = 2;

export function buildTestEnvironment(baseEnvironment = process.env) {
    const environment = {
        ...baseEnvironment,
        NODE_ENV: 'test',
        APP_LOG_TEST_CONSOLE_MIRROR: 'false'
    };
    // Transport opt-ins describe the deployment network, not the deterministic
    // unit-test process. Keep host TUN/fake-DNS settings from changing the
    // default test contract; individual tests can still opt in explicitly.
    delete environment.OPENAI_TUN_MODE;
    // 限流对一个进程内跑几十上百个请求的测试没有意义，而且会掩盖真正的失败。
    // 默认放到很高；限流自己的测试用环境变量把额度压回来。
    environment.VJ_RATE_LIMIT_MAX = environment.VJ_RATE_LIMIT_MAX ?? '1000000';
    // 上游「任务已受理」的默认重试等待是 5 秒，路由级测试走真实链路无法注入
    // sleep；压到 50ms，重试语义（次数、幂等键复用）的断言不受影响。
    environment.IMAGE_ACCEPTED_TASK_RETRY_DELAY_MS = environment.IMAGE_ACCEPTED_TASK_RETRY_DELAY_MS ?? '50';
    delete environment.VJ_RATE_LIMIT_DISABLED;
    delete environment.OPENAI_ALLOW_SYNTHETIC_DNS_IPS;
    return environment;
}

// 注意：packages/dsh-plugin 的测试不在全量扫描范围内——它是独立发布的 DSH
// 插件包，lib 依赖宿主提供的 @deepseek-ai/* peer 依赖，根 `npm ci` 装不出来。
// 需要时在 packages/dsh-plugin 目录里装好依赖后跑它自己的 `npm test`。
function collectTestFiles(root, directory, suffixes, files) {
    const currentDirectory = path.join(root, directory);
    for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
        const entryPath = path.join(currentDirectory, entry.name);
        if (entry.isDirectory()) {
            collectTestFiles(root, path.join(directory, entry.name), suffixes, files);
            continue;
        }
        if (entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))) {
            files.push(path.relative(root, entryPath));
        }
    }
}

function validateTestScope(scope) {
    if (scope !== 'all' && scope !== 'scripts') {
        throw new Error(`未知测试范围：${scope}`);
    }
}

export function findTestFiles(root = process.cwd(), scope = 'all') {
    validateTestScope(scope);
    const files = [];
    if (scope === 'all') {
        collectTestFiles(root, 'src', ['.test.ts', '.test.tsx'], files);
    }
    collectTestFiles(root, 'scripts', ['.test.mjs'], files);
    return files.sort();
}

function hasExplicitTestFile(nodeArguments) {
    return nodeArguments.some(
        (argument) => !argument.startsWith('-') && /\.test\.(?:[cm]?[jt]s|[jt]sx)$/.test(argument)
    );
}

function hasTestConcurrencyArgument(nodeArguments) {
    return nodeArguments.some(
        (argument) => argument === '--test-concurrency' || argument.startsWith('--test-concurrency=')
    );
}

function hasTestTimeoutArgument(nodeArguments) {
    return nodeArguments.some((argument) => argument === '--test-timeout' || argument.startsWith('--test-timeout='));
}

export function parseTestRunnerArguments(arguments_) {
    const nodeArguments = [...arguments_];
    const scope = nodeArguments[0] === 'scripts' ? nodeArguments.shift() : 'all';
    return { scope, nodeArguments };
}

export function selectTestFiles(root, scope, nodeArguments) {
    return hasExplicitTestFile(nodeArguments) ? [] : findTestFiles(root, scope);
}

// 单测默认 60s：本地空闲时足够，但整套 240+ 文件在繁忙机器上并发跑时，
// smoke 类用例会因排队而误伤。用 VJ_TEST_TIMEOUT_MS 显式放宽，默认行为不变。
export function resolveTestTimeoutMs(environment = process.env) {
    const raw = environment.VJ_TEST_TIMEOUT_MS;
    if (raw === undefined || String(raw).trim() === '') return DEFAULT_TEST_TIMEOUT_MS;
    const parsed = Number(String(raw).trim());
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`VJ_TEST_TIMEOUT_MS 必须是正整数，当前为 ${raw}`);
    }
    return parsed;
}

/**
 * 全量门禁里最慢的一步是测试，而并发度原先硬编码为 2。
 * 这里按 CPU 数放宽默认值，同时保留 VJ_TEST_CONCURRENCY 让慢机器或
 * 依赖端口/时序的排查场景能退回串行。
 *
 * 上限按实测收敛：并发 8 时路由测试 12 个用例撞 60s/120s 超时（单独跑
 * route.test.ts 是 26/26、该用例 1.26s 通过）——这批用例会起本地假上游并
 * spawn 子进程，并发一高就互相抢 CPU 和端口。并发 4 后来也出现同类抖动
 * （心跳计时断言恰好 1 次、上游全链路 97s 超时、批量并发窗口超时，均单独
 * 重跑即绿），2026-12-14 收紧到 2：计时敏感用例只有在不与其他文件抢 CPU
 * 时才能保证时序断言；需要更快的本地循环用 VJ_TEST_CONCURRENCY 调回。
 */
export function resolveTestConcurrency(environment = process.env) {
    const raw = environment.VJ_TEST_CONCURRENCY;
    if (raw !== undefined && String(raw).trim() !== '') {
        const parsed = Number(String(raw).trim());
        if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(`VJ_TEST_CONCURRENCY 必须是正整数，当前为 ${raw}`);
        }
        return parsed;
    }
    // 计时敏感用例只在低并发下稳定（见上方注释），机器再大也不自动放宽。
    return DEFAULT_TEST_CONCURRENCY;
}

export function buildTestArguments(
    supportsTestConcurrency,
    testFiles = findTestFiles(),
    nodeArguments = [],
    supportsTestTimeout = false,
    timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
    concurrency = DEFAULT_TEST_CONCURRENCY
) {
    const defaultConcurrency =
        supportsTestConcurrency && !hasTestConcurrencyArgument(nodeArguments)
            ? [`--test-concurrency=${concurrency}`]
            : [];
    const defaultTimeout =
        supportsTestTimeout && !hasTestTimeoutArgument(nodeArguments) ? [`--test-timeout=${timeoutMs}`] : [];
    return ['--test', ...defaultConcurrency, ...defaultTimeout, '--import', 'tsx', ...nodeArguments, ...testFiles];
}

function detectNodeOptionSupport(option) {
    // 探测在 npm test 的最前面，一旦挂住整个测试门就静默卡死；node 被 volta/nvm 之类
    // 包装层接管时最容易发生。给足超时，并把 stderr 摘要带进异常，否则报错里没有原因。
    const result = spawnSync(process.execPath, [option, '--help'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        killSignal: 'SIGKILL'
    });
    if (result.error) {
        throw new Error(`Node 参数能力探测失败（${option}）：${result.error.code || result.error.message}`);
    }
    if (result.status === 0) return true;
    if (result.status === 9) return false;
    const hint = [result.stdout, result.stderr].filter(Boolean).join('\n').trim().split('\n').slice(0, 3).join(' | ');
    throw new Error(
        `Node 参数能力探测失败（${option}），退出码 ${result.status ?? 'unknown'}${hint ? `：${hint.slice(0, 200)}` : ''}`
    );
}

export function detectTestConcurrencySupport() {
    return detectNodeOptionSupport('--test-concurrency=1');
}

export function detectTestTimeoutSupport() {
    return detectNodeOptionSupport('--test-timeout=1');
}

export function runTests(scope = 'all', nodeArguments = []) {
    const supportsTestConcurrency = detectTestConcurrencySupport();
    const supportsTestTimeout = detectTestTimeoutSupport();
    const testFiles = selectTestFiles(process.cwd(), scope, nodeArguments);
    if (testFiles.length === 0 && !hasExplicitTestFile(nodeArguments)) throw new Error('未找到测试文件。');
    if (!supportsTestConcurrency && !hasTestConcurrencyArgument(nodeArguments)) {
        console.error(`[test] Node ${process.version} 不支持 --test-concurrency，使用运行时默认并发。`);
    }

    const concurrency = resolveTestConcurrency();
    console.error(`[test] 并发度 ${concurrency}（可用 VJ_TEST_CONCURRENCY 覆盖）`);

    return spawn(
        process.execPath,
        buildTestArguments(
            supportsTestConcurrency,
            testFiles,
            nodeArguments,
            supportsTestTimeout,
            resolveTestTimeoutMs(),
            concurrency
        ),
        {
            stdio: 'inherit',
            env: buildTestEnvironment()
        }
    );
}

export const DEFAULT_STOP_GRACE_MS = 10_000;

/**
 * 把 runner 的停机接到子进程上：定向 kill 掉 runner 时，`node --test` 会被过继给 PID 1
 * 继续跑完整个测试集（占 CPU、占临时目录），退出状态也丢了。
 */
export function attachChildTermination(child, { forwarder, target = process, graceMs = DEFAULT_STOP_GRACE_MS } = {}) {
    const stopper = forwarder ?? createSignalForwarder(target, { graceMs });
    stopper.track(child);
    child.once('error', (error) => {
        console.error(`[test] 无法启动测试：${error.message}`);
        child.kill('SIGKILL');
        target.exitCode = 1;
    });
    child.once('exit', (code, signal) => {
        if (signal) {
            stopper.exitBySignal(signal);
            return;
        }
        target.exitCode = code ?? 1;
    });
    return stopper;
}

function main() {
    let child;
    try {
        const { scope, nodeArguments } = parseTestRunnerArguments(process.argv.slice(2));
        child = runTests(scope, nodeArguments);
    } catch (error) {
        console.error(`[test] 无法启动测试：${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        return;
    }

    // 用自己的监听接管停机：只摘我们自己那两个（见 createSignalForwarder），
    // 退出状态仍按子进程的结果原样交回去。
    const forwarder = createSignalForwarder();
    attachChildTermination(child, { forwarder, target: process });
}

if (isMainModule(import.meta.url, process.argv[1])) {
    main();
}
