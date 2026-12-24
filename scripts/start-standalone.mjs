#!/usr/bin/env node
import { createSignalForwarder } from './child-signal-forwarder.mjs';
import nextEnv from '@next/env';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
/** 同一棵目标树的同步锁，也是哨兵式兄弟路径；靠「独占创建」把并发启动排成队。 */
const SYNC_LOCK_SUFFIX = '.syncing';
const SYNC_LOCK_WAIT_MS = 30_000;
/** 锁文件刚建好、属主还没写上内容时的宽限：这段时间不能把它当陈旧锁抢走。 */
const SYNC_LOCK_INIT_GRACE_MS = 15_000;
/** 连续接管这么多次还拿不到锁就放弃排队，退化成自己拷一份。 */
const SYNC_LOCK_TAKEOVER_LIMIT = 3;
// 指纹要覆盖每个文件的路径 / 大小 / mtime，文件太多时扫描本身就成了启动开销；
// 文件数或目录数超过上限（或某个子目录读不了）就放弃快路径、每次整棵重拷
// （正确性优先，快路径只是省时间）。
const SYNC_SCAN_LIMIT = 5000;

/**
 * 源目录指纹：相对路径 + 大小 + mtime 的摘要。
 *
 * 记进哨兵、跟「上一次拷完时的源」比，而不是跟目标当前的 mtime 比：目标 mtime 是拷贝时刻，
 * 源里出现未来时间（还原备份、构建机时钟超前）或 rsync -a 保留旧时间，都会让「比 mtime」失真。
 * 只数文件个数也不行：源里改个名个数不变，目标就永远缺新文件名、还留着旧的。
 * 已知边界：
 * - 指纹是元数据摘要，不做内容哈希 —— 路径 / 大小 / mtime 三者都不变的原地改写
 *   （`rsync --checksum -t`、备份还原）判不出来；要覆盖它就得每轮启动读回整棵树，
 *   而省掉的正是这份读盘开销。
 * - 快路径完全不校验目标内容：直接删掉目标子树里的文件、改目标里的文件都看不出来
 *   （整棵目录被删才看得见）。要强行对齐就连同旁边的 `.synced` 一起删，或重跑
 *   `npm run build`（prebuild 会清掉整棵 `.next/standalone`）。
 * - 指向目录的符号链接按链接本身记账，链接目标里的内容变化判不出来。
 */
async function sourceFingerprint(root) {
    const lines = [];
    let files = 0;
    let dirs = 0;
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
                // 目录本身也要记账：只增删一个空目录时，光记文件会让指纹不变，
                // 快路径跳过、慢路径却会把它拷出来，两条路产物不一致。
                // 但它不占文件名额：上限说的是「文件数」，几千文件 + 上百 chunk 目录
                // 不该因此退回每次整棵重拷。
                dirs += 1;
                if (dirs > SYNC_SCAN_LIMIT) return null;
                lines.push(`${relative}\t0\t0\td`);
                pending.push({ dir: full, prefix: relative });
                continue;
            }
            files += 1;
            if (files > SYNC_SCAN_LIMIT) return null;
            // 用 lstat：指向目录的符号链接走的是「拷链接本身」这条路（cp 默认不解引用），
            // 按链接记账才不会把链接目标的内容变化误当成没变。
            // 单个文件 stat 不到就只丢这一项（下一轮它又能 stat 到就会重拷），
            // 不像子目录读不了那样整棵退回。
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
        entries = await readdir(parent, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        const name = entry.name;
        const match = /^(.*)\.(copying|old)-(\d+)$/.exec(name);
        // 只收自己造得出来的形状：目录、后缀是纯数字 pid。名字像但后缀是「notes」这种
        // 手工留下的东西不能顺手 rm -rf，产物树里别人的东西不归这个脚本删。
        if (!match || match[1] !== base || !entry.isDirectory()) continue;
        const owner = Number(match[3]);
        if (owner !== process.pid && isPidAlive(owner)) continue;
        await rm(path.join(parent, name), { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * 抢 `${destination}.syncing`：'wx' 独占创建 + 一次性写入属主 pid。
 * 持锁进程崩了不能把启动卡死，所以属主已退出就接管；等不到锁就退回到自己拷一份
 * （至多慢一点，交换段自己会兜住竞态）。
 */
async function acquireSyncLock(lockPath, waitMs) {
    const deadline = Date.now() + Math.max(0, waitMs);
    let takeoverAttempts = 0;
    for (;;) {
        try {
            await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx' });
            return true;
        } catch (error) {
            // ENOENT / ENOTDIR：父目录被并发的 npm run build 整棵清掉了，补出来再试。
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                await mkdir(path.dirname(lockPath), { recursive: true }).catch(() => {});
            } else if (error?.code !== 'EEXIST') {
                throw error;
            }
        }
        if (await reclaimStaleLock(lockPath)) {
            // 接管是有次数的：一直「接管成功却拿不到锁」说明环境有问题（只读父目录、
            // 锁位被占成目录等），不能拿「等待封顶」当摆设地转下去。
            takeoverAttempts += 1;
            if (takeoverAttempts <= SYNC_LOCK_TAKEOVER_LIMIT) continue;
        }
        if (Date.now() >= deadline) return false;
        await delay(Math.min(100, Math.max(1, deadline - Date.now())));
    }
}

/** 挪走一把确认已经没人持有的锁；返回 true 表示该重试创建，false 表示继续等。 */
async function reclaimStaleLock(lockPath) {
    const observed = await stat(lockPath).catch(() => null);
    if (!observed) return true;
    let recorded;
    try {
        recorded = (await readFile(lockPath, 'utf8')).trim();
    } catch {
        // 读不出内容就判不了属主：等，别删——瞬时 EIO / EMFILE 不该把活锁抢走。
        return false;
    }
    const owner = Number(recorded);
    if (Number.isInteger(owner) && owner > 0) {
        if (isPidAlive(owner)) return false;
    } else if (Date.now() - observed.mtimeMs < SYNC_LOCK_INIT_GRACE_MS) {
        // 内容还没写上（或坏了）：先给持有者一个初始化宽限。抢一把刚建好的空锁，
        // 等于让两个进程同时进交换段。
        return false;
    }
    // 用 rename 挪走再删：只有真正把这一份移走的人才有资格删它；挪完核对 inode，
    // 免得把别人刚装上的新锁当成陈旧锁删掉。
    const rescue = `${lockPath}.stale-${process.pid}`;
    try {
        await rename(lockPath, rescue);
    } catch (error) {
        if (error?.code === 'ENOENT') return true;
        // 父目录不可写之类：删不掉就一直等下去没有意义，交给外层超时退化成自己拷。
        return false;
    }
    const moved = await stat(rescue).catch(() => null);
    if (!moved || moved.ino !== observed.ino) {
        await rename(rescue, lockPath).catch(() => {});
        return true;
    }
    await rm(rescue, { recursive: true, force: true }).catch(() => {});
    return true;
}

/** 只还自己拿的锁：万一锁被别人接管过，不能顺手把别人的删掉。 */
async function releaseSyncLock(lockPath) {
    const owner = (await readFile(lockPath, 'utf8').catch(() => '')).trim();
    if (owner === `${process.pid}`) await rm(lockPath, { force: true }).catch(() => {});
}

export async function copyIfPresent(source, destination, options = {}) {
    const { lockWaitMs = SYNC_LOCK_WAIT_MS } = options;
    if (!(await exists(source))) return;
    // 每次启动都整棵拷贝（next-server 84MB/74 文件 ~6s）会把冷启动拖到 15 秒，所以只在
    // 「源跟上一次拷完时完全一样」时跳过。
    const stamp = `${destination}${SYNC_STAMP_SUFFIX}`;
    const fingerprint = await sourceFingerprint(source);
    // 残骸清扫必须在快路径之前：源没变时每次启动都走快路径，放在后面就永远扫不到，
    // 一份几十 MB 的 .old-* / .copying-* 会一直躺在产物树里。
    await sweepLeftovers(destination);
    if (fingerprint && (await readStamp(stamp)) === fingerprint && (await isRealDirectory(destination))) return;
    // 先排队再动手：两个进程同时整棵替换同一棵树时，输的一方会撞在「目标刚被对方挪走」
    // 的窗口上。拿到锁后重看一遍哨兵——对方多半已经拷完，直接走快路径。
    const lockPath = `${destination}${SYNC_LOCK_SUFFIX}`;
    // 锁文件写在目标树旁边，父目录得先存在（首次启动时 .next/standalone 可能还没建好）。
    await mkdir(path.dirname(destination), { recursive: true });
    const held = await acquireSyncLock(lockPath, lockWaitMs);
    try {
        if (held && fingerprint && (await readStamp(stamp)) === fingerprint && (await isRealDirectory(destination)))
            return;
        await copyMirror(source, destination, stamp, fingerprint);
    } finally {
        if (held) await releaseSyncLock(lockPath);
    }
}

async function copyMirror(source, destination, stamp, fingerprint) {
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
    let movedAside = false;
    try {
        if (await isRealDirectory(destination)) {
            await rename(destination, retired);
            movedAside = true;
        } else if (await lstat(destination).catch(() => null)) {
            // 目标是个符号链接或别的怪东西：摘掉链接本身，不写穿到它指向的位置。
            await rm(destination, { recursive: true, force: true });
        }
        const stagedInfo = await lstat(staging);
        await rename(staging, destination);
        // 装好之后先确认这棵树还是自己刚推进去的那一份，再写哨兵：并发时对方可能已经
        // 换成它的镜像，那种情况下写自己的指纹就是给别人的树背书。
        const installed = await lstat(destination).catch(() => null);
        if (!installed || installed.ino !== stagedInfo.ino) return;
        // 超大目录（指纹拿不到）不写哨兵：宁可每次重拷，也不留下「已经同步」的假凭证。
        if (fingerprint) await writeFile(stamp, fingerprint);
    } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        const raced = error?.code === 'ENOENT' || error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY';
        if (raced) {
            // 抢锁超时（或锁被并发绕过）才会走到这里：对方可能正把它的树换进来，
            // 给它一点时间落地，别把「对方在换」误判成自己失败。
            for (let attempt = 0; attempt < 20 && !(await isRealDirectory(destination)); attempt += 1) {
                await delay(100);
            }
            await rm(retired, { recursive: true, force: true }).catch(() => {});
            if (await isRealDirectory(destination)) return;
        } else if (movedAside) {
            // 别的错误也不能把唯一完整的那份删掉：挪回去，让下一次启动重拷。
            await rename(retired, destination).catch(() => {});
        }
        throw error;
    }
    // 旧树留到最后清：它只是占地方，不该插在「装好新树」和「记下指纹」中间。
    await rm(retired, { recursive: true, force: true }).catch(() => {});
}

/** 端到端测试要自己掌控上游，不能被仓库里的 .env.local 顶掉。 */
export const SKIP_ENV_FILES_ENV = 'START_STANDALONE_SKIP_ENV_FILES';

export function loadStandaloneEnvironment(root = process.cwd(), env = process.env) {
    if (env[SKIP_ENV_FILES_ENV] === '1') return;
    return loadEnvConfig(root, false);
}

/**
 * 已安装的 next 版本与产出这份 standalone 产物的 next 版本是否不一致。
 * 拿不到任何一边就返回 null（无从判定，按原样同步）。
 */
export async function nextVersionMismatch(root = process.cwd()) {
    const installed = await readPackageVersion(path.join(root, 'node_modules', 'next', 'package.json'));
    const built = await readPackageVersion(
        path.join(root, '.next', 'standalone', 'node_modules', 'next', 'package.json')
    );
    if (!installed || !built || installed === built) return null;
    return { installed, built };
}

async function readPackageVersion(manifestPath) {
    const raw = await readFile(manifestPath, 'utf8').catch(() => null);
    if (raw === null) return '';
    try {
        return String(JSON.parse(raw).version || '');
    } catch {
        return '';
    }
}

export async function startStandalone(root = process.cwd(), onChild) {
    const standaloneDir = path.join(root, '.next', 'standalone');
    const serverPath = path.join(standaloneDir, 'server.js');

    if (!(await exists(serverPath))) {
        throw new Error('未找到 standalone 构建产物。请先运行 npm run build，再运行 npm run start。');
    }

    loadStandaloneEnvironment(root);

    // 依赖版本与构建产物对不上时，别把新版 next 的运行时盖进旧构建的产物树里：
    // 那会让 standalone 树半新半旧，请求期才炸，且现场很难归因到「没重跑 build」。
    const mismatch = await nextVersionMismatch(root);
    if (mismatch) {
        console.warn(
            `[warn] standalone 产物由 next ${mismatch.built} 构建，当前装的是 ${mismatch.installed}：` +
                '跳过运行时目录同步，请重跑 npm run build。'
        );
    }

    await copyIfPresent(path.join(root, 'public'), path.join(standaloneDir, 'public'));
    await copyIfPresent(path.join(root, '.next', 'static'), path.join(standaloneDir, '.next', 'static'));
    if (!mismatch) {
        await copyIfPresent(
            path.join(root, 'node_modules', 'next', 'dist', 'compiled', 'next-server'),
            path.join(standaloneDir, 'node_modules', 'next', 'dist', 'compiled', 'next-server')
        );
    }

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
                    // 不接住就是一条未捕获异常堆栈。已经起来过的子进程不能就这么留下。
                    console.error(`[ERROR] standalone 子进程异常：${error.message}`);
                    spawned.kill('SIGKILL');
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
