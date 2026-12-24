#!/usr/bin/env node
import { createSignalForwarder } from './child-signal-forwarder.mjs';
import { isMainModule } from './command-center-utils.mjs';
import nextEnv from '@next/env';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmod,
    cp,
    link,
    lstat,
    mkdir,
    readdir,
    readFile,
    rename,
    rm,
    stat,
    unlink,
    writeFile
} from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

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
/**
 * 最多给「真正挪走过锁」的尝试留几次，超过就不再走 delay(0) 快路；
 * 循环本身仍由 waitMs 换算的轮数封顶，拿不到锁最终退成自己拷一份。
 */
const SYNC_LOCK_TAKEOVER_LIMIT = 3;
/** 等锁的轮询间隔；总预算换算成轮次，避免依赖墙上时钟。单轮的 I/O 时长不在这份预算里。 */
const SYNC_LOCK_POLL_MS = 100;
/** 只给测试核对预算轮数用，生产不读。 */
export const SYNC_LOCK_POLL_MS_FOR_TESTS = SYNC_LOCK_POLL_MS;
// 指纹要覆盖每个文件的路径 / 大小 / mtime，文件太多时扫描本身就成了启动开销；
// 文件数或目录数超过上限（或某个子目录读不了）就放弃快路径、每次整棵重拷
// （正确性优先，快路径只是省时间）。
const SYNC_SCAN_LIMIT = 5000;
/** 残骸回收的年龄上限：没有账本可查、又放了一天的 `*.old-<数字>` 更可能是人自己放的。 */
const SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * 交换账本：记下「这个临时目录 / 旧树是同步过程自己挪出去的」。残骸自身的时间戳不能用来
 * 判年龄——`cp` 带 preserveTimestamps，拷出来的目录沿用源目录的 mtime（可能是几周前），
 * 按 mtime 判会把我们自己的残骸永久保护下来。
 */
// 每个进程一份账本（`public.swap-journal-<pid>`）：共用一个文件时两个进程各自的
// 读-改-写会互相丢掉记录，丢了的残骸过一天就再也没人收，账本就白记了。
const SWEEP_JOURNAL_SUFFIX = '.swap-journal-';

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
    const hash = createHash('sha256').update(lines.join('\n')).digest('hex');
    // probe 取排序后第一个真实文件：交换完成后拿它在目标树里核对「这棵确实是我们刚拷的
    // 那份」。inode 号在旧的树被删掉后可能被内核立刻发给新目录，单看号会认错树。
    for (const line of lines) {
        const [rel, size, mtime, kind] = line.split('\t');
        if (kind === 'f') return { hash, probe: { rel, size: Number(size), mtime: Number(mtime) } };
    }
    return { hash, probe: null };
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
    const journalPrefix = `${base}${SWEEP_JOURNAL_SUFFIX}`;
    // 旧版账本（所有进程共用 `public.synced.swap-journal`）也要收掉，不然升级一次就永久留一个。
    const legacyJournal = `${destination}${SYNC_STAMP_SUFFIX}${SWEEP_JOURNAL_SUFFIX.slice(0, -1)}`;
    let entries;
    try {
        entries = await readdir(parent, { withFileTypes: true });
    } catch {
        return;
    }
    // 先把各家账本读齐：记过、inode 对得上、且仍是目录的直接收，其余只看一天年龄界限。
    const journaled = new Map();
    let legacyNames = [];
    let legacyJournalPath = null;
    const tempJournals = [];
    for (const entry of entries) {
        const name = entry.name;
        const entryPath = path.join(parent, name);
        if (name === path.basename(legacyJournal)) {
            // 旧版是所有进程共用一本 `public.synced.swap-journal`。它的记名在这一次照样要
            // 当保护用（先收残骸、后删账本），否则同一轮里刚被它保住的名字会退回看年龄。
            legacyJournalPath = entryPath;
            legacyNames = await readJournalLines(entryPath);
            continue;
        }
        const rest = name.startsWith(journalPrefix) ? name.slice(journalPrefix.length) : null;
        const shape = /^(\d+)(\.tmp)?$/.exec(rest);
        if (!shape) continue;
        const owner = Number(shape[1]);
        if (owner !== process.pid && isPidAlive(owner)) continue;
        if (rest.endsWith('.tmp')) {
            // 落位时的中转名：写一半被杀留下的那一份。它可能是那些名字的唯一的账
            //（主账本还没来得及建），所以先把记名并进来，等名字真没了再删。
            tempJournals.push({ path: entryPath, names: await readJournalLines(entryPath) });
            continue;
        }
        journaled.set(name, await readJournalLines(entryPath));
    }
    // 主账本、落位中转账本、旧版共用账本都算账；后两种只做整本删除，不做增量回写。
    const ledgers = [...journaled.entries()].map(([journalName, lines]) => ({ journalName, lines }));
    for (const temp of tempJournals) ledgers.push({ journalName: null, lines: temp.names });
    if (legacyJournalPath) ledgers.push({ journalName: null, lines: legacyNames });
    for (const [journalName, names] of journaled) {
        const owner = Number(/^(\d+)$/.exec(journalName.slice(journalPrefix.length))[1]);
        if (owner === process.pid || isPidAlive(owner)) continue;
        // 属主没了、记的名字也都不在了：这本账没有后续价值，收掉。
        // 没有 inode 凭据的旧格式行不算数：它既不授权删除，也不该把账本永久钉在盘上。
        // 逐行 await：some() 配异步回调会把 Promise 当成真值，账本就永远剪不掉了。
        let stillLedged = false;
        for (const line of names) {
            if (await ledgerNameStillThere(parent, line)) {
                stillLedged = true;
                break;
            }
        }
        if (stillLedged) continue;
        await rm(path.join(parent, journalName), { force: true }).catch(() => {});
        journaled.delete(journalName);
    }
    for (const entry of entries) {
        const name = entry.name;
        const entryPath = path.join(parent, name);
        const match = /^(.*)\.(copying|old|stale)-(\d+)$/.exec(name);
        // 只收自己造得出来的形状：后缀是纯数字 pid，临时/旧树是目录，接管时的中转名是文件或目录。
        // 名字像但后缀是「notes」这种手工留下的东西不能顺手 rm -rf，产物树里别人的东西
        // 不归这个脚本删。
        if (!match) continue;
        const kind = match[2];
        // 每种形状只认自己那一种前缀：临时目录与旧树挂在目标本身下面（`public.copying-1`），
        // 中转锁挂在下一次启动的锁文件下面（`public.syncing.stale-1`）。
        // 少了这层区分，`public.stale-123` 这种「人自己放的文件」也会被当成我们的中转名删掉。
        if (kind === 'stale' ? match[1] !== `${base}${SYNC_LOCK_SUFFIX}` : match[1] !== base) continue;
        const owner = Number(match[3]);
        if (owner !== process.pid && isPidAlive(owner)) continue;
        const info = await lstat(entryPath).catch(() => null);
        if (!info) continue;
        // 账本记名要配上 inode 才算「这一份确实是我们交换时挪出去的」：一天以内本来就会按年龄
        // 回收，账本真正管的是一天以外那一段——只凭名字的话，谁写一本形状合法的账本就能让
        // 清扫把用户放了很久的目录 rm -rf。inode 是创建时拿到的号，改名换不掉，也不受
        // preserveTimestamps 影响，所以它是这一段唯一的凭据。
        let bound = findBoundEntry(ledgers, name);
        if (bound && info.ino !== bound.ino) {
            // 号对不上就不是账上记的那一份，不能拿它授权「无视年龄」；但也不能永久跳过：
            // 那样这一份和整本账一起钉死。退回年龄闸，并把账上那行划掉。
            console.warn(`[start-standalone] ${name} 记在账本里但 inode 已经不是那一份，改按年龄判断`);
            await releaseLedgerLine(bound, parent, journaled);
            bound = null;
        }
        // 只有目录形状才收（临时目录与旧树都是目录）：被换成文件就说不清是谁的东西了，
        // 划掉那行让账本能收尾，剩下的交给年龄规则与下一次 build。
        if (kind !== 'stale' && !info.isDirectory()) {
            if (bound) {
                console.warn(`[start-standalone] ${name} 记在账本里但已经不是目录，跳过不删`);
                await releaseLedgerLine(bound, parent, journaled);
            }
            continue;
        }
        if (!bound && Date.now() - info.mtimeMs > SWEEP_MAX_AGE_MS) {
            // 没记过账（或只有旧格式的名字行）的只在一天之内回收，更久的当别人留的东西不碰。
            continue;
        }
        try {
            await rm(entryPath, { recursive: true, force: true });
        } catch (error) {
            // 删不动要看得见：不然只知道磁盘在涨，不知道是哪一份、为什么。
            console.warn(`[start-standalone] 收不掉 ${name}（${error?.code}），留给下一次或 npm run build`);
            continue;
        }
        // 删干净了才划账：rm 被权限挡住时名字留着，下次还能按账本收，不会退化成「看年龄」。
        if (bound?.journalName && (await isGone(entryPath))) {
            await releaseLedgerLine(bound, parent, journaled);
        }
    }
    // 旧账本要等它记的名字真的没了才删：还在就说明这一轮没收回干净，
    // 删了账本等于让下一轮只能改看那份不可信的 mtime。
    for (const temp of tempJournals) {
        if (await anyLedgerNameStillThere(parent, temp.names)) continue;
        await rm(temp.path, { force: true }).catch(() => {});
    }
    if (legacyJournalPath) {
        const still = await anyLedgerNameStillThere(parent, legacyNames);
        if (!still) await rm(legacyJournalPath, { force: true }).catch(() => {});
    }
}

/**
 * 抢 `${destination}.syncing`：'wx' 独占创建 + 一次性写入属主 pid。
 * 持锁进程崩了不能把启动卡死，所以属主已退出就接管；等不到锁就退回到自己拷一份
 * （至多慢一点，交换段自己会兜住竞态）。
 */
/** 拿到锁返回这一把锁的身份（ino + ctime），拿不到返回 false。 */
async function acquireSyncLock(lockPath, waitMs, hooks = null, destination = lockPath.replace(SYNC_LOCK_SUFFIX, '')) {
    // 预算按轮次算，不看墙上时钟：整机时钟回拨会让 based-on-Date 的截止永远不到。
    let remainingPolls = Math.max(1, Math.ceil(Math.max(0, waitMs) / SYNC_LOCK_POLL_MS));
    let takeoverAttempts = 0;
    for (;;) {
        try {
            await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx' });
            const mine = await lstat(lockPath).catch(() => null);
            return mine ? { ino: mine.ino, ctimeMs: mine.ctimeMs } : true;
        } catch (error) {
            // ENOENT / ENOTDIR：父目录被并发的 npm run build 整棵清掉了，补出来再试。
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                await mkdir(path.dirname(lockPath), { recursive: true }).catch(() => {});
            } else if (error?.code !== 'EEXIST') {
                throw error;
            }
        }
        const outcome = await reclaimStaleLock(lockPath, hooks, destination);
        if (remainingPolls <= 0) return false;
        remainingPolls -= 1;
        if (outcome === 'moved') {
            // 只有真挪走过一份锁才计入接管次数：反复「什么都没挪却被告知要重试」是正常
            // 并发，把它算进接管预算会把真正的脏锁接管机会提前烧光。
            takeoverAttempts += 1;
            if (takeoverAttempts < SYNC_LOCK_TAKEOVER_LIMIT) {
                await delay(0);
                continue;
            }
        }
        // 其余情形（'retry' / 'wait'）也必须歇一拍再试：忙等会把 CPU 烧在这轮预算上，
        // 完全不计轮次更会把整次启动挂死。
        await delay(SYNC_LOCK_POLL_MS);
    }
}

/** 挪走一把确认已经没人持有的锁；'retry' 表示该重试创建，'wait' 表示继续等。 */
async function reclaimStaleLock(lockPath, hooks = null, destination = lockPath.replace(SYNC_LOCK_SUFFIX, '')) {
    const observed = await stat(lockPath).catch(() => null);
    if (!observed) return 'retry';
    let recorded;
    try {
        recorded = (await readFile(lockPath, 'utf8')).trim();
    } catch {
        // 读不出内容就判不了属主：新鲜锁一律等（别抢刚建好的那把）；
        // 只有超过宽限期还读不出来，才当它是上一轮崩溃留下的脏锁挪走。
        if (Date.now() - observed.mtimeMs < SYNC_LOCK_INIT_GRACE_MS) return 'wait';
        recorded = '';
    }
    const owner = Number(recorded);
    if (Number.isInteger(owner) && owner > 0) {
        if (isPidAlive(owner)) return 'wait';
    } else if (Date.now() - observed.mtimeMs < SYNC_LOCK_INIT_GRACE_MS) {
        // 内容还没写上（或坏了）：先给持有者一个初始化宽限。抢一把刚建好的空锁，
        // 等于让两个进程同时进交换段。
        return 'wait';
    }
    // 用 rename 挪走再删：只有真正把这一份移走的人才有资格删它；挪完核对 inode，
    // 免得把别人刚装上的新锁当成陈旧锁删掉。挪之前再 stat 一次，把「误挪活锁」的窗口
    // 压到一次 rename 之内：万一还是挪了别人的锁，下面的 inode 校验会原样放回去，
    // 最坏后果是对方释放不掉锁、下一次启动按陈旧属主接管，不会卡死。
    const rescue = `${lockPath}.stale-${process.pid}`;
    // 中转名也记进账本：它是从一把很旧的锁挪出来的，mtime 跟着旧锁一起老，
    // 不记账就过了一天界限再也没人收。
    // 记账挪到真正挪走之后：这时才拿得到 inode，没有 inode 的记名不算数。
    // 挪之前再核一次身份：锁位要是已经被别人换成新文件，就绝不能动它。
    const current = await stat(lockPath).catch(() => null);
    if (!current || current.ino !== observed.ino) return 'retry';
    await hooks?.beforeMove?.();
    // 挪之前记名：observed.ino 就是这一份的号（rename 不换号），先落账再动手。
    await journalEntry(`${destination}${SWEEP_JOURNAL_SUFFIX}${process.pid}`, path.basename(rescue), observed.ino);
    try {
        await rename(lockPath, rescue);
    } catch (error) {
        if (error?.code === 'ENOENT') return 'retry';
        // 父目录不可写之类：挪不动就一直等下去没有意义，交给外层预算退化成自己拷。
        return 'wait';
    }
    await hooks?.afterMove?.();
    const moved = await lstat(rescue).catch(() => null);
    if (!moved || moved.ino !== observed.ino) {
        // 挪错了东西：用 link 放回去——锁位已经被更新的一把占上时 link 会 EEXIST，
        // 此时绝不许用 rename 盖掉它（盖掉等于销毁别人的活锁，两个进程就会同时进交换段），
        // 把这一份留在中转名里等下一次清扫即可。放回去了就删掉自己这个多余的名字。
        try {
            await link(rescue, lockPath);
            await unlink(rescue).catch(() => {});
        } catch {
            // 锁位已属于别人：不动它。
        }
        return 'retry';
    }
    await rm(rescue, { recursive: true, force: true }).catch(() => {});
    return 'moved';
}

/** 只还自己拿的锁：万一锁被别人接管过，不能顺手把别人的删掉。 */
async function releaseSyncLock(lockPath, identity) {
    const owner = (await readFile(lockPath, 'utf8').catch(() => '')).trim();
    if (owner !== `${process.pid}`) return;
    // 内容对得上还不够：读锁与删锁之间这一份可能被接管后重新写过，比身份（ino + ctime）
    // 才确认「还是我们拿的那一把」，否则删的是别人的活锁。
    // 两道判据是有意重叠的：内容比对挡「换成别的进程写的锁」，身份比对挡「同一份被就地重写」。
    // 单删任一道另一道仍兜得住，所以注入只会有一条红；留着是为了少一个依赖对方守规矩的前提。
    if (!identity) return;
    const mine = await lstat(lockPath).catch(() => null);
    if (!mine || mine.ino !== identity.ino || mine.ctimeMs !== identity.ctimeMs) return;
    await rm(lockPath, { force: true }).catch(() => {});
}

export async function copyIfPresent(source, destination, options = {}) {
    // hooks 是给测试留的注入点（beforeSwap / beforeInstall / afterInstall / afterStamp /
    // beforeMove / afterMove / beforeRelease），生产调用一律不传；afterStamp 只在会写哨兵的
    // 那条路上执行（源指纹拿不到时整段跳过，那种形状本来也不写哨兵）：
    // 交换段的竞态分支没法在单进程里自然撞出来，不留口子就只能「改了也不会有人红」。
    const { lockWaitMs = SYNC_LOCK_WAIT_MS, hooks = null } = options;
    if (!(await exists(source))) return;
    // 每次启动都整棵拷贝（next-server 84MB/74 文件 ~6s）会把冷启动拖到 15 秒，所以只在
    // 「源跟上一次拷完时完全一样」时跳过。
    const stamp = `${destination}${SYNC_STAMP_SUFFIX}`;
    const printed = await sourceFingerprint(source);
    const fingerprint = printed?.hash ?? null;
    const probe = printed?.probe ?? null;
    // 残骸清扫必须在快路径之前：源没变时每次启动都走快路径，放在后面就永远扫不到，
    // 一份几十 MB 的 .old-* / .copying-* 会一直躺在产物树里。
    await sweepLeftovers(destination);
    if (fingerprint && (await readStamp(stamp)) === fingerprint && (await isRealDirectory(destination))) return;
    // 先排队再动手：两个进程同时整棵替换同一棵树时，输的一方会撞在「目标刚被对方挪走」
    // 的窗口上。拿到锁后重看一遍哨兵——对方多半已经拷完，直接走快路径。
    const lockPath = `${destination}${SYNC_LOCK_SUFFIX}`;
    // 锁文件写在目标树旁边，父目录得先存在（首次启动时 .next/standalone 可能还没建好）。
    await mkdir(path.dirname(destination), { recursive: true });
    const held = await acquireSyncLock(lockPath, lockWaitMs, hooks, destination);
    try {
        if (held && fingerprint && (await readStamp(stamp)) === fingerprint && (await isRealDirectory(destination)))
            return;
        await copyMirror(source, destination, stamp, fingerprint, probe, hooks);
    } finally {
        if (held) {
            await hooks?.beforeRelease?.();
            await releaseSyncLock(lockPath, held === true ? null : held);
        }
    }
}

/** 目标树是否还是我们刚推进去的那一份：inode + 树里一个已知文件的元数据。 */
async function installedTreeIsOurs(destination, stagedInfo, probe) {
    const installed = await lstat(destination).catch(() => null);
    if (!installed || installed.ino !== stagedInfo.ino) return false;
    // 树里一个常规文件都拿不出来（空源、只有目录或符号链接的源）时没有可核对的东西，
    // 单看 inode 号不足以认树：宁可每次重拷，也不给不确定的树写「已同步」。
    if (!probe) return false;
    const info = await stat(path.join(destination, probe.rel)).catch(() => null);
    return Boolean(info) && info.size === probe.size && Math.round(info.mtimeMs) === probe.mtime;
}

/** 账本整份重写再 rename 落位：写一半被杀也不会留下截了尾的账本。 */
async function readJournalLines(journalPath) {
    return (await readFile(journalPath, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

async function writeJournalLines(journalPath, names) {
    if (names.length === 0) {
        await rm(journalPath, { force: true }).catch(() => {});
        return;
    }
    const temp = `${journalPath}.tmp`;
    try {
        await writeFile(temp, `${names.join('\n')}\n`, { mode: 0o644 });
        await rename(temp, journalPath);
    } catch {
        await rm(temp, { force: true }).catch(() => {});
    }
}

/**
 * 往交换账本追加一个名字（按进程、按目标树各一本，互不覆盖）；写失败不拦交换，
 * 代价是那份残骸退回「按年龄判」，可能被当成用户目录留久一点。
 *
 * 记一个名字，能拿到 inode 就一起记成 `name|ino`。只有名字的旧格式行不再授权「无视年龄」：
 * 任何人都能在产物目录旁写一本形状合法的账本，inode 伪造不了。
 */
async function journalEntry(journalPath, name, ino = null) {
    const names = await readJournalLines(journalPath);
    const line = ino === null ? name : `${name}|${ino}`;
    const index = names.findIndex((item) => journalNameOf(item) === name);
    if (index >= 0) {
        // 同名很可能是「上一份已经删掉、号被发给新建的这一份」：账必须跟眼前的对象走。
        // 守着一个对不上的旧号，这份残骸和整本账都会永久钉住。
        if (names[index] === line) return;
        names[index] = line;
        await writeJournalLines(journalPath, names);
        return;
    }
    await writeJournalLines(journalPath, [...names, line]);
}

/**
 * 交换收尾：目标位还是真目录就说明服务有得用，旧树直接丢；目标位空了就把它挪回去（丢了
 * 服务就没有静态资源，光「留着另一份名字」并不会让 next-server 找到图），并撤掉哨兵让
 * 下一次一定重拷；目标位被文件/符号链接占住时不盖，留在原地交给下一次启动。
 */
/**
 * 目标位目录里是否还有东西：用来区分「别人装好的树」与「刚被清空的占位目录」。
 * 读不动时不能算空：内容还在、只是 readdir 报了 EACCES/EIO 的可用树被当成空壳，
 * 就会白撤掉一个有效哨兵（此后每次启动整棵重拷），还把残骸长期挂在一个说不清的名字下。
 */
async function probeInside(dir) {
    try {
        const items = await readdir(dir);
        return { unreadable: false, nonEmpty: items.length > 0 };
    } catch (error) {
        console.warn(`[start-standalone] 读不动 ${path.basename(dir)} 的目录项（${error?.code}），按「还在」处理`);
        return { unreadable: true, nonEmpty: false };
    }
}

async function settleRetired({ destination, retired, staging, journalPath, stamp }) {
    const names = [path.basename(staging), path.basename(retired)];
    // 「目标位有真目录」不等于「有得用」：并发方刚 rename 出一个空目录（或占位目录）时，
    // 把唯一完整的旧树删掉就等于让服务空转。所以要它非目录或者目录里有东西才算数。
    // 注意「非空」只是最低门槛：剩一个垃圾文件也算过。更强的判据是 installedTreeIsOurs，
    // 它需要本进程的 staging/probe 上下文，收尾这条路拿不到，宁可由下一次重拷兜底。
    const occupant = (await isRealDirectory(destination)) ? await probeInside(destination) : null;
    if (occupant?.nonEmpty) {
        try {
            await rm(retired, { recursive: true, force: true });
        } catch (error) {
            console.warn(`[start-standalone] 收不掉 ${path.basename(retired)}（${error?.code}），留给下一次启动`);
        }
        await unjournal(journalPath, path.dirname(destination), names);
        return;
    }
    const occupied = await lstat(destination).catch(() => null);
    if (occupied) {
        // 读不动目录项时不做任何处置：内容很可能完好，撤哨兵与挪回都只会把好事办坏
        // （白撤一次有效哨兵 = 之后每次启动整棵重拷，还把可用树说成「空目录」误导排障）。
        if (occupant?.unreadable) {
            console.warn(
                `[start-standalone] 看不清 ${path.basename(destination)} 里还有没有东西，本轮不动哨兵，也不处理 ${path.basename(retired)}`
            );
            return;
        }
        // 能走到这里只有三种形状：目标位是个空目录（并发方刚挪出占位，或内容被清空）、
        // 压根不是目录（符号链接、文件），或者目录读不动已在上面返回。前两种都不盖、不挪——
        // 但一定要把哨兵弄失效：「目标位存在 + 哨兵说它是新的」会让之后每一次启动都走快路径。
        const shape = occupied.isDirectory() ? '空目录' : '非目录';
        if (!(await invalidateStamp(stamp))) {
            console.warn(
                `[start-standalone] ${path.basename(destination)} 被${shape}占住，又撤不掉 ${path.basename(stamp)}：下一次可能仍会跳过重拷，请人工处理`
            );
        } else {
            console.warn(
                `[start-standalone] ${path.basename(destination)} 被${shape}占住，保留 ${path.basename(retired)} 并撤销哨兵，下一次启动会重拷`
            );
        }
        return;
    }
    // 先把旧凭证弄失效，再谈挪回：目标位摆着一棵旧树而哨兵说它是新的，会让之后每一次启动
    // 都跳过重拷，永久供这一份。撤不动（删不掉也改写不了）就宁可不挪——少一轮静态资源是
    // 一次启动的事，供错内容是长期的事。
    if (!(await invalidateStamp(stamp))) {
        console.warn(
            `[start-standalone] 撤不掉 ${path.basename(stamp)}，不把 ${path.basename(retired)} 挪回 ${path.basename(destination)}：下一次启动会重拷`
        );
        return;
    }
    const back = await rename(retired, destination).then(
        () => true,
        (error) => {
            console.warn(
                `[start-standalone] 把 ${path.basename(retired)} 挪回 ${path.basename(destination)} 失败（${error?.code}）`
            );
            return false;
        }
    );
    if (back) await unjournal(journalPath, path.dirname(destination), names);
}

/** 让哨兵不可能再匹配上任何指纹：删掉，删不掉就写成空串，然后回头确认。 */
async function invalidateStamp(stamp) {
    await rm(stamp, { force: true }).catch(() => {});
    if (await isGone(stamp)) return true;
    const wrote = await writeFile(stamp, '', 'utf8').then(
        () => true,
        () => false
    );
    if (!wrote) return false;
    return (await readFile(stamp, 'utf8').catch(() => null)) === '';
}

/**
 * 拷完之后把 staging 里所有目录补上属主写位（文件位不动，保持与源一致）。
 * 取位时按 0o777 截，setgid/sticky 这类高位不跟着带走：产物树不需要继承属组，
 * 留着反而让「装出去的树能不能删」取决于卷上的组语义。
 */
async function ensureWritableDirs(dir) {
    const queue = [dir];
    while (queue.length) {
        const current = queue.pop();
        let items;
        try {
            items = await readdir(current, { withFileTypes: true });
        } catch (error) {
            // 补不上位就等于装了一棵以后删不动的树，必须留下话，不能静默跳过。
            console.warn(
                `[start-standalone] 读不动 ${path.relative(dir, current) || path.basename(current)} 的子项（${error?.code}），这一层的写位没补上`
            );
            continue;
        }
        for (const item of items) {
            if (!item.isDirectory()) continue;
            const child = path.join(current, item.name);
            const info = await lstat(child).catch(() => null);
            const wanted = ((info?.mode ?? 0o755) & 0o777) | 0o700;
            try {
                await chmod(child, wanted);
            } catch (error) {
                console.warn(`[start-standalone] 补 ${path.basename(child)} 的属主写位失败（${error?.code}）`);
            }
            queue.push(child);
        }
    }
}

/** 把一行账划掉：主账本增量回写，中转账本与旧版共用账本只做整本删除。 */
async function releaseLedgerLine(bound, parent, journaled) {
    if (!bound?.journalName) return;
    const rest = (journaled.get(bound.journalName) ?? []).filter((item) => item !== bound.line);
    journaled.set(bound.journalName, rest);
    await writeJournalLines(path.join(parent, bound.journalName), rest);
}

/** 用 lstat 判断「真没了」：悬空符号链接在 stat 眼里是不存在的，会把还在的东西划掉。 */
async function isGone(target) {
    try {
        await lstat(target);
        return false;
    } catch {
        return true;
    }
}

function journalNameOf(line) {
    return line.split('|')[0];
}

function journalHasIno(line) {
    const ino = Number(line.split('|')[1]);
    return Number.isInteger(ino) && ino > 0;
}

/** 任意一行账还钉着盘上的对象。 */
async function anyLedgerNameStillThere(parent, lines) {
    for (const line of lines) {
        if (await ledgerNameStillThere(parent, line)) return true;
    }
    return false;
}

/** 账本里的名字是否还在。没有 inode 凭据的旧格式行不算数（它不再授权任何删除）。 */
async function ledgerNameStillThere(parent, line) {
    if (!journalHasIno(line)) return false;
    const info = await lstat(path.join(parent, journalNameOf(line))).catch(() => null);
    // 号已经不是那一份的，这本账就没有后续价值了：只看在不在会把账本永久钉住。
    return !!info && info.ino === Number(line.split('|')[1]);
}

function findBoundEntry(ledgers, name) {
    for (const { journalName, lines } of ledgers) {
        for (const line of lines) {
            if (journalNameOf(line) !== name) continue;
            const ino = Number(line.split('|')[1]);
            if (Number.isInteger(ino) && ino > 0) return { journalName, line, ino };
        }
    }
    return null;
}

/** 交换收尾后把自己记的两个名字从账本划掉：账本只留真正没人收的残骸。 */
async function unjournal(journalPath, dir, names) {
    const kept = [];
    for (const line of await readJournalLines(journalPath)) {
        const name = journalNameOf(line);
        // 只划掉确实已经不在了的名字：还在就说明这一份没收回干净，账得留着。
        if (names.includes(name) && !(await isGone(path.join(dir, name)))) kept.push(line);
        else if (!names.includes(name)) kept.push(line);
    }
    await writeJournalLines(journalPath, kept);
}

async function copyMirror(source, destination, stamp, fingerprint, probe, hooks = null) {
    // 先撤销「已同步」凭证再动手：拷贝失败或被信号打断时，下一次必须重拷，
    // 不能靠上一轮留下的哨兵走快路径，把那半份结果一直供下去。
    // 撤不掉旧凭证不该拦住启动：正常情况下这一轮结束会按新树重写。但「结束时会重写」不能
    // 全信——抢锁失败、挪不回这些出口都不写哨兵，所以这里也走带兜底的撤销，而不是裸 rm。
    if (!(await invalidateStamp(stamp))) {
        console.warn(
            `[start-standalone] 撤销 ${path.basename(stamp)} 失败，继续同步（结束时若没写上新哨兵，需要人工删这个文件）`
        );
    }
    // 每个进程一份临时目录：并发启动（e2e 用 freePort 起第二个实例、或两个终端同时
    // npm run start）共用同一路径时，一方会删掉另一方正在写的半成品，甚至把对方已经
    // 装好的目标树整棵 rm 掉，服务起来的 server.js 从此没有 public 与 static。
    const staging = `${destination}.copying-${process.pid}`;
    const retired = `${destination}.old-${process.pid}`;
    const journalPath = `${destination}${SWEEP_JOURNAL_SUFFIX}${process.pid}`;
    try {
        await rm(staging, { recursive: true, force: true });
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            // sweep 那一边删不动是「保守跳过」，这一边删不动没法继续：点名是哪一份遗留，
            // 别让人对着一个裸错误码猜来路。
            throw new Error(
                `清不掉上一轮遗留的 ${path.basename(staging)}（${error?.code}），请手动删除或重跑 npm run build`
            );
        }
    }
    await mkdir(path.dirname(destination), { recursive: true });
    // 先把临时目录建出来拿到 inode 再记账：崩溃窗口正好压在几十秒的 cp 上，等拷完再记，
    // 死在中间就只剩「按年龄判」这条会误判成用户目录的退路；而没有 inode 的记名不算数。
    await mkdir(staging, { recursive: true });
    // 摊子必须是空的：上一轮留在这里的半成品会被 cp 混进这一轮，最后被当成完整产物供出去
    //（cp 到已存在的目录是「并入」而不是「覆盖」）。
    let staleEntries;
    try {
        staleEntries = await readdir(staging);
    } catch (error) {
        // 读不动摊子不能当成「摊子是空的」：cp 到已存在目录是并入，会跟残留混成一棵装出去。
        throw new Error(
            `读不动上一轮遗留的 ${path.basename(staging)}（${error?.code}），请手动删除或重跑 npm run build`
        );
    }
    for (const stale of staleEntries) {
        try {
            await rm(path.join(staging, stale), { recursive: true, force: true });
        } catch (error) {
            throw new Error(
                `清不掉上一轮遗留的 ${path.basename(staging)}/${stale}（${error?.code}），请手动删除或重跑 npm run build`
            );
        }
    }
    await journalEntry(journalPath, path.basename(staging), (await lstat(staging).catch(() => null))?.ino ?? null);
    try {
        for (const child of await readdir(source, { withFileTypes: true })) {
            await cp(path.join(source, child.name), path.join(staging, child.name), {
                recursive: true,
                force: true,
                preserveTimestamps: true
            });
        }
        // 源目录的权限位在拷完之后才补（先设成只读会让往 staging 里拷东西直接失败），
        // 但每一层目录都要保住属主写位：cp 是按源的 mode 建子目录的，只读化的源（tar/rsync
        // 还原、镜像里 chmod -R a-w 过的资产目录很常见）会让装出去的树在某些层不可 unlink，
        // 下一次交换 rm(retired) 就永久失败（rm 报的是 ENOTEMPTY 一类，不是 EACCES）——整棵旧树连账本一起钉死，每次启动多留一棵，
        // 连 npm run build 的递归删也挡不住。只补目录位，文件位照源。
        await ensureWritableDirs(staging);
        const sourceInfo = await stat(source).catch(() => null);
        if (sourceInfo) await chmod(staging, (sourceInfo.mode & 0o777) | 0o700).catch(() => {});
    } catch (error) {
        // 失败就把自己摊开的半成品收掉：目标还没被碰过，下次启动重拷即可。
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
    // 整体替换：先挪开旧树再改名进来，而不是先删再拷。中途崩溃最多留下一个 .old-*
    // （下次启动扫掉），不会出现「目标整棵没了」那种要重跑一次才能恢复的窗口。
    // 这里只删自己 pid 形状的名字（staging / retired 都带 process.pid），不看年龄也不查账本：
    // 那两条是给「别人的残骸」定的规矩，本进程留下的东西自己清楚。
    try {
        await rm(retired, { recursive: true, force: true });
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            // 抛错前把自己刚摊开的 staging 收掉，别在报错之后再留一整棵半成品。
            await rm(staging, { recursive: true, force: true }).catch(() => {});
            throw new Error(
                `清不掉本进程上一轮遗留的 ${path.basename(retired)}（${error?.code}），请手动删除或重跑 npm run build`
            );
        }
    }
    let movedAside = false;
    try {
        await hooks?.beforeSwap?.();
        const previous = (await isRealDirectory(destination)) ? await lstat(destination).catch(() => null) : null;
        if (previous) {
            // 挪之前就记 `名字|inode`：rename 换的是名字不是号，先落账就没有「已经挪走、
            // 账还没写」的空档。
            await journalEntry(journalPath, path.basename(retired), previous.ino);
            await rename(destination, retired);
            movedAside = true;
        } else if (await lstat(destination).catch(() => null)) {
            // 目标是个符号链接或别的怪东西：摘掉链接本身，不写穿到它指向的位置。
            await rm(destination, { recursive: true, force: true });
        }
        const stagedInfo = await lstat(staging);
        await hooks?.beforeInstall?.();
        await rename(staging, destination);
        await hooks?.afterInstall?.();
        // 装好之后先确认这棵树还是自己刚推进去的那一份，再写哨兵：并发时对方可能已经
        // 换成它的镜像，那种情况下写自己的指纹就是给别人的树背书。
        // 除了 inode 还要比 ctime——内核会把刚释放的 inode 号立刻发给新目录，
        // 单看号会把别人的树认成自己的。
        if (!(await installedTreeIsOurs(destination, stagedInfo, probe))) {
            // 目标已经是别人的完整镜像了：我们的树没处放，挪开的那份旧树用不上也不能留。
            // 但只有「目标位上确实还有一棵真目录」才允许丢——目标在这中间被并发方整棵删掉时
            // （prebuild 或人工清理），retired 是唯一完整的一份，丢了服务就没有静态资源。
            await settleRetired({ destination, retired, staging, journalPath, stamp });
            return;
        }
        // 超大目录（指纹拿不到）不写哨兵：宁可每次重拷，也不留下「已经同步」的假凭证。
        if (fingerprint) {
            // 哨兵只是「下次可以不重拷」的凭证，写不进去不该让一次已经装好树的启动失败：
            // 代价是这一棵树之后每次启动都重拷一遍，比服务起不来便宜得多。
            const stamped = await writeFile(stamp, fingerprint).then(
                () => true,
                (error) => {
                    console.warn(
                        `[start-standalone] 写 ${path.basename(stamp)} 失败（${error?.code}），下次启动会重拷`
                    );
                    return false;
                }
            );
            // 写完再核一次：校验与写文件之间目标又被换掉的话，这条指纹就成了别人树的凭证，
            // 撤销它（下一次一定重拷）比留着安全。哨兵写失败只是少一份凭证，
            // 不能跳过下面的收尾，否则一次成功的启动会留下整棵 retired 和没划掉的账。
            if (stamped && !(await installedTreeIsOurs(destination, stagedInfo, probe))) {
                // 这里的撤销是「凭证可能是给别人的树背了书」，必须真把哨兵弄失效：
                // 裸 rm 被 sticky/属主/符号链接挡住时，旧指纹会一直让快路径放行。
                if (!(await invalidateStamp(stamp))) {
                    console.warn(`[start-standalone] 撤不掉 ${path.basename(stamp)}，下一次启动可能仍按旧指纹跳过重拷`);
                }
            }
            await hooks?.afterStamp?.();
        }
    } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        const raced = error?.code === 'ENOENT' || error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY';
        if (raced) {
            // 抢锁超时（或锁被并发绕过）才会走到这里：对方可能正把它的树换进来，
            // 给它一点时间落地，别把「对方在换」误判成自己失败。
            for (let attempt = 0; attempt < 20 && !(await isRealDirectory(destination)); attempt += 1) {
                await delay(100);
            }
            // 落地之后一律交给同一条收尾：它比这里多两条判断——目录还得非空才允许丢旧树，
            // 丢不掉/挪不回时会把哨兵弄失效，而不是留着一个「有目录就等于有内容」的假凭证。
            await settleRetired({ destination, retired, staging, journalPath, stamp });
            return;
        }
        if (movedAside) {
            // 任何失败都不能把唯一完整的那份丢掉：走跟正常收尾同一条路——目标位有真目录就丢
            // 旧树，空着就先弄失效凭证再挪回去，被非目录占住就留在原地告警。原来这里是这个
            // 分支的弱化复制品：挪回去却不撤哨兵也不划账，等于让旧树顶着「已同步」供下去。
            await settleRetired({ destination, retired, staging, journalPath, stamp });
        }
        throw error;
    }
    // 旧树留到最后清：它只是占地方，不该插在「装好新树」和「记下指纹」中间。
    // 但和上面的出口一样：只有目标位上确实还有一棵真目录才允许丢——写哨兵到收尾之间目标
    // 也可能被并发方整棵删掉（prebuild、人工清理），那时 retired 是唯一完整的一份。
    await settleRetired({ destination, retired, staging, journalPath, stamp });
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

if (isMainModule(import.meta.url, process.argv[1])) {
    await main();
}
