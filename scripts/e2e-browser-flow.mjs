#!/usr/bin/env node
/**
 * 端到端主流程验证：真实浏览器 + 真实服务 + 本地假上游。
 *
 * 单元测试覆盖不到「页面到底能不能点通」，这个脚本补的就是这一段：
 * 打开工作台、输入提示词、点生成、确认图片真的落盘并能被 /api/image 读回、
 * 历史里出现对应条目，最后清理自己产生的文件。
 *
 * 依赖 ego-browser 命令行（ego-browser nodejs < script）。没有该命令时直接跳过，
 * 不让缺工具的环境把门禁卡红。
 */
import { commandFailureMessage, printJson } from './command-center-utils.mjs';
import { isMainModule } from './command-center-utils.mjs';
import {
    buildBrowserFlowScript,
    buildCloseBrowserScript,
    describeE2eFailure,
    extractBrowserPayload
} from './e2e-browser-flow-utils.mjs';
import { startFixtureServer } from './local-image-upstream-fixture.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { readdir, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const IMAGE_DIR = path.join(REPO_ROOT, 'generated-images');
const TASK_SPACE = 'vj e2e browser flow';

function log(message) {
    console.error(`[e2e] ${message}`);
}

function parseArgs(argv) {
    const options = { help: false };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--help' || arg === '-h') options.help = true;
        else throw new Error(`未知参数：${arg}`);
    }
    return options;
}

function printHelp() {
    console.log(`Usage:
  npm run e2e:browser

Runs the main workbench flow in a real browser against a locally started
server and a local fake image upstream: fill the prompt, press generate,
then prove the image was written, served back and recorded in history.

Requires the ego-browser CLI. Without it the script skips and exits 0.`);
}

function hasCommand(command) {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
    return !result.error;
}

async function freePort() {
    return await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : undefined;
            server.close(() => (port ? resolve(port) : reject(new Error('无法分配端口'))));
        });
    });
}

async function waitForHttp(url, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(url);
            if (response.ok) return true;
        } catch {
            // 服务还没起来，继续等。
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
}

async function listImageFiles() {
    try {
        return new Set(await readdir(IMAGE_DIR));
    } catch {
        return new Set();
    }
}

function runBrowserScript(script, { timeoutMs = 180_000 } = {}) {
    return new Promise((resolve) => {
        const child = spawn('ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
        child.stdin.end(script);
    });
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        printHelp();
        return;
    }
    if (!hasCommand('ego-browser')) {
        printJson({ ok: true, skipped: true, reason: 'ego-browser 未安装，跳过浏览器端到端验证。' });
        return;
    }

    const fixture = startFixtureServer(0, '127.0.0.1');
    await new Promise((resolve) => fixture.once('listening', resolve));
    const fixturePort = fixture.address().port;
    const fixtureBaseUrl = `http://127.0.0.1:${fixturePort}/v1`;
    const appPort = await freePort();
    const appBaseUrl = `http://127.0.0.1:${appPort}`;

    const before = await listImageFiles();
    let server;
    let stopOnSignal;
    let stopping = null;
    const stopServer = () => {
        if (stopping) return stopping;
        stopping = stopServerOnce();
        return stopping;
    };
    const isProcessGroupAlive = (pid) => {
        try {
            process.kill(-pid, 0);
            return true;
        } catch (error) {
            return error?.code === 'EPERM';
        }
    };
    const stopServerOnce = async () => {
        if (!server) return;
        // 逐个杀包装进程会把真 next-server 过继给 PID 1（继续占着 appPort），
        // 所以按进程组发信号；等不到退出就升级 SIGKILL，同样按组。
        const signalGroup = (signal) => {
            try {
                process.kill(-server.pid, signal);
                return true;
            } catch {
                return false;
            }
        };
        // exitCode 与 signalCode 只会有一个非 null：任一个非 null 就说明包装进程已退。
        // 但已退不等于进程组空了——它被 SIGKILL 时 next-server 还活着，所以端口还被占着
        // 就按组补一刀；端口空了就收手，不对可能被复用的 pgid 乱发信号。
        if (server.exitCode !== null || server.signalCode !== null) {
            // 包装进程退了不代表进程组空了：next-server 可能还在启动、压根没 listen，
            // 拿端口当判据会漏掉它。直接探进程组还在不在（EPERM 也算在）。
            // 残留风险（记录，不修）：包装进程被 reap 之后它的 pid 理论上可能被回收给
            // 另一个进程组组长，这一刀就会打到无关进程组。窗口是本函数内的一次 stat +
            // 一次 kill（微秒级），且 e2e 自己起的包装进程 pid 归属明确；要彻底消除得让
            // 包装进程把真 next-server 的 pid 报回来，按 pid 逐个收。
            if (isProcessGroupAlive(server.pid)) signalGroup('SIGKILL');
            return;
        }
        if (!signalGroup('SIGTERM')) server.kill('SIGTERM');
        const exited = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), 5000);
            timer.unref();
            server.once('exit', () => {
                clearTimeout(timer);
                resolve(true);
            });
        });
        if (exited) return;
        if (!signalGroup('SIGKILL')) server.kill('SIGKILL');
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, 3000);
            timer.unref();
            server.once('close', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    };

    try {
        server = spawn(process.execPath, ['scripts/start-standalone.mjs'], {
            cwd: REPO_ROOT,
            stdio: 'ignore',
            // 自成进程组：收尾时按组发信号，包装进程万一没转发出去，也能直接把 next-server 一起收掉。
            detached: true,
            env: {
                ...process.env,
                NODE_ENV: '',
                PORT: String(appPort),
                HOSTNAME: '127.0.0.1',
                // 仓库里的 .env.local 会带来真实渠道配置，优先级高于下面的
                // OPENAI_API_BASE_URL。不隔离的话这个测试会绕开本地假上游，
                // 直接打真实接口（还会真的计费）。
                START_STANDALONE_SKIP_ENV_FILES: '1',
                OPENAI_API_BASE_URL: fixtureBaseUrl,
                OPENAI_API_KEY: 'sk-e2e-fixture',
                OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS: fixtureBaseUrl,
                NEXT_PUBLIC_IMAGE_STORAGE_MODE: 'fs',
                WEBUI_IMAGE_AUTO_CLEANUP_ENABLED: ''
            }
        });

        // 这个脚本自己被 Ctrl-C 打掉时，detached 出去的包装进程收不到任何信号，
        // 真 next-server 还是会留在端口上，所以先按组收尾再退。
        stopOnSignal = () => {
            void stopServer().finally(() => process.exit(130));
        };
        process.once('SIGINT', stopOnSignal);
        process.once('SIGTERM', stopOnSignal);

        if (!(await waitForHttp(`${appBaseUrl}/`, 120_000))) {
            printJson({ ok: false, phase: 'start-server', reason: '本地服务未在超时内就绪。' });
            process.exitCode = 1;
            return;
        }

        const script = buildBrowserFlowScript({ taskSpace: TASK_SPACE, appBaseUrl });
        const browser = await runBrowserScript(script);
        await runBrowserScript(buildCloseBrowserScript(TASK_SPACE), { timeoutMs: 30_000 });

        const payload = extractBrowserPayload({ stdout: browser.stdout, stderr: browser.stderr });
        if (!payload) {
            printJson({
                ok: false,
                phase: 'browser',
                reason: '浏览器没有返回可解析的结果。',
                output: commandFailureMessage({ stdout: browser.stdout, stderr: browser.stderr })
            });
            process.exitCode = 1;
            return;
        }

        const { filled, clicked, result } = payload;
        if (!result.src) {
            printJson({ ok: false, phase: 'generate', filled, clicked, result });
            process.exitCode = 1;
            return;
        }

        const filename = result.src.split('/').pop();
        const filepath = path.join(IMAGE_DIR, filename);
        const exists = await stat(filepath).then(
            () => true,
            () => false
        );
        const served = await fetch(`${appBaseUrl}${result.src}`);

        const problems = describeE2eFailure({
            filled,
            clicked,
            result,
            writtenToDisk: exists,
            servedStatus: served.status
        });

        // 清理这次跑出来的图片，避免污染真实历史目录。
        const after = await listImageFiles();
        const created = [...after].filter((name) => !before.has(name));
        await Promise.all(created.map((name) => rm(path.join(IMAGE_DIR, name), { force: true }).catch(() => {})));

        printJson({
            ok: problems.length === 0,
            filled,
            clicked,
            image_cards: result.imageCards,
            filename,
            written_to_disk: exists,
            served_status: served.status,
            cleaned_files: created.length,
            problems
        });
        if (problems.length > 0) process.exitCode = 1;
    } finally {
        if (stopOnSignal) {
            process.removeListener('SIGINT', stopOnSignal);
            process.removeListener('SIGTERM', stopOnSignal);
        }
        await stopServer();
        await new Promise((resolve) => fixture.close(resolve));
    }
}

// 守卫：这条链路会起浏览器、占端口、打真实服务，被误 import 一次就是一次真跑。
if (isMainModule(import.meta.url, process.argv[1])) {
    main().catch((error) => {
        log(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
