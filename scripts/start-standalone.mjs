#!/usr/bin/env node
import nextEnv from '@next/env';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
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
// 指纹要覆盖每个文件的路径 / 大小 / mtime，文件太多时扫描本身就成了启动开销；
// 达到上限（或某个子目录读不了）就放弃快路径、每次整棵重拷（正确性优先，快路径只是省时间）。
const SYNC_SCAN_LIMIT = 5000;

/**
 * 源目录指纹：相对路径 + 大小 + mtime 的摘要。
 *
 * 记进哨兵、跟「上一次拷完时的源」比，而不是跟目标当前的 mtime 比：目标 mtime 是拷贝时刻，
 * 源里出现未来时间（还原备份、构建机时钟超前）或 rsync -a 保留旧时间，都会让「比 mtime」失真。
 * 只数文件个数也不行：源里改个名个数不变，目标就永远缺新文件名、还留着旧的。
 * 已知边界：指纹是元数据摘要，不做内容哈希 —— 路径 / 大小 / mtime 三者都不变的原地改写
 * （`rsync --checksum -t`、备份还原）判不出来；要覆盖它就得每轮启动读回整棵树，
 * 而省掉的正是这份读盘开销。删掉 `.next/standalone` 或重跑 `npm run build` 一定能纠回来。
 */
async function sourceFingerprint(root) {
    const lines = [];
    const pending = [{ dir: root, prefix: '' }];
    while (pending.length > 0) {
        const { dir, prefix } = pending.pop();
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            return null;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                pending.push({ dir: full, prefix: relative });
                continue;
            }
            if (lines.length >= SYNC_SCAN_LIMIT) return null;
            // 用 lstat：指向目录的符号链接走的是「拷链接本身」这条路（cp 默认不解引用），
            // 按链接记账才不会把链接目标的内容变化误当成没变。
            const info = await lstat(full).catch(() => null);
            if (!info) continue;
            lines.push(`${relative}\t${info.size}\t${Math.round(info.mtimeMs)}\t${entry.isSymbolicLink() ? 'l' : 'f'}`);
        }
    }
    lines.sort();
    return createHash('sha256').update(lines.join('\n')).digest('hex');
}

async function readStamp(stamp) {
    return readFile(stamp, 'utf8').catch(() => null);
}

function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM 说明进程在、只是不归我们碰；ESRCH 才是真没了。
        return error?.code === 'EPERM';
    }
}

async function isRealDirectory(target) {
    // 用 lstat：指向目录的符号链接不算「目标已经在位」，否则快路径会跳过、把链接留着，
    // 而慢路径会把链接换成真目录，两条路的结论就不一致了。
    const info = await lstat(target).catch(() => null);
    return Boolean(info?.isDirectory());
}

/** 收掉崩溃 / 并发启动留下的临时目录，但绝不碰还活着的进程正在用的那一份。 */
async function sweepLeftovers(destination) {
    const parent = path.dirname(destination);
    const base = path.basename(destination);
    let entries;
    try {
        entries = await readdir(parent);
    } catch {
        return;
    }
    for (const name of entries) {
        if (!name.startsWith(`${base}.copying-`) && !name.startsWith(`${base}.old-`)) continue;
        const owner = Number(name.slice(name.lastIndexOf('-') + 1));
        if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && isPidAlive(owner)) continue;
        await rm(path.join(parent, name), { recursive: true, force: true }).catch(() => {});
    }
}

export async function copyIfPresent(source, destination) {
    if (!(await exists(source))) return;
    // 每次启动都整棵拷贝（next-server 84MB/74 文件 ~6s）会把冷启动拖到 15 秒，所以只在
    // 「源跟上一次拷完时完全一样」时跳过。
    const stamp = `${destination}${SYNC_STAMP_SUFFIX}`;
    const fingerprint = await sourceFingerprint(source);
    // 残骸清扫必须在快路径之前：源没变时每次启动都走快路径，放在后面就永远扫不到，
    // 一份几十 MB 的 .old-* / .copying-* 会一直躺在产物树里。
    await sweepLeftovers(destination);
    if (fingerprint && (await readStamp(stamp)) === fingerprint && (await isRealDirectory(destination))) return;
    // 先撤销「已同步」凭证再动手：拷贝失败或被信号打断时，下一次必须重拷，
    // 不能靠上一轮留下的哨兵走快路径，把那半份结果一直供下去。
    await rm(stamp, { force: true });
    // 每个进程一份临时目录：并发启动（e2e 用 freePort 起第二个实例、或两个终端同时
    // npm run start）共用同一路径时，一方会删掉另一方正在写的半成品，甚至把对方已经
    // 装好的目标树整棵 rm 掉，服务起来的 server.js 从此没有 public 与 static。
    const staging = `${destination}.copying-${process.pid}`;
    const retired = `${destination}.old-${process.pid}`;
    await rm(staging, { recursive: true, force: true });
    await mkdir(path.dirname(destination), { recursive: true });
    try {
        await cp(source, staging, { recursive: true, force: true, preserveTimestamps: true });
    } catch (error) {
        // 失败就把自己摊开的半成品收掉：目标还没被碰过，下次启动重拷即可。
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
    // 整体替换：先挪开旧树再改名进来，而不是先删再拷。中途崩溃最多留下一个 .old-*
    // （下次启动扫掉），不会出现「目标整棵没了」那种要重跑一次才能恢复的窗口。
    await rm(retired, { recursive: true, force: true });
    try {
        if (await isRealDirectory(destination)) {
            await rename(destination, retired);
        } else if (await lstat(destination).catch(() => null)) {
            // 目标是个符号链接或别的怪东西：摘掉链接本身，不写穿到它指向的位置。
            await rm(destination, { recursive: true, force: true });
        }
        await rename(staging, destination);
    } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        await rm(retired, { recursive: true, force: true }).catch(() => {});
        // 并发启动时另一个进程可能刚好把目标挪走（ENOENT）或已经换上了自己的镜像
        // （EEXIST / ENOTEMPTY）：那份树是完整的，这里不写哨兵、下次启动重拷即可。
        if (error?.code === 'ENOENT' || error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') return;
        throw error;
    }
    await rm(retired, { recursive: true, force: true }).catch(() => {});
    // 超大目录（指纹拿不到）不写哨兵：宁可每次重拷，也不留下「已经同步」的假凭证。
    if (fingerprint) await writeFile(stamp, fingerprint);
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
        throw new Error(`拒绝以非回环地址 ${requested} 启动：请先设置 APP_PASSWORD，或保持 HOSTNAME=127.0.0.1。`);
    }
    return requested;
}

const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * 终止信号编排。
 *
 * 把终止信号转给 next-server：否则包装进程一退，子进程会被过继给 PID 1 继续占着端口
 * （systemd / 容器会以为服务已停，重启时端口冲突或旧代码继续接流量）。
 * 监听在构造时就装好，必须赶在 spawn 之前：Node 在没有 JS 监听时按默认行为立刻终止进程，
 * 先 spawn 再装监听的话，中间那一拍收到的信号会让包装进程直接没了，留下子进程占端口。
 */
export function createSignalForwarder(target = process, options = {}) {
    const {
        graceMs = 10_000,
        schedule = (fn, ms) => setTimeout(fn, ms),
        cancel = (timer) => clearTimeout(timer)
    } = options;
    let child = null;
    let killTimer = null;
    let forwardedOnce = false;
    const handlers = new Map();

    // 按默认语义退出：只摘自己这一个监听（别人挂在同一信号上的留着）。但只要还有任何
    // 监听在，Node 就不会走默认处置，所以那时改成自己把退出状态补上（128 + 信号号，
    // 也就是 shell 约定的 143 / 130 / 129）。
    const exitBySignal = (signal) => {
        const own = handlers.get(signal);
        if (own) target.removeListener(signal, own);
        if (target.listenerCount(signal) > 0) {
            const number = os.constants.signals?.[signal];
            target.exit(number ? 128 + number : 1);
            return;
        }
        target.kill(target.pid, signal);
    };

    const stopGrace = () => {
        if (killTimer !== null) {
            cancel(killTimer);
            killTimer = null;
        }
    };
    const isChildAlive = () => child && child.exitCode === null && child.signalCode === null;

    const forwardSignal = (signal) => {
        if (!child) {
            // 子进程还没起来，没有要收尾的东西：直接按信号原样退出。
            exitBySignal(signal);
            return;
        }
        if (!isChildAlive()) return;
        if (forwardedOnce) {
            // 已经催过一次还不退：第二个终止信号不必再等宽限期。
            stopGrace();
            child.kill('SIGKILL');
            return;
        }
        forwardedOnce = true;
        child.kill(signal);
        // 子进程吞掉终止信号（卡在长连接上）时自己升级强杀：本机 npm run start
        // 常常没有 supervisor 兜底，不能一直干等把端口占着。
        killTimer = schedule(() => {
            killTimer = null;
            if (isChildAlive()) child.kill('SIGKILL');
        }, graceMs);
    };

    for (const signal of HANDLED_SIGNALS) {
        const handler = () => forwardSignal(signal);
        handlers.set(signal, handler);
        target.on(signal, handler);
    }
    return {
        track(spawned) {
            if (child) throw new Error('createSignalForwarder 只能接管一个子进程');
            child = spawned;
            spawned.once?.('exit', stopGrace);
            return spawned;
        },
        uninstall() {
            for (const [signal, handler] of handlers) target.removeListener(signal, handler);
        },
        exitBySignal
    };
}

async function main() {
    const forwarder = createSignalForwarder();

    const onChildExit = (code, signal) => {
        // 先摘掉自己的监听再原样抛回去：留着监听的话 Node 会把这个信号交给 forwardSignal，
        // 什么都不做 → 包装进程以 0 退出，systemd / docker / $? 看不到子进程是被信号杀掉的。
        if (signal) {
            forwarder.exitBySignal(signal);
            return;
        }
        forwarder.uninstall();
        process.exit(code ?? 0);
    };

    try {
        await startStandalone(process.cwd(), (spawned) => {
            // 一 spawn 就接管：转发要认得它，退出状态也得从这一刻起接得住。
            forwarder
                .track(spawned)
                .on('exit', onChildExit)
                .on('error', (error) => {
                    // spawn 失败（可执行文件被删等）只会以 error 事件报出来，
                    // 不接住就是一条未捕获异常堆栈。
                    console.error(`[ERROR] standalone 子进程异常：${error.message}`);
                    process.exit(1);
                });
        });
    } catch (error) {
        console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    await main();
}
