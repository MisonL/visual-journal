import { AGENT_ENDPOINTS } from '../skills/visual-journal-image-agent/scripts/lib/agent-api-paths.mjs';
import { AGENT_ENDPOINTS as SERVER_AGENT_ENDPOINTS } from '../src/lib/agent-api-paths.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRoot = join(repoRoot, 'skills/visual-journal-image-agent');

describe('Agent endpoint path drift guards', () => {
    it('keeps the Skill endpoint registry identical to the server registry', () => {
        assert.deepEqual(AGENT_ENDPOINTS, SERVER_AGENT_ENDPOINTS);
    });

    it('keeps channel health Skill documentation aligned with the Agent-only contract', () => {
        const readmeText = readFileSync(join(repoRoot, 'README.md'), 'utf8');
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');
        const openApiSource = readFileSync(join(repoRoot, 'src/lib/agent-openapi.ts'), 'utf8');

        assert.equal(AGENT_ENDPOINTS.channel_health_diagnostics, '/api/agent/diagnostics/channel-health');
        assert.match(readmeText, /\/api\/agent\/diagnostics\/channel-health/);
        assert.match(skillText, /diagnose-channel-health\.mjs/);
        assert.match(apiReference, /diagnose-channel-health\.mjs/);
        assert.match(skillText, /\/api\/agent\/diagnostics\/channel-health/);
        assert.match(apiReference, /\/api\/agent\/diagnostics\/channel-health/);
        assert.match(readmeText, /不触发上游探测或图片生成/);
        assert.match(readmeText, /不替代页面/);
        assert.match(readmeText, /runtime-capabilities/);
        assert.match(skillText, /不触发上游探测或图片生成/);
        assert.match(apiReference, /不触发上游探测或图片生成/);
        assert.match(skillText, /state_initialized=false/);
        assert.match(apiReference, /state_initialized=false/);
        assert.match(skillText, /不替代页面/);
        assert.match(skillText, /runtime-capabilities/);
        assert.match(apiReference, /不替代页面/);
        assert.match(apiReference, /runtime-capabilities/);
        assert.match(openApiSource, /AgentChannelHealthDiagnosticsResponse/);
        assert.match(openApiSource, /不会触发上游探测或图片生成/);
    });
});

function runSkillScript(filename, args, env = {}, options = {}) {
    const baseEnv = buildIsolatedSkillScriptEnv({ loadPrivateAgentEnv: options.loadPrivateAgentEnv });
    if (options.createCwd) mkdirSync(options.cwd, { recursive: true });
    return spawnSync(process.execPath, [join(skillScriptsRoot, filename), ...args], {
        cwd: options.cwd || repoRoot,
        encoding: 'utf8',
        env: { ...baseEnv, ...env },
        ...(options.input !== undefined ? { input: options.input } : {})
    });
}

function buildIsolatedSkillScriptEnv(options = {}) {
    const keepNames = ['HOME', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE'];
    const isolated = {};
    for (const name of keepNames) {
        if (process.env[name] !== undefined) isolated[name] = process.env[name];
    }
    if (!options.loadPrivateAgentEnv) isolated.GPT_IMAGE_AGENT_LOAD_ENV_FILE = '0';
    return isolated;
}

function listTextFiles(root) {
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

function runSkillScriptAsync(filename, args, env = {}, options = {}) {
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

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((promiseResolve, promiseReject) => {
        resolve = promiseResolve;
        reject = promiseReject;
    });
    return { promise, resolve, reject };
}

async function waitWithTimeout(promise, timeoutMs, message) {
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

async function withServer(handler, run) {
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

function readRequestText(request) {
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

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function serverOrigin(request) {
    return `http://${request.headers.host}`;
}

function fakePngBuffer(width, height) {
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

function fakePngBase64(width, height) {
    return fakePngBuffer(width, height).toString('base64');
}

function validPngBuffer() {
    return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
        'base64'
    );
}
