#!/usr/bin/env node
import { readPositiveIntegerEnv } from './env-utils.mjs';
import { spawnSync } from 'node:child_process';

const imageName = process.env.HF_SPACE_SMOKE_IMAGE || 'visual-journal:hf-space-memory-smoke';
const containerName = process.env.HF_SPACE_SMOKE_CONTAINER || 'visual-journal-hf-space-smoke';
const parsedHostPort = readPositiveIntegerEnv('HF_SPACE_SMOKE_PORT', 4785);
if (parsedHostPort > 65_535) {
    throw new Error('HF_SPACE_SMOKE_PORT must be less than or equal to 65535');
}
const hostPort = String(parsedHostPort);
const token = process.env.HF_SPACE_SMOKE_AGENT_TOKEN || 'hf-space-smoke-token';
const baseUrl = `http://127.0.0.1:${hostPort}`;
const readyTimeoutMs = readPositiveIntegerEnv('HF_SPACE_SMOKE_READY_TIMEOUT_MS', 45_000);
// 单次 HTTP 请求的上限。没有它时，容器 listen 了却不回包，await fetch 会把整个脚本挂住，
// while (Date.now() < deadline) 再也回不到判定点，readyTimeoutMs 形同虚设，finally 里的
// cleanup() 也执行不到（留下的固定名容器会让下一次跑直接撞名）。
const REQUEST_TIMEOUT_MS = 15_000;

function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
        stdio: options.capture ? 'pipe' : 'inherit',
        encoding: 'utf8',
        env: { ...process.env, ...(options.env || {}) }
    });
    if (result.error) {
        throw new Error(`${command} ${args.join(' ')} failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        throw new Error(`${command} ${args.join(' ')} failed${output ? `\n${output}` : ''}`);
    }
    return result.stdout || '';
}

async function fetchJson(path, options = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...options
    });
    const text = await response.text();
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        throw new Error(`${path} returned non-JSON response: ${text.slice(0, 200)}`);
    }
    if (!response.ok) {
        throw new Error(`${path} failed with ${response.status}: ${JSON.stringify(body)}`);
    }
    return body;
}

async function waitForReady() {
    const deadline = Date.now() + readyTimeoutMs;
    let lastError;
    while (Date.now() < deadline) {
        // 循环条件与取时是两次独立调用：跨毫秒时差值可以是 0 或负数，而 AbortSignal.timeout(0)
        // 立即超时、传负数直接抛，所以夹到至少 1ms。
        const remainingMs = Math.max(1, deadline - Date.now());
        try {
            const response = await fetch(baseUrl, {
                // 单次请求超时不超过剩余预算，否则最后一次 fetch 会把总等待顶出 readyTimeoutMs。
                signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remainingMs)),
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
                }
            });
            if (response.ok) return;
            lastError = new Error(`HTTP ${response.status}`);
        } catch (error) {
            lastError = error;
        }
        // 最后一次失败后的等待也按剩余预算截断，否则末次尝试会多睡最多 1 秒出去。
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now()))));
    }
    throw lastError || new Error('container did not become ready');
}

function cleanup() {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
}

function assertEqual(actual, expected, label) {
    if (actual !== expected) {
        throw new Error(`${label}: expected ${expected}, got ${actual}`);
    }
}

function assertJsonEqual(actual, expected, label) {
    const actualJson = JSON.stringify(actual);
    const expectedJson = JSON.stringify(expected);
    if (actualJson !== expectedJson) {
        throw new Error(`${label}: expected ${expectedJson}, got ${actualJson}`);
    }
}

cleanup();

try {
    run('docker', ['build', '--build-arg', 'NEXT_PUBLIC_IMAGE_STORAGE_MODE=indexeddb', '-t', imageName, '.']);
    run('docker', [
        'run',
        '-d',
        '--name',
        containerName,
        '-p',
        `127.0.0.1:${hostPort}:4783`,
        // 只发回环这件事必须显式告诉容器：入口那道闸判的是宿主机发布地址，容器内进程分辨不出
        // （镜像默认 HOSTNAME=0.0.0.0，无口令时按默认绑址一律拒起，防止 docker run 直接起出
        // 公网无口令实例）。这里与 CI 的 docker-runtime 作业声明同一形状。
        '-e',
        'VJ_COMPOSE_DEPLOYMENT=true',
        '-e',
        'VJ_BIND_HOST=127.0.0.1',
        '-e',
        'AGENT_STATE_BACKEND=memory',
        '-e',
        'AGENT_SQLITE_PATH=',
        '-e',
        'AGENT_DATABASE_URL=',
        '-e',
        'AGENT_DB_PASSWORD=',
        '-e',
        'AGENT_DB_PASSWORD_FILE=',
        '-e',
        'NEXT_PUBLIC_IMAGE_STORAGE_MODE=indexeddb',
        '-e',
        'APP_LOG_LEVEL=warn',
        '-e',
        'AGENT_API_TOKEN',
        imageName
    ], {
        // 裸 `-e VAR` 从 docker CLI 的宿主环境继承。写成 `-e VAR=值` 会把 token 放进 argv：
        // run() 失败时 args.join(' ') 拼出的文案会把它打出来，容器活着期间 ps 也能看到。
        env: { AGENT_API_TOKEN: token }
    });

    await waitForReady();

    const capabilities = await fetchJson('/api/agent/capabilities');
    assertEqual(capabilities.auth?.required, true, 'Agent auth required flag');
    assertJsonEqual(capabilities.auth?.schemes, ['bearer'], 'Agent auth schemes');
    assertEqual(capabilities.defaults?.state_backend, 'memory', 'Agent state backend');
    assertEqual(capabilities.storage?.image_storage_mode, 'indexeddb', 'Image storage mode');
    assertEqual(capabilities.storage?.postgres_configured, false, 'PostgreSQL configured flag');

    const runtime = await fetchJson('/api/runtime-capabilities');
    assertEqual(typeof runtime.streamingBatch?.enabled, 'boolean', 'Runtime capabilities shape');

    run('node', ['skills/visual-journal-image-agent/scripts/generate-image.mjs'], {
        env: {
            GPT_IMAGE_PLAYGROUND_URL: baseUrl,
            GPT_IMAGE_AGENT_TOKEN: token,
            GPT_IMAGE_AGENT_CONTRACT_CHECK: '1'
        }
    });
    run('node', ['skills/visual-journal-image-agent/scripts/edit-image.mjs'], {
        env: {
            GPT_IMAGE_PLAYGROUND_URL: baseUrl,
            GPT_IMAGE_AGENT_TOKEN: token,
            GPT_IMAGE_AGENT_CONTRACT_CHECK: '1'
        }
    });

    console.log(
        JSON.stringify(
            {
                ok: true,
                baseUrl,
                state_backend: capabilities.defaults.state_backend,
                image_storage_mode: capabilities.storage.image_storage_mode,
                agent_contract_check: true
            },
            null,
            2
        )
    );
} finally {
    cleanup();
}
