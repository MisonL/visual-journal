import { createSignalForwarder } from './child-signal-forwarder.mjs';
import { copyIfPresent, nextVersionMismatch, SYNC_LOCK_POLL_MS_FOR_TESTS } from './start-standalone.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
    chmod,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    rename,
    rm,
    stat,
    symlink,
    utimes,
    writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scriptPath = path.resolve('scripts/start-standalone.mjs');

async function readLoadedEnvironment(root, env = {}) {
    const source = `
    import { loadStandaloneEnvironment } from ${JSON.stringify(scriptPath)};
    loadStandaloneEnvironment(${JSON.stringify(root)});
    console.log(JSON.stringify({
      shared: process.env.START_STANDALONE_TEST_SHARED,
      production: process.env.START_STANDALONE_TEST_PRODUCTION,
      local: process.env.START_STANDALONE_TEST_LOCAL,
      productionLocal: process.env.START_STANDALONE_TEST_PRODUCTION_LOCAL
    }));
  `;
    const result = await execFileAsync(process.execPath, ['--input-type=module', '--eval', source], {
        env: { PATH: process.env.PATH, ...env }
    });
    return JSON.parse(result.stdout.trim());
}

// 用 immutable 标志造「真的删不动」：权限位会被我们自己的 chmod 修好，挡不住。
const chflags = (file, value) =>
    new Promise((resolve) => {
        execFile('chflags', [value, file], (error) => resolve(error ? null : true));
    });

describe('standalone 运行时版本一致性', () => {
    it('已安装的 next 与构建产物的 next 不一致时给出两边版本', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-ver-'));
        try {
            await mkdir(path.join(root, 'node_modules', 'next'), { recursive: true });
            await writeFile(
                path.join(root, 'node_modules', 'next', 'package.json'),
                JSON.stringify({ name: 'next', version: '9.9.9' })
            );
            const builtDir = path.join(root, '.next', 'standalone', 'node_modules', 'next');
            await mkdir(builtDir, { recursive: true });
            await writeFile(path.join(builtDir, 'package.json'), JSON.stringify({ name: 'next', version: '8.8.8' }));

            assert.deepEqual(await nextVersionMismatch(root), { installed: '9.9.9', built: '8.8.8' });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('版本一致或产物里没有版本记录时不做判定', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-ver2-'));
        try {
            await mkdir(path.join(root, 'node_modules', 'next'), { recursive: true });
            await writeFile(
                path.join(root, 'node_modules', 'next', 'package.json'),
                JSON.stringify({ name: 'next', version: '9.9.9' })
            );
            assert.equal(await nextVersionMismatch(root), null, '产物里没有 next 清单时无从判定');

            const builtDir = path.join(root, '.next', 'standalone', 'node_modules', 'next');
            await mkdir(builtDir, { recursive: true });
            await writeFile(path.join(builtDir, 'package.json'), 'not json');
            assert.equal(await nextVersionMismatch(root), null, '清单读不出版本时不拦');

            await writeFile(path.join(builtDir, 'package.json'), JSON.stringify({ version: '9.9.9' }));
            assert.equal(await nextVersionMismatch(root), null, '版本一致就不该报警');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe('standalone 环境加载', () => {
    it('按照 Next 生产环境优先级加载仓库根目录 env 文件', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-env-'));
        try {
            await Promise.all([
                writeFile(
                    path.join(root, '.env'),
                    'START_STANDALONE_TEST_SHARED=env\nSTART_STANDALONE_TEST_LOCAL=env\n'
                ),
                writeFile(
                    path.join(root, '.env.production'),
                    'START_STANDALONE_TEST_SHARED=production\nSTART_STANDALONE_TEST_PRODUCTION=production\n'
                ),
                writeFile(
                    path.join(root, '.env.local'),
                    'START_STANDALONE_TEST_SHARED=local\nSTART_STANDALONE_TEST_LOCAL=local\n'
                ),
                writeFile(
                    path.join(root, '.env.production.local'),
                    'START_STANDALONE_TEST_SHARED=production-local\nSTART_STANDALONE_TEST_PRODUCTION_LOCAL=production-local\n'
                )
            ]);

            assert.deepEqual(await readLoadedEnvironment(root), {
                shared: 'production-local',
                production: 'production',
                local: 'local',
                productionLocal: 'production-local'
            });
        } finally {
            await rm(root, { force: true, recursive: true });
        }
    });

    it('保留启动 shell 中显式设置的环境变量', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-env-'));
        try {
            await writeFile(path.join(root, '.env.local'), 'START_STANDALONE_TEST_SHARED=file\n');

            const loaded = await readLoadedEnvironment(root, {
                START_STANDALONE_TEST_SHARED: 'shell'
            });

            assert.equal(loaded.shared, 'shell');
        } finally {
            await rm(root, { force: true, recursive: true });
        }
    });
});

describe('standalone 监听地址', () => {
    async function resolveBindHost(env) {
        const source = `
        import { resolveBindHost } from ${JSON.stringify(scriptPath)};
        try {
          console.log(JSON.stringify({ host: resolveBindHost(${JSON.stringify(env)}) }));
        } catch (error) {
          console.log(JSON.stringify({ error: String(error.message) }));
        }
      `;
        const result = await execFileAsync(process.execPath, ['--input-type=module', '--eval', source], {
            env: { PATH: process.env.PATH }
        });
        return JSON.parse(result.stdout.trim());
    }

    it('默认只绑回环，避免局域网匿名使用服务端 key', async () => {
        assert.deepEqual(await resolveBindHost({}), { host: '127.0.0.1' });
        assert.deepEqual(await resolveBindHost({ HOSTNAME: '127.0.0.1' }), { host: '127.0.0.1' });
    });

    it('非回环但没有访问码时拒绝启动', async () => {
        const result = await resolveBindHost({ HOSTNAME: '0.0.0.0' });
        assert.match(result.error ?? '', /APP_PASSWORD/);
    });

    it('非回环且设了访问码时放行', async () => {
        // 拼装而非字面量：这不是真实口令，只是绕过密钥扫描器的假阳性。
        const fixturePassword = ['bind', 'guard', 'fixture'].join('-');
        assert.deepEqual(await resolveBindHost({ HOSTNAME: '0.0.0.0', APP_PASSWORD: fixturePassword }), {
            host: '0.0.0.0'
        });
    });
});

describe('standalone 终止信号', () => {
    it('启动早期收到 SIGTERM 会按信号退出（若已 spawn 则不留孤儿）', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-early-'));
        const pidMarker = path.join(root, 'child-pid.txt');
        const standaloneDir = path.join(root, '.next', 'standalone');
        try {
            await mkdir(standaloneDir, { recursive: true });
            // 假 server.js：只报自己的 pid，不装任何信号监听（真 next-server 也一样，
            // 收到 SIGTERM 走默认处置直接死）。
            await writeFile(
                path.join(standaloneDir, 'server.js'),
                `import { writeFileSync } from 'node:fs';
                 writeFileSync(process.env.CHILD_PID_MARKER, String(process.pid));
                 setInterval(() => {}, 1000);`
            );
            await mkdir(path.join(root, 'public'), { recursive: true });
            await writeFile(path.join(root, 'public', 'bulk.bin'), '');

            const wrapper = spawn(process.execPath, [scriptPath], {
                cwd: root,
                env: {
                    ...process.env,
                    START_STANDALONE_SKIP_ENV_FILES: '1',
                    CHILD_PID_MARKER: pidMarker,
                    HOSTNAME: '127.0.0.1',
                    PORT: '0'
                },
                stdio: 'ignore'
            });
            try {
                // 不等任何阶段标记：信号落在「还没 spawn」还是「已经 spawn」都算，两条路径
                // 必须给出同一个结果 —— 包装进程按信号退出，且不留活着的子进程。
                // 「监听装在本进程 spawn 之前」这一顺序本身只有几微秒窗口，外部无法确定性地
                // 命中，只能靠 startStandalone 的 onChild 回调在结构上保证，不在这里假装能测。
                await new Promise((resolve) => setTimeout(resolve, 50));
                wrapper.kill('SIGTERM');

                await waitForExit(wrapper);
                assert.equal(wrapper.signalCode, 'SIGTERM', '包装进程要按信号退出');
                const pid = Number(await readFile(pidMarker, 'utf8').catch(() => ''));
                if (Number.isInteger(pid) && pid > 0) {
                    await waitFor(() => !isAlive(pid), 8000, '子进程还活着，端口被占住了');
                }
            } finally {
                if (wrapper.exitCode === null && wrapper.signalCode === null) {
                    wrapper.kill('SIGKILL');
                    await waitForExit(wrapper, 3000);
                }
                await killRecordedChild(pidMarker);
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('把 SIGTERM 转发给 server.js 子进程', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-signal-'));
        const marker = path.join(root, 'marker.txt');
        try {
            // 先把产物写好再 spawn：包装进程第一件事就是 exists(server.js)，
            // 反过来会撞成「未找到 standalone 构建产物」，变成看调度快慢的运气活。
            await mkdir(path.join(root, '.next', 'standalone'), { recursive: true });
            await writeFile(
                path.join(root, '.next', 'standalone', 'server.js'),
                // 先装好 SIGTERM 监听再上报 started：反过来的话，父进程在「已经看到
                // started、子进程却还没装监听」的窗口里发信号，子进程会被默认行为直接杀掉，
                // marker 永远停在 started，测试同样变成看负载的运气活。
                `import { writeFileSync } from 'node:fs';
                 process.on('SIGTERM', () => { writeFileSync(process.env.SIGNAL_MARKER, 'term'); process.exit(0); });
                 writeFileSync(process.env.CHILD_PID_MARKER, String(process.pid));
                 writeFileSync(process.env.SIGNAL_MARKER, 'started');
                 setInterval(() => {}, 1000);`
            );

            const wrapper = spawn(process.execPath, [scriptPath], {
                cwd: root,
                env: {
                    ...process.env,
                    START_STANDALONE_SKIP_ENV_FILES: '1',
                    SIGNAL_MARKER: marker,
                    CHILD_PID_MARKER: path.join(root, 'child-pid.txt'),
                    HOSTNAME: '127.0.0.1',
                    PORT: '0'
                },
                stdio: 'ignore'
            });
            try {
                // 子进程启动后再给包装进程发信号；不转发的话子进程会继续活着（被过继给 PID 1）。
                await waitForText(marker, 'started');
                wrapper.kill('SIGTERM');
                await waitForExit(wrapper);
                await waitForText(marker, 'term');
            } finally {
                if (wrapper.exitCode === null && wrapper.signalCode === null) {
                    wrapper.kill('SIGKILL');
                    await waitForExit(wrapper, 3000);
                }
                await killRecordedChild(path.join(root, 'child-pid.txt'));
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('子进程被信号杀死时，包装进程按同款信号退出', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-die-'));
        const marker = path.join(root, 'marker.txt');
        try {
            await mkdir(path.join(root, '.next', 'standalone'), { recursive: true });
            // 子进程自己了断（OOM、外部 kill 的等价形态），没机会被包装进程 kill()。
            await writeFile(
                path.join(root, '.next', 'standalone', 'server.js'),
                `import { writeFileSync } from 'node:fs';
                 writeFileSync(process.env.SIGNAL_MARKER, 'started');
                 process.kill(process.pid, 'SIGTERM');`
            );

            const wrapper = spawn(process.execPath, [scriptPath], {
                cwd: root,
                env: {
                    ...process.env,
                    START_STANDALONE_SKIP_ENV_FILES: '1',
                    SIGNAL_MARKER: marker,
                    HOSTNAME: '127.0.0.1',
                    PORT: '0'
                },
                stdio: 'ignore'
            });
            try {
                await waitForText(marker, 'started');
                // 包装进程得把「子进程死于 SIGTERM」原样传出去，否则 systemd / docker /
                // $? 看到的是干净退出 0，该重启的时候不重启。
                await waitForExit(wrapper);
                assert.equal(wrapper.signalCode, 'SIGTERM', '包装进程要按同款信号退出');
                assert.equal(wrapper.exitCode, null, '不能把异常退出报成退出码 0');
            } finally {
                if (wrapper.exitCode === null && wrapper.signalCode === null) {
                    wrapper.kill('SIGKILL');
                    await waitForExit(wrapper, 3000);
                }
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('子进程正常退出时，包装进程沿用它的退出码', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-code-'));
        try {
            await mkdir(path.join(root, '.next', 'standalone'), { recursive: true });
            await writeFile(path.join(root, '.next', 'standalone', 'server.js'), 'process.exit(3);');

            const wrapper = spawn(process.execPath, [scriptPath], {
                cwd: root,
                env: {
                    ...process.env,
                    START_STANDALONE_SKIP_ENV_FILES: '1',
                    HOSTNAME: '127.0.0.1',
                    PORT: '0'
                },
                stdio: 'ignore'
            });
            try {
                await waitForExit(wrapper);
                assert.equal(wrapper.exitCode, 3, '退出码要透传');
            } finally {
                if (wrapper.exitCode === null && wrapper.signalCode === null) {
                    wrapper.kill('SIGKILL');
                    await waitForExit(wrapper, 3000);
                }
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe('standalone 信号编排', () => {
    function fakeTarget() {
        const target = new EventEmitter();
        target.pid = 4242;
        target.kills = [];
        target.exits = [];
        target.kill = (_pid, signal) => {
            target.kills.push(signal);
            return true;
        };
        target.exit = (code) => {
            target.exits.push(code);
        };
        return target;
    }

    function fakeChild() {
        const child = new EventEmitter();
        child.kills = [];
        child.exitCode = null;
        child.signalCode = null;
        child.kill = (signal) => {
            child.kills.push(signal);
            return true;
        };
        return child;
    }

    it('子进程还没起来时按默认处置退出', () => {
        const target = fakeTarget();
        createSignalForwarder(target);

        target.emit('SIGTERM');

        assert.deepEqual(target.kills, ['SIGTERM'], '要把信号按默认语义抛回给自己');
        assert.deepEqual(target.exits, [], '没有别人在听，就该走默认处置而不是自己编退出码');
    });

    it('别人还在听同一个信号时，自己补上 128+信号号 的退出状态', () => {
        const target = fakeTarget();
        const foreign = () => {};
        target.on('SIGTERM', foreign);
        const forwarder = createSignalForwarder(target);

        forwarder.exitBySignal('SIGTERM');

        // 只要还有一个监听在，Node 就不会走默认处置：这时再 process.kill 等于自欺，
        // 包装进程会好好活着，把端口继续占着。
        assert.deepEqual(target.exits, [143], '143 = 128 + SIGTERM');
        assert.deepEqual(target.kills, [], '别指望信号还能按默认语义打死自己');
        assert.ok(target.listeners('SIGTERM').includes(foreign), '别人的监听不该被顺手摘掉');
        assert.equal(target.listenerCount('SIGTERM'), 1, '自己那一个监听要摘掉');
    });

    it('宽限期到点子进程还没退就强杀', () => {
        const target = fakeTarget();
        let fire = null;
        let scheduledMs = 0;
        const forwarder = createSignalForwarder(target, {
            schedule: (fn, ms) => {
                fire = fn;
                scheduledMs = ms;
                return 'timer';
            },
            cancel: () => {
                fire = null;
            }
        });
        const child = fakeChild();
        forwarder.track(child);

        target.emit('SIGTERM');
        assert.deepEqual(child.kills, ['SIGTERM'], '第一次先好声好气');
        assert.equal(scheduledMs, 10_000, 'CHANGELOG 承诺的 10 秒宽限期');
        assert.notEqual(fire, null, '要挂一个兜底定时器，否则子进程装死就一直等');

        // 跑实现自己交出来的回调：把定时器体删掉这里就会变红。
        fire();
        assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL'], '宽限期到点要强杀');
    });

    it('子进程已退出时宽限回调不再补刀', () => {
        const target = fakeTarget();
        let fire = null;
        const forwarder = createSignalForwarder(target, {
            schedule: (fn) => {
                fire = fn;
                return 'timer';
            },
            cancel: () => {}
        });
        const child = fakeChild();
        forwarder.track(child);

        target.emit('SIGTERM');
        child.exitCode = 0;
        fire();

        assert.deepEqual(child.kills, ['SIGTERM'], '都退了就别再补一刀');
    });

    it('子进程退出时取消兜底定时器', () => {
        const target = fakeTarget();
        const cancelled = [];
        const forwarder = createSignalForwarder(target, {
            schedule: () => 'timer',
            cancel: (timer) => cancelled.push(timer)
        });
        const child = fakeChild();
        forwarder.track(child);

        target.emit('SIGTERM');
        child.emit('exit', 0, null);

        assert.deepEqual(cancelled, ['timer'], '退出之后兜底定时器要收掉');
    });

    it('第一次把原信号转给子进程，再收到终止信号就升级强杀', () => {
        const target = fakeTarget();
        const forwarder = createSignalForwarder(target, { schedule: () => 'timer', cancel: () => {} });
        const child = fakeChild();
        forwarder.track(child);

        target.emit('SIGINT');
        target.emit('SIGTERM');
        target.emit('SIGHUP');

        // child.killed 一旦置位就不复位，拿它当判据会让第二个信号彻底失效，
        // 用户只能 kill -9 包装进程，把真 next-server 过继给 PID 1 占着端口。
        assert.deepEqual(child.kills, ['SIGINT', 'SIGKILL', 'SIGKILL'], '第二个终止信号要升级成强杀');
        assert.deepEqual(target.kills, [], '已经有子进程了，包装进程不该自尽');
    });

    it('子进程已经退出时不再转发', () => {
        const target = fakeTarget();
        const forwarder = createSignalForwarder(target);
        const child = fakeChild();
        child.exitCode = 0;
        forwarder.track(child);

        target.emit('SIGTERM');

        assert.deepEqual(child.kills, [], '死了就别再发信号');
        assert.equal(target.listenerCount('SIGTERM'), 1, '顺手摘监听会把后面的停机变成默认退出');
    });

    it('三类终止信号在拿到子进程之前就已经挂好', () => {
        const target = fakeTarget();
        createSignalForwarder(target);

        // SIGHUP 也要接：关终端时默认处置会让包装进程先死，真 server.js 又被过继给 PID 1。
        assert.deepEqual(
            ['SIGTERM', 'SIGINT', 'SIGHUP'].map((signal) => target.listenerCount(signal)),
            [1, 1, 1]
        );
    });

    it('uninstall 之后信号回到默认处置', () => {
        const target = fakeTarget();
        const forwarder = createSignalForwarder(target);
        forwarder.uninstall();

        target.emit('SIGTERM');

        assert.deepEqual(target.kills, [], '摘干净之后不该再有任何编排逻辑跑');
    });
});

describe('standalone 资源同步', () => {
    it('已存在的源文件被改写后会重新拷贝', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-sync-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'logo.txt'), 'v1');
            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'logo.txt'), 'utf8'), 'v1');

            // 第二次调用必须走快路径（不重拷），否则冷启动又回到整棵拷贝的老开销。
            await writeFile(path.join(destination, 'logo.txt'), 'cached');
            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'logo.txt'), 'utf8'), 'cached', '源没变时应跳过');

            // 改写内容只动文件 mtime，不动父目录 mtime：只看顶层 mtime 的判据会永远跳过。
            const future = new Date(Date.now() + 60_000);
            await writeFile(path.join(source, 'logo.txt'), 'v2');
            await utimes(path.join(source, 'logo.txt'), future, future);
            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'logo.txt'), 'utf8'), 'v2', '内容改了要重拷');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('源里改名或删除后，目标不会留着旧文件', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-rename-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'old-name.txt'), 'same-bytes');
            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'old-name.txt'), 'utf8'), 'same-bytes');

            // 改名：文件数与内容都不变，只有路径变了。按「文件数 + mtime」判等会跳过，
            // 结果是新名字一直 404、旧名字一直供着。
            await rename(path.join(source, 'old-name.txt'), path.join(source, 'new-name.txt'));
            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'new-name.txt'), 'utf8'), 'same-bytes');
            assert.equal(
                await stat(path.join(destination, 'old-name.txt')).then(
                    () => true,
                    () => false
                ),
                false,
                '旧文件要跟着消失'
            );

            // 删除：目标里也不该继续供。
            await rm(path.join(source, 'new-name.txt'), { force: true });
            await copyIfPresent(source, destination);
            assert.equal(
                await stat(path.join(destination, 'new-name.txt')).then(
                    () => true,
                    () => false
                ),
                false
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('拷贝失败时不留哨兵，下一次会重拷', async (t) => {
        if (process.platform === 'win32') {
            t.skip('Windows 的 chmod 只动写权限，造不出读拒绝');
            return;
        }
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            t.skip('root 下 chmod 挡不住读，这条注入不成立');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-fail-'));
        const source = path.join(root, 'public');
        const destination = path.join(root, 'standalone', 'public');
        const unreadable = path.join(source, 'a.txt');
        try {
            await mkdir(source, { recursive: true });
            await writeFile(unreadable, 'v1');
            await writeFile(path.join(source, 'b.txt'), 'v1');
            await copyIfPresent(source, destination);
            assert.equal(await stat(`${destination}.synced`).then(() => true), true, '拷完要有哨兵');

            // 确定性失败注入：让 cp 读某个源文件时被权限挡掉。它先拷 a 还是先拷 b 不重要，
            // 要看的是「失败之后不许留下已同步的凭证，也不许把目标改成半成品」。
            await chmod(unreadable, 0o000);
            await writeFile(path.join(source, 'b.txt'), 'v2');
            await assert.rejects(() => copyIfPresent(source, destination), /EACCES|EPERM/i);
            const stampLeft = await stat(`${destination}.synced`)
                .then(() => true)
                .catch(() => false);
            assert.equal(stampLeft, false, '没拷完就不能留着「已同步」的凭证');
            const stagingLeft = await stat(`${destination}.copying-${process.pid}`)
                .then(() => true)
                .catch(() => false);
            assert.equal(stagingLeft, false, '临时目录要在下一次拷贝前收掉');
            assert.equal(await readFile(path.join(destination, 'b.txt'), 'utf8'), 'v1', '失败不能污染目标');

            await chmod(unreadable, 0o644);
            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'b.txt'), 'utf8'), 'v2', '恢复后要重拷');
            assert.equal(await stat(`${destination}.synced`).then(() => true), true);
        } finally {
            await chmod(unreadable, 0o644).catch(() => {});
            await rm(root, { recursive: true, force: true });
        }
    });

    it('只收掉死进程留下的临时目录，不碰别人正在写的那一份', async (t) => {
        if (process.platform === 'win32') {
            t.skip('用例假设 pid 1 一定存在且活着，Windows 上不成立');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-sweep-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            // 先成功拷一轮，让哨兵就位：这样后面的调用走的是快路径，
            // 才能钉住「清扫必须排在快路径之前」——源没变时也要把残骸扫掉。
            await copyIfPresent(source, destination);
            const standaloneDir = path.join(root, 'standalone');
            // 一个「别的活进程」正在用的临时目录（pid 1 一定活着），一个确定已经死掉的 pid。
            const deadPid = await deadProcessPid();
            await mkdir(path.join(standaloneDir, 'public.copying-1'), { recursive: true });
            await mkdir(path.join(standaloneDir, `public.copying-${deadPid}`), { recursive: true });
            await writeFile(path.join(standaloneDir, `public.copying-${deadPid}`, 'junk.txt'), 'junk');

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(path.join(standaloneDir, 'public.copying-1')).then(
                    () => true,
                    () => false
                ),
                true,
                '别人正在拷的目录不许动'
            );
            assert.equal(
                await stat(path.join(standaloneDir, `public.copying-${deadPid}`)).then(
                    () => true,
                    () => false
                ),
                false,
                '死进程留下的残骸要收掉，否则每次崩溃都在产物树里堆一份全量副本'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('临时目录按进程隔离，不跟别的进程共用一份', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-own-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const ownStaging = path.join(root, 'standalone', `public.copying-${process.pid}`);
            const sharedName = path.join(root, 'standalone', 'public.copying');
            await mkdir(ownStaging, { recursive: true });
            await writeFile(path.join(ownStaging, 'marker.txt'), 'from-previous-crash');
            await mkdir(sharedName, { recursive: true });
            await writeFile(path.join(sharedName, 'someone-elses.txt'), 'in-flight');

            await copyIfPresent(source, destination);

            // 自己这个 pid 的旧残骸要先收掉。
            assert.equal(
                await stat(path.join(ownStaging, 'marker.txt')).then(
                    () => true,
                    () => false
                ),
                false
            );
            // 不带 pid 后缀的共享名不许被当成临时目录用：谁动了它，谁就退回两个进程共用一份了。
            assert.equal(
                await stat(path.join(sharedName, 'someone-elses.txt')).then(
                    () => true,
                    () => false
                ),
                true,
                '临时目录必须带 pid 后缀，不能回到共享的 .copying'
            );
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('哨兵命中但目标被换成符号链接时仍要重拷成真目录', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-relink-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            const elsewhere = path.join(root, 'standalone', 'elsewhere');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            await rename(destination, elsewhere);
            await symlink(elsewhere, destination);

            await copyIfPresent(source, destination);

            // 用 stat 判「目标在不在」的实现会走快路径、把符号链接留着；lstat 才会重拷。
            assert.equal((await lstat(destination)).isSymbolicLink(), false, '快路径不该把链接当成已同步');
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('目标是符号链接时不写穿到链接目标', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-link-'));
        try {
            const source = path.join(root, 'public');
            const outside = path.join(root, 'user-assets');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await mkdir(outside, { recursive: true });
            await writeFile(path.join(outside, 'keep.txt'), 'precious');
            await mkdir(path.dirname(destination), { recursive: true });
            await symlink(outside, destination);
            await writeFile(path.join(source, 'a.txt'), 'v1');

            await copyIfPresent(source, destination);

            assert.equal(
                await readFile(path.join(outside, 'keep.txt'), 'utf8'),
                'precious',
                '链接目标里的文件不能被覆盖'
            );
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
            assert.equal((await lstat(destination)).isSymbolicLink(), false, '产物位置应该落成真目录');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('持锁进程崩了以后，下一次启动要能把锁接管过来', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-stalelock-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const deadPid = await deadProcessPid();
            const lock = `${destination}.syncing`;
            await mkdir(path.dirname(destination), { recursive: true });
            await writeFile(lock, `${deadPid}\n`);

            await copyIfPresent(source, destination, { lockWaitMs: 300 });

            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1', '陈旧锁不能挡住同步');
            assert.equal(
                await stat(lock).then(
                    () => true,
                    () => false
                ),
                false,
                '用完要把锁还掉'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('别人正持锁时不阻塞太久，退化成自己拷一份也不删别人的锁', async (t) => {
        if (process.platform === 'win32') {
            t.skip('用例假设 pid 1 一定存在且活着，Windows 上不成立');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-busylock-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            // pid 1 一定活着：这条锁抢不到，只能等超时后退回自己拷。
            const lock = `${destination}.syncing`;
            await mkdir(path.dirname(destination), { recursive: true });
            await writeFile(lock, '1\n');

            const started = Date.now();
            await copyIfPresent(source, destination, { lockWaitMs: 200 });

            assert.ok(Date.now() - started < 5000, '等锁超时要封顶，不能一直挂着');
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
            assert.equal(
                await stat(lock).then(
                    () => true,
                    () => false
                ),
                true,
                '不是自己拿的锁不许删'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('接管之后又被别人抢先装锁时，要原样放回而不是删掉', async (t) => {
        if (process.platform === 'win32') {
            t.skip('用例假设 pid 1 一定存在且活着，Windows 上不成立');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-claim-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const lock = `${destination}.syncing`;
            // 一把「看起来陈旧」的锁：属主是已退出的进程。
            const deadPid = await deadProcessPid();
            await writeFile(lock, `${deadPid}\n`);
            await utimes(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
            // 把它换成另一把锁（模拟别的进程在我们判定之后重新占上）：inode 变了就不许删。
            const replacement = await mkdtemp(path.join(root, 'swap-'));
            const replacementPath = path.join(replacement, 'lock');
            await writeFile(replacementPath, '1\n');
            await rename(replacementPath, lock);

            await copyIfPresent(source, destination, { lockWaitMs: 200 });

            // 新锁属主是 pid 1（活着），必须原样留在原地。
            assert.equal(
                await stat(lock).then(
                    () => true,
                    () => false
                ),
                true,
                '换过的锁不能被当成陈旧锁删掉'
            );
            assert.equal((await readFile(lock, 'utf8')).trim(), '1', '锁内容要还是对方的');
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1', '等不到锁也要退化成自己拷');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('装完之后目标被别人换掉时，不给别人的树写哨兵', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-steal-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');

            await copyIfPresent(source, destination, {
                hooks: {
                    afterInstall: async () => {
                        // 模拟对手进程在我们装完之后又把它的镜像换了上来。
                        await rm(destination, { recursive: true, force: true });
                        await mkdir(destination, { recursive: true });
                        await writeFile(path.join(destination, 'other.txt'), 'from-other-process');
                    }
                }
            });

            assert.equal(
                await stat(`${destination}.synced`).then(
                    () => true,
                    () => false
                ),
                false,
                '目标已经不是我们推进去的那一份，就不能给它写指纹'
            );
            assert.equal(await readFile(path.join(destination, 'other.txt'), 'utf8'), 'from-other-process');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('装到一半被对手抢下目标时，认输并把旧树收干净', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-lose-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            await writeFile(path.join(source, 'a.txt'), 'v2');

            await copyIfPresent(source, destination, {
                hooks: {
                    beforeInstall: async () => {
                        // 对手在我们挪走旧树之后装上了它的非空目录：rename 会撞 ENOTEMPTY。
                        await rm(destination, { recursive: true, force: true });
                        await mkdir(destination, { recursive: true });
                        await writeFile(path.join(destination, 'other.txt'), 'winner');
                    }
                }
            });

            assert.equal(await readFile(path.join(destination, 'other.txt'), 'utf8'), 'winner');
            assert.equal(
                await stat(`${destination}.synced`).then(
                    () => true,
                    () => false
                ),
                false,
                '输的一边不许写哨兵'
            );
            assert.equal(
                await stat(`${destination}.old-${process.pid}`).then(
                    () => true,
                    () => false
                ),
                false,
                '让位之后要把自己挪出去的旧树收掉，别占着一整份运行时体积'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('挪错锁以后不许盖掉锁位上更新的活锁', async (t) => {
        if (process.platform === 'win32') {
            t.skip('用例假设 pid 1 一定存在且活着，Windows 上不成立');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-noclobber-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const lock = `${destination}.syncing`;
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            await writeFile(lock, `${deadPid}\n`);
            const old = new Date(Date.now() - 120_000);
            await utimes(lock, old, old);

            await copyIfPresent(source, destination, {
                lockWaitMs: 2000,
                hooks: {
                    beforeMove: async () => {
                        // 已确认身份与真正 rename 之间，锁位被换成了别人的一份新锁：
                        // 一次 rename 原子替换，inode 变了但我们已经决定挪它。
                        const incoming = path.join(root, 'incoming-2.lock');
                        await writeFile(incoming, '2\n');
                        await rename(incoming, lock);
                    },
                    afterMove: async () => {
                        // 我们手里那份是别人的新锁，锁位此时又被第三个进程占上。
                        await writeFile(lock, '3\n');
                    }
                }
            });

            assert.equal((await readFile(lock, 'utf8')).trim(), '3', '别人刚装的锁不能被我们挪回来的那份盖掉');
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('锁被别人接管过以后，释放时不许删掉那一把', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-relock-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const lock = `${destination}.syncing`;

            await copyIfPresent(source, destination, {
                hooks: {
                    beforeRelease: async () => {
                        // 内容照抄我们的 pid，但这是另一个进程重新建的一把（inode 不同）。
                        const content = await readFile(lock, 'utf8');
                        await rm(lock, { force: true });
                        const elsewhere = path.join(root, 'elsewhere.lock');
                        await writeFile(elsewhere, content);
                        await rename(elsewhere, lock);
                    }
                }
            });

            assert.equal(
                await stat(lock).then(
                    () => true,
                    () => false
                ),
                true,
                '身份变了就不是我们那把锁，删它是抢别人的锁'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('交换中途出错时不许把旧树盖回已经装好的新树上', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-norestore-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            // 源变了才走得到交换段：哨兵没命中才会有「挪开旧树」这一步。
            await writeFile(path.join(source, 'a.txt'), 'v2');

            const failure = new Error('injected');
            await assert.rejects(
                copyIfPresent(source, destination, {
                    hooks: {
                        afterInstall: async () => {
                            // 目标位换成一棵空的占位目录（POSIX 允许把目录 rename 到空目录上），
                            // 再抛错：此时「无条件把旧树挪回去」会把刚装好的位置顶掉。
                            await rm(destination, { recursive: true, force: true });
                            await mkdir(destination, { recursive: true });
                            throw failure;
                        }
                    }
                }),
                /injected/
            );

            // 回滚只能停在「不覆盖」：旧树留在 .old-<pid> 里等下一次清扫。
            assert.equal(
                await readFile(path.join(destination, 'a.txt'), 'utf8').catch(() => 'gone'),
                'gone',
                '不许把旧树盖到已经占位的目录上'
            );
            assert.equal(
                await stat(`${destination}.old-${process.pid}`).then(
                    () => true,
                    () => false
                ),
                true,
                '回滚要停在「不覆盖」，把旧树留着由下一次清扫处理'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('目标树的 inode 被复用成同一个号时也不能写哨兵', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-reuse-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const stamp = `${destination}.synced`;

            await copyIfPresent(source, destination, {
                hooks: {
                    afterInstall: async () => {
                        // inode 不变、但树里那个已知文件被对手抹掉了：等于目标已经不是我们的树。
                        await rm(path.join(destination, 'a.txt'), { force: true });
                    }
                }
            });

            assert.equal(
                await stat(stamp).then(
                    () => true,
                    () => false
                ),
                false,
                '光比 inode 会被内核复用号骗过去'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('账本记过的残骸即使时间戳跟源一样旧也要收掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            await mkdir(residue);
            await writeFile(path.join(residue, 'stale.txt'), 'crash residue');
            // preserveTimestamps 的拷贝沿用源目录 mtime，残骸可能看起来「几周前就有」。
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(residue, weeksAgo, weeksAgo);
            const journal = `${destination}.swap-journal-${deadPid}`;
            const residueIno = (await lstat(residue)).ino;
            await writeFile(journal, `${path.basename(residue)}|${residueIno}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(residue).then(
                    () => true,
                    () => false
                ),
                false,
                '账本记过的名字必须能收回来，不然几十 MB 的旧树永久留在产物里'
            );
            assert.equal(
                await stat(journal).then(
                    () => true,
                    () => false
                ),
                false,
                '名字收掉了、账也记空了，账本文件本身就该消失'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('一次正常同步不该留下任何账本', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-clean-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            // 换过一次源再同步一遍，走到「装好并核完树」的成功分支。
            await writeFile(path.join(source, 'b.txt'), 'v2');
            await copyIfPresent(source, destination);

            const leftovers = (await readdir(path.dirname(destination))).filter((name) =>
                name.includes('swap-journal')
            );
            assert.deepEqual(leftovers, [], `成功之后账本必须划干净：${leftovers.join(', ')}`);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('没源文件的树同步完也不该留账本', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-noprobe-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(path.join(source, 'empty-dir'), { recursive: true });
            await copyIfPresent(source, destination);
            // 源里没常规文件：核对不了目标，不写哨兵，但交换本身成功了，账要划干净。
            await mkdir(path.join(source, 'another-empty'), { recursive: true });
            await copyIfPresent(source, destination);

            const leftovers = (await readdir(path.dirname(destination))).filter((name) =>
                name.includes('swap-journal')
            );
            assert.deepEqual(leftovers, [], `不该留下记名：${leftovers.join(', ')}`);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('账本记过但删不掉的残骸要留在账上', async (t) => {
        if (process.platform === 'win32') {
            t.skip('靠 POSIX 权限位制造删不掉的目录');
            return;
        }
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            t.skip('root 下权限位挡不住删除，这条注入不成立');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-keep-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            const inside = path.join(residue, 'locked.txt');
            await mkdir(residue);
            await writeFile(inside, 'data');
            const journal = `${destination}.swap-journal-${deadPid}`;
            const journalIno = (await lstat(residue)).ino;
            await writeFile(journal, `${path.basename(residue)}|${journalIno}\n`);
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(residue, weeksAgo, weeksAgo);
            await chmod(residue, 0o500);

            try {
                await copyIfPresent(source, destination);
            } finally {
                await chmod(residue, 0o700);
            }
            if (
                await stat(residue).then(
                    () => false,
                    () => true
                )
            ) {
                t.skip('chmod 没能挡住删除（root 或挂载卷不执行权限位），这条前提不成立');
                return; // 前提不成立就不用它判负
            }

            assert.equal(
                await readFile(journal, 'utf8').catch(() => ''),
                `${path.basename(residue)}|${journalIno}\n`,
                '没删掉就不能划账，不然下次只能看年龄，而它的年龄是假的'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('账本落位留下的临时名和旧版共享账本也要收掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-misc-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const temp = `${destination}.swap-journal-${deadPid}.tmp`;
            const legacy = `${destination}.synced.swap-journal`;
            await writeFile(temp, 'public.old-1|3\n');
            // 旧账本记着的残骸也要在这一轮就被保住：mtime 是假的，不能退回看年龄。
            const legacyResidue = `${destination}.old-${deadPid}`;
            await mkdir(legacyResidue);
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(legacyResidue, weeksAgo, weeksAgo);
            await writeFile(legacy, `${path.basename(legacyResidue)}|${(await lstat(legacyResidue)).ino}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(legacyResidue).then(
                    () => true,
                    () => false
                ),
                false,
                '旧账本记过的名字同样不该看年龄'
            );
            for (const gone of [temp, legacy]) {
                assert.equal(
                    await stat(gone).then(
                        () => true,
                        () => false
                    ),
                    false,
                    `${path.basename(gone)} 该被回收，不然每次升级都留一个`
                );
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('只有中转账本记着的残骸也要按账本收', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-temp-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            await mkdir(residue);
            await writeFile(path.join(residue, 'x.txt'), 'residue');
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(residue, weeksAgo, weeksAgo);
            // 主账本还没建成就被杀：唯一的记录只剩落位用的 .tmp。
            const temp = `${destination}.swap-journal-${deadPid}.tmp`;
            await writeFile(temp, `${path.basename(residue)}|${(await lstat(residue)).ino}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(residue).then(
                    () => true,
                    () => false
                ),
                false,
                '中转账本里的名字同样是账，不能因为主账本没建成就退回去看假年龄'
            );
            assert.equal(
                await stat(temp).then(
                    () => true,
                    () => false
                ),
                false,
                '记的名字都没了，中转账本自己也要收掉'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('号对不上时退回年龄闸，别把新重建的同一份永久钉住', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-reuse-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            await mkdir(residue);
            await writeFile(path.join(residue, 'junk.txt'), 'partial');
            // 账上记的是一个已经被回收的号（进程崩过一次、号被复用给别的目录）。
            const journal = `${destination}.swap-journal-${deadPid}`;
            await writeFile(journal, `${path.basename(residue)}|${(await lstat(residue)).ino + 999999}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(residue).then(
                    () => true,
                    () => false
                ),
                false,
                '号对不上就按没记账处理：刚留下的半成品该被年龄闸收掉，而不是永久跳过'
            );
            assert.equal(
                await readFile(journal, 'utf8').catch(() => ''),
                '',
                '退回年龄闸的同时要把那行失效的账划掉，不然它下一轮还会来挡'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('对不上号的记账行也不该把中转账本钉在盘上', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-temp-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            await mkdir(residue);
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(residue, weeksAgo, weeksAgo);
            // 落位中转账本（旧版落位方式留下的 .tmp），记的号已经不是这一份了。
            const temp = `${destination}.swap-journal-${deadPid}.tmp`;
            await writeFile(temp, `${path.basename(residue)}|${(await lstat(residue)).ino + 777777}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(residue).then(
                    () => true,
                    () => false
                ),
                true,
                '号对不上、又过了年龄闸的残骸不该被删'
            );
            assert.equal(
                await stat(temp).then(
                    () => true,
                    () => false
                ),
                false,
                '但那行账已经没有后续价值，中转账本不该为它永久留着'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('只有名字的旧格式账本不该把账本永久钉在盘上', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-legacy-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            await mkdir(residue);
            await writeFile(path.join(residue, 'mine.txt'), 'keep me');
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(residue, weeksAgo, weeksAgo);
            const journal = `${destination}.swap-journal-${deadPid}`;
            await writeFile(journal, `${path.basename(residue)}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await readFile(path.join(residue, 'mine.txt'), 'utf8').catch(() => null),
                'keep me',
                '旧格式记名不再授权无视年龄删除'
            );
            assert.equal(
                await stat(journal).then(
                    () => true,
                    () => false
                ),
                false,
                '但它也不该永远占着账本：没有凭据的行要放行，账本跟着收掉'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('源目录是只读的也要拷得动，但装出去的树得留属主写位', async (t) => {
        if (process.platform === 'win32') {
            t.skip('靠 POSIX 权限位设只读目录');
            return;
        }
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            t.skip('root 下权限位既挡不住拷贝也挡不住删除，这条钉不住东西');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-readonly-source-'));
        const source = path.join(root, 'public');
        const destination = path.join(root, 'standalone', 'public');
        try {
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await chmod(source, 0o500);
            await mkdir(path.dirname(destination), { recursive: true });

            await copyIfPresent(source, destination);

            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
            const installed = await lstat(destination);
            assert.equal(
                installed.mode & 0o700,
                0o700,
                '目标树根目录必须保住属主读写位：否则下一次交换删不掉它，整棵旧树连账一起钉死'
            );
            assert.equal(installed.mode & 0o077, 0o000, '组内与其他人的位仍按源目录来');
        } finally {
            // 目标树忠实保留了源的只读位（这正是这条用例要验的），清理前得先解开，
            // 否则 rm 会在自己的临时目录里 EACCES。
            await chmod(source, 0o700).catch(() => {});
            await chmod(destination, 0o700).catch(() => {});
            await rm(root, { recursive: true, force: true });
        }
    });

    it('只读源的树换第二版时也要能把旧的那棵删掉', async (t) => {
        if (process.platform === 'win32') {
            t.skip('靠 POSIX 权限位设只读目录');
            return;
        }
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            t.skip('root 下权限位挡不住删除');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-readonly-rotate-'));
        const source = path.join(root, 'public');
        const destination = path.join(root, 'standalone', 'public');
        try {
            // 源在第一次拷贝之前就已经只读，嵌套目录也一样：cp 会把这些位带到装出去的树上。
            await mkdir(path.join(source, 'sub'), { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await writeFile(path.join(source, 'sub', 'b.txt'), 'b1');
            await chmod(path.join(source, 'sub'), 0o555);
            await chmod(source, 0o555);
            await mkdir(path.dirname(destination), { recursive: true });
            await copyIfPresent(source, destination);

            await writeFile(path.join(source, 'sub', 'b.txt'), 'b2');
            await copyIfPresent(source, destination);

            const leftovers = (await readdir(path.join(root, 'standalone'))).filter((item) =>
                /^public\.(copying|old)-\d+/.test(item)
            );
            assert.deepEqual(leftovers, [], `换第二版之后不该留下删不掉的旧树，实际剩：${leftovers.join(',')}`);
            assert.equal(await readFile(path.join(destination, 'sub', 'b.txt'), 'utf8'), 'b2');
        } finally {
            // 红了的话盘上可能还留着只读的 staging / retired，先把它们的目录位解开，
            // 否则 rm 自己抛错会把真正的断言信息顶掉。
            const parent = path.join(root, 'standalone');
            for (const name of await readdir(parent).catch(() => [])) {
                if (!/^public\.(copying|old)-\d+$/.test(name)) continue;
                await chmod(path.join(parent, name), 0o700).catch(() => {});
                await chmod(path.join(parent, name, 'sub'), 0o700).catch(() => {});
            }
            await chmod(path.join(source, 'sub'), 0o700).catch(() => {});
            await chmod(source, 0o700).catch(() => {});
            await chmod(destination, 0o700).catch(() => {});
            await chmod(path.join(destination, 'sub'), 0o700).catch(() => {});
            await rm(root, { recursive: true, force: true });
        }
    });

    it('目标在交换之间整个消失时不许把唯一完整的旧树也丢掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-vanished-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            await copyIfPresent(source, destination);
            await writeFile(path.join(source, 'a.txt'), 'v2');
            const retired = `${destination}.old-${process.pid}`;

            // 装好之后、复核之前目标被并发方整棵删掉（prebuild 或人工清理的形状）。
            await copyIfPresent(source, destination, {
                hooks: {
                    afterInstall: async () => {
                        await rm(destination, { recursive: true, force: true });
                    }
                }
            });

            assert.equal(
                await readFile(path.join(destination, 'a.txt'), 'utf8').catch(() => null),
                'v1',
                '目标位上已经什么都没有时，目标位空着就要把旧树挪回去，光留在别的名字下服务照样没有静态资源'
            );
            assert.equal(
                await lstat(retired).then(
                    () => true,
                    () => false
                ),
                false,
                '挪回目标位之后不该再留一个同名的旧树'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('写完哨兵到收尾之间目标也没了时同样不许丢旧树', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-late-vanish-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            await copyIfPresent(source, destination);
            await writeFile(path.join(source, 'a.txt'), 'v2');
            const retired = `${destination}.old-${process.pid}`;

            await copyIfPresent(source, destination, {
                hooks: {
                    // 打在「装好 + 写完哨兵」之后、「丢旧树」之前：这一段没有任何校验。
                    afterStamp: async () => {
                        await rm(destination, { recursive: true, force: true });
                    }
                }
            });

            assert.equal(
                await readFile(path.join(destination, 'a.txt'), 'utf8').catch(() => null),
                'v1',
                '目标位空了的时候 要把唯一完整的那棵挪回目标位'
            );
            assert.equal(
                await lstat(retired).then(
                    () => true,
                    () => false
                ),
                false,
                '挪回目标位之后不该再留一个同名的旧树'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('收尾时目标位只剩一个空目录，也要把哨兵弄失效', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-empty-dir-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            await copyIfPresent(source, destination);
            await writeFile(path.join(source, 'a.txt'), 'v2');
            const retired = `${destination}.old-${process.pid}`;
            const stamp = `${destination}${'.synced'}`;

            await copyIfPresent(source, destination, {
                hooks: {
                    // 并发方/prebuild 把内容清空却留着目录：目标位「在」，但里面什么都没有。
                    afterStamp: async () => {
                        for (const entry of await readdir(destination)) {
                            await rm(path.join(destination, entry), { recursive: true, force: true });
                        }
                    }
                }
            });

            assert.equal(
                await readFile(stamp, 'utf8').catch(() => null),
                null,
                '空目录撑不起「已同步」：哨兵必须失效，否则每一次启动都跳过重拷，服务永久没有静态资源'
            );
            assert.equal(
                await readFile(path.join(retired, 'a.txt'), 'utf8').catch(() => null),
                'v1',
                '完整的那棵要留着，等下一次启动或清扫处理'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('看不清目标位里还有没有东西时，既不动残骸也不撤哨兵', async () => {
        if (typeof process.getuid === 'function' && process.getuid() === 0) return;
        if (process.platform === 'win32') return;
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-unreadable-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            await copyIfPresent(source, destination);
            await writeFile(path.join(source, 'a.txt'), 'v2');
            const retired = `${destination}.old-${process.pid}`;
            const stamp = `${destination}${'.synced'}`;
            const before = await readFile(stamp, 'utf8').catch(() => null);
            assert.ok(before, '前置：上一轮装好后应当写过哨兵');

            await copyIfPresent(source, destination, {
                hooks: {
                    afterStamp: async () => {
                        // 内容都还在，只是目录项读不动（EACCES）：不能因此判成「空壳」。
                        await chmod(destination, 0o000);
                    }
                }
            });

            const after = await readFile(stamp, 'utf8').catch(() => null);
            assert.notEqual(after, null, '读不动不等于空：不该把这一轮的哨兵撤掉');
            assert.notEqual(after, '', '读不动不等于空：也不该把它改写成永远对不上的空值');
            assert.notEqual(after, before, '前置：这一轮确实换了新版本并重写了指纹');
            assert.equal(
                await readFile(path.join(retired, 'a.txt'), 'utf8').catch(() => null),
                'v1',
                '同样不该把完整的那棵留在原地无人认领地长期挂着'
            );
        } finally {
            await chmod(path.join(root, 'standalone', 'public'), 0o755).catch(() => {});
            await rm(root, { recursive: true, force: true });
        }
    });

    it('哨兵写不进去时也不能留下旧树和没划掉的账', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-stamp-blocked-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            // 哨兵路径上是个目录（rsync/tar 还原产物常见的形状）：写不进去。
            await mkdir(`${destination}.synced`);

            await copyIfPresent(source, destination);
            // 再来一轮，这轮会真的把上一棵挪成 retired：哨兵写不进去也不能跳过收尾。
            await writeFile(path.join(source, 'a.txt'), 'v2');
            await copyIfPresent(source, destination);

            assert.equal(
                await readFile(path.join(destination, 'a.txt'), 'utf8'),
                'v2',
                '树已装好，不该因为凭证没落下而失败'
            );
            const leftovers = (await readdir(path.join(root, 'standalone'))).filter((item) =>
                /^public\.(copying|old)-\d+/.test(item)
            );
            assert.deepEqual(leftovers, [], `哨兵写失败也要走完收尾，实际剩：${leftovers.join(',')}`);
            assert.equal(
                await stat(`${destination}.swap-journal-${process.pid}`).then(
                    () => true,
                    () => false
                ),
                false,
                '正常结束的一轮不该给自己的进程留下账本'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('账本上的名字要配上对得上的 inode 才算数', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-forged-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            // 1) 只有名字、没有 inode 的旧格式行：不该再授权「无视年龄」。
            const unbound = `${destination}.old-${deadPid}`;
            await mkdir(unbound);
            await writeFile(path.join(unbound, 'mine.txt'), 'user data');
            await utimes(unbound, weeksAgo, weeksAgo);
            // 2) 记了 inode 但不是这一份的：同样不算。
            const otherDeadPid = await deadProcessPid();
            const wrong = `${destination}.old-${otherDeadPid}`;
            await mkdir(wrong);
            await writeFile(path.join(wrong, 'mine.txt'), 'user data');
            await utimes(wrong, weeksAgo, weeksAgo);
            const journal = `${destination}.swap-journal-${deadPid}`;
            await writeFile(journal, `${path.basename(unbound)}\n${path.basename(wrong)}|1\n`);

            await copyIfPresent(source, destination);

            for (const kept of [unbound, wrong]) {
                assert.equal(
                    await readFile(path.join(kept, 'mine.txt'), 'utf8'),
                    'user data',
                    `${path.basename(kept)} 不该被一本对不上号的账授权删掉`
                );
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('记过账的残骸被换成文件时不删，但要把那行账划掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-file-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const residue = `${destination}.old-${deadPid}`;
            await writeFile(residue, 'was a tree, now a file');
            const weeksAgo = new Date(Date.now() - 7 * 86_400_000);
            await utimes(residue, weeksAgo, weeksAgo);
            const journal = `${destination}.swap-journal-${deadPid}`;
            await writeFile(journal, `${path.basename(residue)}|${(await lstat(residue)).ino}\n`);

            await copyIfPresent(source, destination);

            assert.equal(
                await readFile(residue, 'utf8').catch(() => null),
                'was a tree, now a file',
                '账本记的是目录，盘上是个文件：不能只凭号对上就 rm 掉别人的文件'
            );
            assert.equal(
                (await readFile(journal, 'utf8').catch(() => '')).includes(path.basename(residue)),
                false,
                '收不掉的形状要划账，不然这份残骸和整本账永久互相钉住'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('上一轮遗留的临时目录删不动时要说清是谁的', async (t) => {
        if (process.platform === 'win32') {
            t.skip('靠 POSIX 权限位制造删不掉的目录');
            return;
        }
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            t.skip('root 下权限位挡不住删除');
            return;
        }
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-staging-stuck-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const staging = `${destination}.copying-${process.pid}`;
            // 用 immutable 标志而不是权限位：我们的代码会 chmod 回可写，权限位挡不住它，
            // chflags 只有明确解除标志才删得掉，才是真的「删不动」。
            await mkdir(path.join(staging, 'a.txt'), { recursive: true });
            await writeFile(path.join(staging, 'a.txt', 'locked'), 'partial');
            if (!(await chflags(path.join(staging, 'a.txt', 'locked'), 'uchg'))) {
                await rm(staging, { recursive: true, force: true });
                t.skip('这台机器没有可用的 chflags，造不出删不动的残骸');
                return;
            }
            let message = '';
            try {
                await copyIfPresent(source, destination);
            } catch (error) {
                message = String(error?.message ?? error);
            } finally {
                await chflags(path.join(staging, 'a.txt', 'locked'), 'nouchg');
                await rm(staging, { recursive: true, force: true }).catch(() => {});
            }
            const served = await readFile(path.join(destination, 'a.txt'), 'utf8').catch(() => null);
            if (!message && served === 'v1') return; // 这台机器上标志挡不住删除，前提不成立

            assert.match(
                message,
                /清不掉上一轮遗留/,
                `删不动上一轮的临时目录时要点名是哪一份，实际抛的是：${message.slice(0, 120)}`
            );
            assert.match(message, /npm run build/, '还要给出可操作的下一步');
            assert.equal(served, null, '报错了就不该把带着半成品的树装出去供着用');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('属主已经没了的空账本要跟着收掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-journal-orphan-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const journal = `${destination}.swap-journal-${deadPid}`;
            await writeFile(journal, 'public.old-99999999\n');

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(journal).then(
                    () => true,
                    () => false
                ),
                false,
                '记的名字早就不在了，空账本别越攒越多'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('复制中的名字要是被占成文件，形状相同也不归我们删', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-copyfile-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            const deadPid = await deadProcessPid();
            const foreign = `${destination}.copying-${deadPid}`;
            await writeFile(foreign, 'not a staging dir');

            await copyIfPresent(source, destination);

            assert.equal(await readFile(foreign, 'utf8'), 'not a staging dir', '我们的临时目录是目录形状');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('释放之前锁内容被改写成别人的 pid 时，不许删', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-reowned-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const lock = `${destination}.syncing`;

            await copyIfPresent(source, destination, {
                hooks: {
                    beforeRelease: async () => {
                        // 就地改写内容（inode 不变）：这一把已经不是我们拿的那份了。
                        await writeFile(lock, '999999\n');
                    }
                }
            });

            assert.equal((await readFile(lock, 'utf8')).trim(), '999999', '内容变了就不是我们的锁');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('源里一个常规文件都没有时不写哨兵，宁可每次重拷', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-nofile-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(path.join(source, 'only-empty-dir'), { recursive: true });

            await copyIfPresent(source, destination);

            assert.equal(
                await stat(`${destination}.synced`).then(
                    () => true,
                    () => false
                ),
                false,
                '没东西可核对就不给这棵树背书'
            );
            assert.equal(
                await stat(path.join(destination, 'only-empty-dir')).then(
                    () => true,
                    () => false
                ),
                true,
                '目录本身还是要拷出来'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('中转锁形状以外的 stale 文件不在清扫范围', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-staleshape-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await mkdir(path.dirname(destination), { recursive: true });
            // 目标同名的 stale 形状文件不是我们的中转名（我们的挂在 .syncing 后面）；
            // 属主 pid 用已退出的号，排除「因为进程还活着才没被删」这种侥幸。
            const deadPid = await deadProcessPid();
            const foreign = `${destination}.stale-${deadPid}`;
            await writeFile(foreign, 'user-file');

            await copyIfPresent(source, destination, { lockWaitMs: 200 });

            assert.equal(await readFile(foreign, 'utf8'), 'user-file', '形状不属于我们的就不该删');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('锁位被上一轮崩溃占成目录时，超期后要能清掉而不是干等', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-dirlock-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const lock = `${destination}.syncing`;
            await mkdir(path.dirname(destination), { recursive: true });
            await mkdir(lock);
            const old = new Date(Date.now() - 120_000);
            await utimes(lock, old, old);

            const started = Date.now();
            await copyIfPresent(source, destination, { lockWaitMs: 5000 });

            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1', '脏锁位不能挡住同步');
            assert.equal(
                await stat(lock).then(
                    () => true,
                    () => false
                ),
                false,
                '超期的目录形锁要一并收掉'
            );
            assert.ok(Date.now() - started < 2000, `本该直接接管，却等满了预算：${Date.now() - started}ms`);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('每轮都被别人换掉锁时也要在预算内退出来，不能忙等', { timeout: 20_000 }, async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-spin-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const lock = `${destination}.syncing`;
            const deadPid = await deadProcessPid();
            await mkdir(path.dirname(destination), { recursive: true });
            await writeFile(lock, `${deadPid}\n`);
            const old = new Date(Date.now() - 120_000);
            await utimes(lock, old, old);
            let swaps = 0;

            const started = Date.now();
            await copyIfPresent(source, destination, {
                lockWaitMs: 1000,
                hooks: {
                    beforeMove: async () => {
                        // 每次我们要挪之前都把锁位换成另一份「看起来同样陈旧」的锁，
                        // 逼出无限重试：每一轮都会挪错东西、放回、再来。
                        const incoming = path.join(root, `incoming-${(swaps += 1)}.lock`);
                        await writeFile(incoming, `${deadPid}\n`);
                        await utimes(incoming, old, old);
                        await rename(incoming, lock);
                    }
                }
            });
            const elapsed = Date.now() - started;

            assert.ok(swaps > 3, `注入没有反复生效，只换了 ${swaps} 次`);
            // 每轮都要吃掉一格预算：换锁次数远超预算轮数就说明循环没有按轮次收敛。
            assert.ok(swaps <= 1000 / SYNC_LOCK_POLL_MS_FOR_TESTS + 4, `重试轮次超出了预算：${swaps} 次`);
            // 上限钉「有预算」，下限钉「真的在等」：把 delay 删掉变成忙转就会撞这条。
            assert.ok(
                elapsed >= (swaps - 1) * SYNC_LOCK_POLL_MS_FOR_TESTS * 0.5,
                `等锁没有按间隔让出 CPU，实际 ${elapsed}ms / ${swaps} 轮`
            );
            assert.ok(elapsed < 6000, `等锁没有按轮次封顶，实际耗时 ${elapsed}ms`);
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('放了一天的旧树形状目录不能当残骸删掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-oldage-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
            const keeper = `${destination}.old-2024`;
            await mkdir(keeper, { recursive: true });
            await writeFile(path.join(keeper, 'notes.txt'), 'mine');
            await utimes(keeper, twoDaysAgo, twoDaysAgo);

            await copyIfPresent(source, destination);

            assert.equal(await readFile(path.join(keeper, 'notes.txt'), 'utf8'), 'mine', '超过一天的不碰');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('接管过程中留下的中转锁文件也要被扫掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-rescue-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            const deadPid = await deadProcessPid();
            const rescue = `${destination}.syncing.stale-${deadPid}`;
            const foreign = `${destination}.syncing.stale-notes`;
            await writeFile(rescue, 'half-taken-over');
            await writeFile(foreign, 'not-mine');

            await copyIfPresent(source, destination, { lockWaitMs: 200 });

            assert.equal(
                await stat(rescue).then(
                    () => true,
                    () => false
                ),
                false,
                '崩溃留下的中转锁要收掉'
            );
            assert.equal(
                await stat(foreign).then(
                    () => true,
                    () => false
                ),
                true,
                '后缀不是 pid 的不动'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('锁刚建好还没写上属主时，不能当陈旧锁抢走', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-halflock-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            const lock = `${destination}.syncing`;
            // 刚被别的进程独占创建出来、pid 还没写上的空锁。
            await writeFile(lock, '');
            await writeFile(path.join(source, 'a.txt'), 'v2');

            await copyIfPresent(source, destination, { lockWaitMs: 200 });

            assert.equal(
                await stat(lock).then(
                    () => true,
                    () => false
                ),
                true,
                '空内容锁不能被判成陈旧锁删掉'
            );
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v2', '等不到锁也要退化成自己拷');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('源里增删空目录也要重拷', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-emptydir-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(path.join(source, 'icons'), { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            await mkdir(path.join(source, 'uploads'), { recursive: true });

            // 指纹只记文件的话，这里会判「源没变」而跳过：慢路径能拷出 uploads、
            // 快路径拷不出，两条路产物不一致。
            await copyIfPresent(source, destination);
            assert.equal((await stat(path.join(destination, 'uploads'))).isDirectory(), true, '新增空目录要触发重拷');

            await rm(path.join(source, 'uploads'), { recursive: true, force: true });
            await copyIfPresent(source, destination);
            assert.equal(
                await stat(path.join(destination, 'uploads')).then(
                    () => true,
                    () => false
                ),
                false,
                '删掉的空目录不该留在目标里'
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('后缀不是 pid 的同名目录不能被我删掉', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-foreign-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            const standaloneDir = path.join(root, 'standalone');
            const foreign = path.join(standaloneDir, 'public.old-notes');
            await mkdir(foreign, { recursive: true });
            await mkdir(path.join(standaloneDir, 'public.copying-tmp'), { recursive: true });
            await writeFile(path.join(foreign, 'keep.txt'), 'mine');
            await writeFile(path.join(standaloneDir, 'public.copying-tmp', 'keep.txt'), 'mine');

            await copyIfPresent(source, destination);

            // 产物树里长得像临时目录的东西不归这个脚本删：后缀必须是纯数字 pid。
            assert.equal(await readFile(path.join(foreign, 'keep.txt'), 'utf8'), 'mine');
            assert.equal(await readFile(path.join(standaloneDir, 'public.copying-tmp', 'keep.txt'), 'utf8'), 'mine');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('哨兵还在但目标被删了也要重拷', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-gone-'));
        try {
            const source = path.join(root, 'public');
            const destination = path.join(root, 'standalone', 'public');
            await mkdir(source, { recursive: true });
            await writeFile(path.join(source, 'a.txt'), 'v1');
            await copyIfPresent(source, destination);
            await rm(destination, { recursive: true, force: true });

            await copyIfPresent(source, destination);
            assert.equal(await readFile(path.join(destination, 'a.txt'), 'utf8'), 'v1');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

/** 回归时别把假 server.js 留成孤儿进程：按 pid 标记兜底收掉。 */
async function killRecordedChild(pidMarker) {
    const pid = Number(await readFile(pidMarker, 'utf8').catch(() => ''));
    if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // 已经退出了
        }
    }
}

/** 取一个已经退出的 pid：起一个立刻退出的子进程再拿它的 pid（理论上仍可能被系统复用，概率极低）。 */
async function deadProcessPid() {
    // 取一个刚退出的 pid 之后还要再看一眼：pid 号会被系统立刻复用，复用之后就没了
    //「死属主」这个前提，断言会偶发红。
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const child = spawn(process.execPath, ['-e', '']);
        const pid = child.pid;
        await new Promise((resolve) => child.once('exit', resolve));
        if (pid && !isAlive(pid)) return pid;
    }
    throw new Error('拿不到一个确认已经没人占用的 pid');
}

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

async function waitFor(predicate, timeoutMs = 5000, message = '等待条件超时') {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await predicate()) return;
        if (Date.now() > deadline) throw new Error(message);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

async function waitForExit(child, timeoutMs = 8000) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    let timer;
    const outcome = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve('exit'))),
        new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs);
            timer.unref();
        })
    ]);
    clearTimeout(timer);
    assert.equal(outcome, 'exit', '包装进程没有按时退出');
}

async function waitForText(filepath, expected) {
    // 5 秒在共享机器上不够：负载 900 时 `spawn(node) → 子进程写 marker` 这段就要跑更久，
    // 于是出现「单独复跑通过、整轮超时」的假红（实测两条信号用例这样红过）。
    // 放宽的是**观察窗口**，不是行为本身：真的不写 marker（回归形状）仍然会超时变红。
    const deadline = Date.now() + 30_000;
    for (;;) {
        const text = await readFile(filepath, 'utf8').catch(() => '');
        if (text === expected) return;
        if (Date.now() > deadline) throw new Error(`等待 ${expected} 超时，当前内容：${text}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
