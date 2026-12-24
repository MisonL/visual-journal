#!/usr/bin/env node
import nextEnv from '@next/env';
import { spawn } from 'node:child_process';
import { cp, readdir, stat, writeFile } from 'node:fs/promises';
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

/** 同步完成哨兵的后缀，放在目标目录旁边（不进目标目录，免得被当成资源供出去）。 */
const SYNC_STAMP_SUFFIX = '.synced';
// 递归数文件已经够便宜（本仓库三棵源目录合计不到 100 个文件），但要给异常大的
// public 目录留个出口：超过上限就放弃判据、老老实实重拷，别把启动卡在扫描上。
const SYNC_SCAN_LIMIT = 20_000;

/** 目录指纹：文件数 + 最新 mtime；读不到（目录不存在或超过上限）返回 null。 */
async function treeSignature(root) {
    let files = 0;
    let newest = 0;
    const pending = [root];
    while (pending.length > 0) {
        const dir = pending.pop();
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            return null;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                pending.push(full);
                continue;
            }
            files += 1;
            if (files > SYNC_SCAN_LIMIT) return null;
            const mtimeMs = (await stat(full).catch(() => null))?.mtimeMs ?? 0;
            if (mtimeMs > newest) newest = mtimeMs;
        }
    }
    return { files, newest };
}

export async function copyIfPresent(source, destination) {
    if (!(await exists(source))) return;
    // 每次启动都整棵拷贝（next-server 84MB/74 文件 ~6s）会把冷启动拖到 15 秒，所以只在
    // 源确实没变时跳过。判据不能只看顶层目录 mtime：改一个已存在文件的内容不会动父目录
    // 的 mtime，旧资源会一路供下去；被信号打断留下的半棵树 mtime 反而比源新，会被误判成
    // 「已是最新」再也修不好。所以比文件数 + 最新 mtime，并且只认拷贝完成后写的哨兵。
    const signature = await treeSignature(source);
    const stamp = `${destination}${SYNC_STAMP_SUFFIX}`;
    if (signature) {
        const [destinationSignature, stampStat] = await Promise.all([
            treeSignature(destination),
            stat(stamp).catch(() => null)
        ]);
        if (
            stampStat &&
            destinationSignature &&
            destinationSignature.files === signature.files &&
            destinationSignature.newest >= signature.newest
        ) {
            return;
        }
    }
    await cp(source, destination, { recursive: true, force: true });
    // 哨兵必须在 cp 全部完成之后写：中断时它不存在，下一次启动就会重拷。
    await writeFile(stamp, '');
}

/** 端到端测试要自己掌控上游，不能被仓库里的 .env.local 顶掉。 */
export const SKIP_ENV_FILES_ENV = 'START_STANDALONE_SKIP_ENV_FILES';

export function loadStandaloneEnvironment(root = process.cwd(), env = process.env) {
    if (env[SKIP_ENV_FILES_ENV] === '1') return;
    return loadEnvConfig(root, false);
}

export async function startStandalone(root = process.cwd(), onChild) {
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

    const child = spawn(process.execPath, [serverPath], {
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
    // 一 spawn 就交出去：调用方的信号监听要在这一刻起认得这个子进程。
    onChild?.(child);
    return child;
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

const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT'];

/**
 * 终止信号编排。
 *
 * 把终止信号转给 next-server：否则包装进程一退，子进程会被过继给 PID 1 继续占着端口
 * （systemd / 容器会以为服务已停，重启时端口冲突或旧代码继续接流量）。
 * 监听在构造时就装好，必须赶在 spawn 之前：Node 在没有 JS 监听时按默认行为立刻终止进程，
 * 先 spawn 再装监听的话，中间那一拍收到的信号会让包装进程直接没了，留下子进程占端口。
 */
export function createSignalForwarder(target = process) {
    let child = null;
    const forwardSignal = (signal) => {
        if (!child) {
            // 子进程还没起来，没有要收尾的东西：恢复默认语义，按信号原样退出。
            target.removeAllListeners(signal);
            target.kill(target.pid, signal);
            return;
        }
        if (!child.killed) child.kill(signal);
    };
    for (const signal of HANDLED_SIGNALS) target.on(signal, () => forwardSignal(signal));
    return {
        track(spawned) {
            child = spawned;
            return spawned;
        }
    };
}

async function main() {
    const forwarder = createSignalForwarder();

    const onChildExit = (code, signal) => {
        if (signal) {
            // 先摘掉自己的监听再原样抛回去：留着监听的话 Node 会把这个信号交给
            // forwardSignal，而 child.killed 已经是 true，什么都不做 → 包装进程以 0 退出，
            // systemd / docker / $? 都看不到「子进程是被信号杀掉的」这件事。
            // 没有兜底超时是刻意的：子进程吞掉终止信号时，靠 supervisor 的
            // TimeoutStopSec / docker stop 宽限期发 SIGKILL 收尾。
            process.removeAllListeners(signal);
            process.kill(process.pid, signal);
            return;
        }
        process.exit(code ?? 0);
    };

    try {
        await startStandalone(process.cwd(), (spawned) => {
            // 一 spawn 就接管：转发要认得它，退出状态也得从这一刻起接得住。
            forwarder.track(spawned).on('exit', onChildExit);
        });
    } catch (error) {
        console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    await main();
}
