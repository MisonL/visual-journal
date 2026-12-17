#!/usr/bin/env node
import nextEnv from '@next/env';
import { spawn } from 'node:child_process';
import { cp, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { loadEnvConfig } = nextEnv;

async function exists(filepath) {
    try {
        await stat(filepath);
        return true;
    } catch {
        return false;
    }
}

async function copyIfPresent(source, destination) {
    if (!(await exists(source))) return;
    // 每次启动都整棵拷贝（next-server 84MB/74 文件 ~6s）会把冷启动拖到 15 秒；
    // 源目录的 mtime 没变且目标已存在时跳过，只做增量判断。
    const sourceStat = await stat(source).catch(() => null);
    const destinationStat = await stat(destination).catch(() => null);
    if (sourceStat && destinationStat && destinationStat.mtimeMs >= sourceStat.mtimeMs) return;
    await cp(source, destination, { recursive: true, force: true });
    await utimes(destination, sourceStat?.atime ?? new Date(), sourceStat?.mtime ?? new Date()).catch(() => {});
}

/** 端到端测试要自己掌控上游，不能被仓库里的 .env.local 顶掉。 */
export const SKIP_ENV_FILES_ENV = 'START_STANDALONE_SKIP_ENV_FILES';

export function loadStandaloneEnvironment(root = process.cwd(), env = process.env) {
    if (env[SKIP_ENV_FILES_ENV] === '1') return;
    return loadEnvConfig(root, false);
}

export async function startStandalone(root = process.cwd()) {
    const standaloneDir = path.join(root, '.next', 'standalone');
    const serverPath = path.join(standaloneDir, 'server.js');

    if (!(await exists(serverPath))) {
        throw new Error('未找到 standalone 构建产物。请先运行 npm run build，再运行 npm run start。');
    }

    loadStandaloneEnvironment(root);

    await copyIfPresent(path.join(root, 'public'), path.join(standaloneDir, 'public'));
    await copyIfPresent(path.join(root, '.next', 'static'), path.join(standaloneDir, '.next', 'static'));
    await copyIfPresent(
        path.join(root, 'node_modules', 'next', 'dist', 'compiled', 'next-server'),
        path.join(standaloneDir, 'node_modules', 'next', 'dist', 'compiled', 'next-server')
    );

    return spawn(process.execPath, [serverPath], {
        stdio: 'inherit',
        env: {
            ...process.env,
            WORKBENCH_ROOT: process.env.WORKBENCH_ROOT || root,
            IMAGE_OUTPUT_DIR: process.env.IMAGE_OUTPUT_DIR || 'generated-images',
            AGENT_SQLITE_PATH:
                process.env.AGENT_SQLITE_PATH || path.join(root, 'generated-images', '.agent-state', 'agent.sqlite'),
            PORT: process.env.PORT || '4783',
            HOSTNAME: resolveBindHost(process.env)
        }
    });
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHost(value) {
    const host = value?.trim().toLowerCase();
    return Boolean(host) && (LOOPBACK_HOSTS.has(host) || /^127\./.test(host));
}

/**
 * 默认只绑回环：以前默认 0.0.0.0，局域网里任何人都能匿名用掉服务端配置的 key，
 * 而 Docker 那条路径已经有「非回环必须设访问码」的断言，这里补齐。
 */
export function resolveBindHost(env = process.env) {
    const requested = env.HOSTNAME?.trim() || '127.0.0.1';
    if (!isLoopbackHost(requested) && !env.APP_PASSWORD?.trim()) {
        throw new Error(
            `拒绝以非回环地址 ${requested} 启动：请先设置 APP_PASSWORD，或保持 HOSTNAME=127.0.0.1。`
        );
    }
    return requested;
}

async function main() {
    let child;
    try {
        child = await startStandalone();
    } catch (error) {
        console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }

    // 把终止信号转给 next-server：否则包装进程一退，子进程会被过继给 PID 1
    // 继续占着端口（systemd / 容器会以为服务已停，重启时端口冲突或旧代码继续接流量）。
    const forwardSignal = (signal) => {
        if (!child.killed) child.kill(signal);
    };
    process.on('SIGTERM', () => forwardSignal('SIGTERM'));
    process.on('SIGINT', () => forwardSignal('SIGINT'));

    child.on('exit', (code, signal) => {
        if (signal) {
            process.kill(process.pid, signal);
            return;
        }
        process.exit(code ?? 0);
    });
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    await main();
}
