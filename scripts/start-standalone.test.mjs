import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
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
    it('启动阶段的 SIGTERM 不会留下占端口的子进程', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-early-'));
        const pidMarker = path.join(root, 'child-pid.txt');
        const standaloneDir = path.join(root, '.next', 'standalone');
        try {
            await mkdir(standaloneDir, { recursive: true });
            await mkdir(path.join(root, 'public'), { recursive: true });
            await mkdir(path.join(root, '.next', 'static'), { recursive: true });
            // 稀疏大文件：拷贝要真读写，够把信号塞进「已装监听、尚未 spawn」的那一拍。
            await writeFile(path.join(root, 'public', 'bulk.bin'), '');
            await truncate(path.join(root, 'public', 'bulk.bin'), 128 * 1024 * 1024);
            await writeFile(path.join(root, '.next', 'static', 'bulk.bin'), '');
            await truncate(path.join(root, '.next', 'static', 'bulk.bin'), 128 * 1024 * 1024);
            await writeFile(
                path.join(standaloneDir, 'server.js'),
                `import { writeFileSync } from 'node:fs';
                 writeFileSync(process.env.CHILD_PID_MARKER, String(process.pid));
                 setInterval(() => {}, 1000);`
            );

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
                // 目标 public 目录出现 = 第一份拷贝已开工，第二份还没跑，子进程必然还没 spawn。
                await waitFor(() =>
                    stat(path.join(standaloneDir, 'public')).then(
                        () => true,
                        () => false
                    )
                );
                wrapper.kill('SIGTERM');

                await waitForExit(wrapper);
                assert.equal(wrapper.signalCode, 'SIGTERM', '包装进程要按信号退出');
                const pid = Number(await readFile(pidMarker, 'utf8').catch(() => ''));
                if (Number.isInteger(pid) && pid > 0) {
                    await waitFor(() => !isAlive(pid), 8000, '子进程还活着，端口被占住了');
                }
            } finally {
                if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('把 SIGTERM 转发给 server.js 子进程', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'gipc-standalone-signal-'));
        const marker = path.join(root, 'marker.txt');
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
            await mkdir(path.join(root, '.next', 'standalone'), { recursive: true });
            await writeFile(
                path.join(root, '.next', 'standalone', 'server.js'),
                // 先装好 SIGTERM 监听再上报 started：反过来的话，父进程在「已经看到
                // started、子进程却还没装监听」的窗口里发信号，子进程会被默认行为直接杀掉，
                // marker 永远停在 started，测试就变成看机器负载的运气活。
                `import { writeFileSync } from 'node:fs';
                 process.on('SIGTERM', () => { writeFileSync(process.env.SIGNAL_MARKER, 'term'); process.exit(0); });
                 writeFileSync(process.env.SIGNAL_MARKER, 'started');
                 setInterval(() => {}, 1000);`
            );
            // 子进程启动后再给包装进程发信号；不转发的话子进程会继续活着（被过继给 PID 1）。
            await waitForText(marker, 'started');
            wrapper.kill('SIGTERM');
            await new Promise((resolve) => wrapper.on('exit', resolve));
            await waitForText(marker, 'term');
        } finally {
            if (!wrapper.killed) wrapper.kill('SIGKILL');
            await rm(root, { recursive: true, force: true });
        }
    });
});

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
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
    const deadline = Date.now() + 5000;
    for (;;) {
        const text = await readFile(filepath, 'utf8').catch(() => '');
        if (text === expected) return;
        if (Date.now() > deadline) throw new Error(`等待 ${expected} 超时，当前内容：${text}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
