/**
 * Skill 脚本测试的共享夹具。
 *
 * 从 agent-skill-scripts.test.mjs 拆出：那个文件长 9803 行、181 个用例，
 * 单文件吃掉全量测试约 24% 的墙钟（每个用例 spawn 一个 node 子进程，
 * 文件级并发 2 帮不了单文件）。按域拆成 4 个文件后各自独立并行。
 */
import { AGENT_ENDPOINTS } from '../skills/visual-journal-image-agent/scripts/lib/agent-api-paths.mjs';
import { enrichFailureWithAgentDiagnostics } from '../skills/visual-journal-image-agent/scripts/lib/agent-diagnostics-summary.mjs';
import {
    parseRetryAfterValue,
    readCapabilitiesImageTransportTimeoutMs,
    resolveAgentToken,
    resolveSameOriginUrl,
    validateAgentEditRequestAgainstCapabilities,
    validateAgentGenerateRequestAgainstCapabilities
} from '../skills/visual-journal-image-agent/scripts/lib/script-utils.mjs';
import { AGENT_ENDPOINTS as SERVER_AGENT_ENDPOINTS } from '../src/lib/agent-api-paths.mjs';
import { FIXTURE_IMAGE_BASE64 } from './local-image-upstream-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export {
    AGENT_ENDPOINTS,
    enrichFailureWithAgentDiagnostics,
    parseRetryAfterValue,
    readCapabilitiesImageTransportTimeoutMs,
    resolveAgentToken,
    resolveSameOriginUrl,
    validateAgentEditRequestAgainstCapabilities,
    validateAgentGenerateRequestAgainstCapabilities,
    SERVER_AGENT_ENDPOINTS,
    FIXTURE_IMAGE_BASE64,
    assert
};

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRoot = join(repoRoot, 'skills/visual-journal-image-agent');
const skillScriptsRoot = join(repoRoot, 'skills/visual-journal-image-agent/scripts');
const localUpstreamProbeTimeoutMs = '5000';
export { repoRoot, skillRoot, skillScriptsRoot, localUpstreamProbeTimeoutMs };

export function agentGenerateCapabilities(extra = {}) {
    return {
        orchestration: {
            supported: true,
            transport_selection: 'server_owned',
            endpoint: '/api/agent/image-requests'
        },
        agent_jobs: { supported: true, mode: 'job_polling' },
        limits: {
            generate_images: { min: 1, max: 4 },
            edit_images: { min: 1, max: 4 },
            generate_images_by_backend: {
                'images-api': { min: 1, max: 4 },
                'responses-image-generation': { min: 1, max: 1 }
            },
            edit_images_by_backend: {
                'images-api': { min: 1, max: 4 },
                'responses-image-generation': { min: 1, max: 1 }
            },
            partial_images: { min: 0, max: 4 },
            partial_images_by_backend: {
                'images-api': { min: 0, max: 4 },
                'responses-image-generation': { min: 1, max: 3 }
            },
            upload_images: { max: 8 }
        },
        defaults: { partial_images: 2 },
        ...extra
    };
}


export function runSkillScript(filename, args, env = {}, options = {}) {
    const baseEnv = buildIsolatedSkillScriptEnv({ loadPrivateAgentEnv: options.loadPrivateAgentEnv });
    if (options.createCwd) mkdirSync(options.cwd, { recursive: true });
    return spawnSync(process.execPath, [join(skillScriptsRoot, filename), ...args], {
        cwd: options.cwd || repoRoot,
        encoding: 'utf8',
        env: { ...baseEnv, ...env },
        ...(options.input !== undefined ? { input: options.input } : {})
    });
}

export function buildIsolatedSkillScriptEnv(options = {}) {
    const keepNames = ['HOME', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE'];
    const isolated = {};
    for (const name of keepNames) {
        if (process.env[name] !== undefined) isolated[name] = process.env[name];
    }
    if (!options.loadPrivateAgentEnv) isolated.GPT_IMAGE_AGENT_LOAD_ENV_FILE = '0';
    return isolated;
}

export function listTextFiles(root) {
    const result = [];
    for (const name of readdirSync(root)) {
        const filePath = join(root, name);
        const stat = statSync(filePath);
        if (stat.isDirectory()) {
            result.push(...listTextFiles(filePath));
        } else if (/\.(md|mjs|yaml)$/.test(name)) {
            result.push(filePath);
        }
    }
    return result;
}

export function runSkillScriptAsync(filename, args, env = {}, options = {}) {
    return new Promise((resolve) => {
        const baseEnv = buildIsolatedSkillScriptEnv({ loadPrivateAgentEnv: options.loadPrivateAgentEnv });
        const child = spawn(process.execPath, [join(skillScriptsRoot, filename), ...args], {
            cwd: repoRoot,
            env: { ...baseEnv, ...env },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timeout = options.timeoutMs
            ? setTimeout(() => {
                  timedOut = true;
                  child.kill('SIGTERM');
              }, options.timeoutMs)
            : undefined;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
        });
        child.on('close', (status, signal) => {
            if (timeout) clearTimeout(timeout);
            resolve({ status, signal, stdout, stderr, timedOut });
        });
    });
}

export function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((promiseResolve, promiseReject) => {
        resolve = promiseResolve;
        reject = promiseReject;
    });
    return { promise, resolve, reject };
}

export async function waitWithTimeout(promise, timeoutMs, message) {
    let timeout;
    const timeoutPromise = new Promise((resolve, reject) => {
        timeout = setTimeout(() => {
            reject(new Error(message));
        }, timeoutMs);
    });
    try {
        return await Promise.race([promise, timeoutPromise]);
    } finally {
        clearTimeout(timeout);
    }
}

export async function withServer(handler, run) {
    const server = createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    try {
        assert.equal(typeof address, 'object');
        assert.ok(address);
        await run(`http://127.0.0.1:${address.port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

export function readRequestText(request) {
    return new Promise((resolve, reject) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => {
            body += chunk;
        });
        request.on('end', () => {
            resolve(body);
        });
        request.on('error', reject);
    });
}

export function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function serverOrigin(request) {
    return `http://${request.headers.host}`;
}

export function fakePngBuffer(width, height) {
    const buffer = Buffer.alloc(24);
    buffer[0] = 0x89;
    buffer.write('PNG', 1, 'ascii');
    buffer[4] = 0x0d;
    buffer[5] = 0x0a;
    buffer[6] = 0x1a;
    buffer[7] = 0x0a;
    buffer.writeUInt32BE(13, 8);
    buffer.write('IHDR', 12, 'ascii');
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    return buffer;
}

export function fakePngBase64(width, height) {
    return fakePngBuffer(width, height).toString('base64');
}

export function validPngBuffer() {
    return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
        'base64'
    );
}
