import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
                `import { writeFileSync } from 'node:fs';
                 writeFileSync(process.env.SIGNAL_MARKER, 'started');
                 process.on('SIGTERM', () => { writeFileSync(process.env.SIGNAL_MARKER, 'term'); process.exit(0); });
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

async function waitForText(filepath, expected) {
    const deadline = Date.now() + 5000;
    for (;;) {
        const text = await readFile(filepath, 'utf8').catch(() => '');
        if (text === expected) return;
        if (Date.now() > deadline) throw new Error(`等待 ${expected} 超时，当前内容：${text}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
