#!/usr/bin/env node

import {
    fetchJsonWithTimeout,
    isMainModule,
    pickFailureOutput,
    printJson,
    runCommand
} from './command-center-utils.mjs';
import { assertDeployPreflight } from './deploy-preflight.mjs';
import { parseEnvContent } from './env-summary.mjs';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const CONTAINER_NAME = 'visual-journal';
const IMAGE_REPOSITORY = 'visual-journal';
const DEFAULT_BIND_HOST = '127.0.0.1';
const DEFAULT_HOST_PORT = '4783';
const PROBE_PATHS = ['/api/auth-status', '/api/runtime-capabilities', '/api/agent/capabilities'];
const PROBE_ATTEMPTS = 30;
const PROBE_INTERVAL_MS = 2000;
const PROBE_TIMEOUT_MS = 5000;
const DEFAULT_DOCKER_COMPOSE_TIMEOUT_MS = 10 * 60 * 1000;

// 慢机器上一次冷构建能到 10 分钟以上，默认上限会把已经构建成功的镜像判成失败。
// VJ_DOCKER_COMPOSE_TIMEOUT_MS 允许显式放宽，默认值不变。
export function resolveDockerComposeTimeoutMs(environment = process.env) {
    const raw = environment.VJ_DOCKER_COMPOSE_TIMEOUT_MS;
    if (raw === undefined || String(raw).trim() === '') return DEFAULT_DOCKER_COMPOSE_TIMEOUT_MS;
    const parsed = Number(String(raw).trim());
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`VJ_DOCKER_COMPOSE_TIMEOUT_MS 必须是正整数毫秒数，当前为 ${raw}`);
    }
    return parsed;
}
const DOCKER_COMPOSE_WAIT_TIMEOUT_SECONDS = 120;
const GIT_REVISION_PATTERN = /^[0-9a-f]{40}$/i;
const IMAGE_AUTO_CLEANUP_ENABLED_ENV = 'WEBUI_IMAGE_AUTO_CLEANUP_ENABLED';
const COMPOSE_ENV_FILE = '.env.local';

export function buildDockerComposeArgs(options = {}) {
    assertSingleDeploymentMode(options);
    const files = ['-f', 'docker-compose.yml'];
    if (options.memory) files.push('-f', 'docker-compose.memory.yml');
    if (options.postgres) files.push('-f', 'docker-compose.postgres.yml');
    if (options.tun) files.push('-f', 'docker-compose.tun.yml');
    return [
        'compose',
        ...files,
        'up',
        '-d',
        '--build',
        '--force-recreate',
        '--remove-orphans',
        '--wait',
        '--wait-timeout',
        String(DOCKER_COMPOSE_WAIT_TIMEOUT_SECONDS)
    ];
}

function assertSingleDeploymentMode(options = {}) {
    if (options.memory && options.postgres) {
        throw new Error('--memory 和 --postgres 不能同时使用。');
    }
}

export function buildDockerComposeEnv(env = process.env, deployment) {
    return {
        ...env,
        COMPOSE_PROGRESS: 'plain',
        ...(deployment
            ? {
                  VJ_IMAGE_REVISION: deployment.revision,
                  VJ_IMAGE_TAG: deployment.imageTag
              }
            : {})
    };
}

export function buildDeploymentImageTag(revision) {
    const normalized = revision?.trim().toLowerCase();
    if (!GIT_REVISION_PATTERN.test(normalized || '')) throw new Error('Git revision 必须是完整的 40 位 SHA。');
    return `local-${normalized}`;
}

export function buildDeploymentImageReference(revision) {
    return `${IMAGE_REPOSITORY}:${buildDeploymentImageTag(revision)}`;
}

export function buildLocalBaseUrl(bindHost = DEFAULT_BIND_HOST, hostPort = DEFAULT_HOST_PORT) {
    const host = bindHost.trim();
    const port = hostPort.trim();
    if (!host) throw new Error('VJ_BIND_HOST 不能为空。');
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        throw new Error(`VJ_PORT 必须是 1 到 65535 的整数，收到：${hostPort}`);
    }

    const probeHost =
        host === '0.0.0.0'
            ? '127.0.0.1'
            : host === '::'
              ? '[::1]'
              : host.includes(':') && !host.startsWith('[')
                ? `[${host}]`
                : host;
    return `http://${probeHost}:${port}`;
}

export function parsePublishedContainerPortBindings(output) {
    let bindings;
    try {
        bindings = JSON.parse(output);
    } catch {
        throw new Error('无法解析 Docker 容器端口映射。');
    }
    if (!Array.isArray(bindings) || bindings.length === 0) {
        throw new Error('Docker 容器未发布 4783/tcp 端口。');
    }

    const binding =
        bindings.find((entry) => typeof entry?.HostIp === 'string' && !entry.HostIp.includes(':')) || bindings[0];
    const bindHost = typeof binding?.HostIp === 'string' && binding.HostIp.trim() ? binding.HostIp.trim() : '0.0.0.0';
    const hostPort = typeof binding?.HostPort === 'string' ? binding.HostPort.trim() : '';
    return { bindHost, hostPort, baseUrl: buildLocalBaseUrl(bindHost, hostPort) };
}

export function assertDeploymentImageIdentity(identity, deployment) {
    const expectedImage = buildDeploymentImageReference(deployment.revision);
    if (identity.image !== expectedImage) {
        throw new Error(`运行容器镜像不匹配：expected ${expectedImage}, received ${identity.image || '<missing>'}。`);
    }
    if (identity.revision !== deployment.revision) {
        throw new Error(
            `运行镜像 revision 不匹配：expected ${deployment.revision}, received ${identity.revision || '<missing>'}。`
        );
    }
}

function parseArgs(argv) {
    const unknown = argv.find(
        (arg) =>
            ![
                '--help',
                '-h',
                '--memory',
                '--postgres',
                '--tun',
                '--skip-probe',
                '--skip-preflight',
                '--allow-image-auto-cleanup'
            ].includes(arg)
    );
    if (unknown) throw new Error(`Unknown option: ${unknown}`);
    const options = {
        help: argv.includes('--help') || argv.includes('-h'),
        memory: argv.includes('--memory'),
        postgres: argv.includes('--postgres'),
        tun: argv.includes('--tun'),
        skipProbe: argv.includes('--skip-probe'),
        skipPreflight: argv.includes('--skip-preflight'),
        allowImageAutoCleanup: argv.includes('--allow-image-auto-cleanup')
    };
    assertSingleDeploymentMode(options);
    return options;
}

function printHelp() {
    console.log(`Usage:
  npm run deploy:local
  npm run deploy:local -- --memory
  npm run deploy:local -- --postgres
  npm run deploy:local -- --tun

Options:
  --memory       Use docker-compose.memory.yml overlay for HF Space-like memory mode.
  --postgres     Use docker-compose.postgres.yml and require GPT_IMAGE_POSTGRES_PASSWORD.
  --tun          Enable the restricted synthetic-DNS transport needed by a host TUN/fake-DNS service.
  --allow-image-auto-cleanup
                 Confirm that the configured WebUI automatic image cleanup may run after deployment.
  --skip-probe   Rebuild and start the container without HTTP endpoint probes.
  --skip-preflight
                 Skip the local dependency/install-script checks. Only for callers that
                 already ran them, such as tests that drive this CLI with stubbed binaries.
  --help         Show this help.`);
}

export function isImageAutoCleanupEnabled(value) {
    return ['1', 'true', 'yes', 'on'].includes(value?.trim().toLowerCase());
}

export function assertImageAutoCleanupDeploymentAllowed(env = process.env, options = {}) {
    if (!isImageAutoCleanupEnabled(env[IMAGE_AUTO_CLEANUP_ENABLED_ENV])) return;
    if (options.allowImageAutoCleanup) return;
    throw new Error(
        `检测到 ${IMAGE_AUTO_CLEANUP_ENABLED_ENV} 已启用。部署会在服务启动后执行自动图片清理；如已确认，添加 --allow-image-auto-cleanup 后重试。`
    );
}

export function readImageAutoCleanupValueFromComposeEnvFile(cwd = process.cwd()) {
    const filepath = path.join(cwd, COMPOSE_ENV_FILE);
    if (!existsSync(filepath)) return undefined;
    let configuredValue;
    for (const entry of parseEnvContent(readFileSync(filepath, 'utf8'))) {
        if (entry.name === IMAGE_AUTO_CLEANUP_ENABLED_ENV) configuredValue = entry.value;
    }
    return configuredValue;
}

/**
 * Compose 会把 env_file 里的 ${VAR} 和 ${VAR:-default} 展开后再放进容器，
 * 字面值读出来是表达式，直接判开关会漏掉「实际已开启」的配置。
 * 这里按 Compose 的来源优先级（shell 环境 > .env.local）求值；遇到无法解析的
 * 表达式返回一个保守的开启值，让门禁在没有显式确认时拒绝继续。
 */
function resolveComposeInterpolation(value, envFileValues, shellEnv = process.env) {
    if (typeof value !== 'string' || !value.includes('$')) return value;
    let unresolved = false;
    const resolved = value.replace(
        /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g,
        (_, bracedName, op, fallback, bareName) => {
            const name = bracedName || bareName;
            const shellValue = shellEnv?.[name];
            const fileValue = envFileValues?.get(name);
            const chosen = shellValue !== undefined ? shellValue : fileValue;
            // Compose 语义：${VAR:-default} 在变量为空或未设置时用默认值，
            // ${VAR-default} 只在未设置时用。空字符串不等于未设置。
            const useFallback = op === ':-' ? chosen === undefined || chosen === '' : chosen === undefined;
            if (!useFallback && chosen !== undefined) return chosen;
            if (op) return fallback ?? '';
            unresolved = true;
            return '';
        }
    );
    if (unresolved) return 'true';
    return resolved;
}

export function assertComposeImageAutoCleanupDeploymentAllowed(options = {}, cwd = process.cwd()) {
    const filepath = path.join(cwd, COMPOSE_ENV_FILE);
    let rawValue;
    const envFileValues = new Map();
    if (existsSync(filepath)) {
        for (const entry of parseEnvContent(readFileSync(filepath, 'utf8'))) {
            envFileValues.set(entry.name, entry.value);
            if (entry.name === IMAGE_AUTO_CLEANUP_ENABLED_ENV) rawValue = entry.value;
        }
    }
    return assertImageAutoCleanupDeploymentAllowed(
        { [IMAGE_AUTO_CLEANUP_ENABLED_ENV]: resolveComposeInterpolation(rawValue, envFileValues) },
        options
    );
}

function readCleanGitRevision() {
    const revisionResult = runCommand('git', ['rev-parse', '--verify', 'HEAD']);
    if (!revisionResult.ok) throw new Error(`无法读取当前 Git revision：${pickFailureOutput(revisionResult)}`);

    const revision = revisionResult.stdout.trim().toLowerCase();
    const imageTag = buildDeploymentImageTag(revision);
    const statusResult = runCommand('git', ['status', '--porcelain=v1', '--untracked-files=all']);
    if (!statusResult.ok) throw new Error(`无法检查 Git 工作区状态：${pickFailureOutput(statusResult)}`);
    if (statusResult.stdout) {
        throw new Error('拒绝部署脏工作区。请先提交或清理当前改动，再运行 npm run deploy:local。');
    }

    return { revision, imageTag };
}

async function fetchJson(path, baseUrl) {
    return fetchJsonWithTimeout(new URL(path, baseUrl), { timeoutMs: PROBE_TIMEOUT_MS });
}

export async function waitForLocalEndpoints(baseUrl, options = {}) {
    const attempts = options.attempts ?? PROBE_ATTEMPTS;
    const intervalMs = options.intervalMs ?? PROBE_INTERVAL_MS;
    const requestJson = options.fetchJson || fetchJson;
    const sleep = options.sleep || delay;
    let lastError = '';
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const responses = {};
            for (const path of PROBE_PATHS) responses[path] = await requestJson(path, baseUrl);
            const runtimeCapabilities = responses['/api/runtime-capabilities'];
            const agentCapabilities = responses['/api/agent/capabilities'];
            return {
                attempts: attempt,
                baseUrl,
                authRequired: responses['/api/auth-status'].passwordRequired,
                stateBackend: agentCapabilities.defaults?.state_backend,
                imageStorageMode: agentCapabilities.storage?.image_storage_mode,
                streamingBatch: runtimeCapabilities.streamingBatch,
                tunMode:
                    runtimeCapabilities.imageTransport?.tun_mode ??
                    runtimeCapabilities.image_transport?.tun_mode ??
                    agentCapabilities.image_transport?.tun_mode ??
                    agentCapabilities.imageTransport?.tun_mode
            };
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            if (attempt < attempts) await sleep(intervalMs);
        }
    }
    throw new Error(`Local container did not pass HTTP probes: ${lastError}`);
}

export function assertLocalProbeMatchesMode(probe, options = {}) {
    assertSingleDeploymentMode(options);
    const expected = options.memory
        ? { label: 'Memory', stateBackend: 'memory', imageStorageMode: 'indexeddb' }
        : options.postgres
          ? { label: 'PostgreSQL', stateBackend: 'postgres', imageStorageMode: 'fs' }
          : { label: 'SQLite', stateBackend: 'sqlite', imageStorageMode: 'fs' };
    const mismatches = [];
    if (probe.stateBackend !== expected.stateBackend) {
        mismatches.push(`stateBackend=${probe.stateBackend ?? '<missing>'} expected ${expected.stateBackend}`);
    }
    if (probe.imageStorageMode !== expected.imageStorageMode) {
        mismatches.push(
            `imageStorageMode=${probe.imageStorageMode ?? '<missing>'} expected ${expected.imageStorageMode}`
        );
    }
    if (options.tun && probe.tunMode !== 'synthetic-dns') {
        mismatches.push(`tunMode=${probe.tunMode ?? '<missing>'} expected synthetic-dns`);
    }
    if (mismatches.length)
        throw new Error(`${expected.label} deployment mode did not take effect: ${mismatches.join(', ')}.`);
}

function inspectDeploymentImage(deployment) {
    const expectedImage = buildDeploymentImageReference(deployment.revision);
    const containerImage = runCommand('docker', ['inspect', '--format', '{{.Config.Image}}', CONTAINER_NAME]);
    if (!containerImage.ok) throw new Error(`无法读取部署容器镜像：${pickFailureOutput(containerImage)}`);

    const imageRevision = runCommand('docker', [
        'image',
        'inspect',
        '--format',
        '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
        expectedImage
    ]);
    if (!imageRevision.ok) throw new Error(`无法读取部署镜像 revision：${pickFailureOutput(imageRevision)}`);

    const identity = { image: containerImage.stdout.trim(), revision: imageRevision.stdout.trim().toLowerCase() };
    assertDeploymentImageIdentity(identity, deployment);
    return identity;
}

function inspectPublishedContainerPort() {
    const result = runCommand('docker', [
        'inspect',
        '--format',
        '{{json (index .NetworkSettings.Ports "4783/tcp")}}',
        CONTAINER_NAME
    ]);
    if (!result.ok) throw new Error(`无法读取部署容器端口映射：${pickFailureOutput(result)}`);
    return parsePublishedContainerPortBindings(result.stdout.trim());
}

/**
 * compose 在 stop/recreate 阶段失败时，容器可能已经被杀掉但没重新起来，
 * 服务就处于停机状态。这里只做判断，实际动作交给调用方执行。
 */
export function planComposeFailureRecovery({ containerExists, containerRunning }) {
    if (!containerExists) {
        return {
            action: 'none',
            hint: '构建或启动失败，当前没有可用容器。修好问题后重新运行 npm run deploy:local。'
        };
    }
    if (containerRunning) {
        return {
            action: 'none',
            hint: 'compose 报告失败，但容器仍在运行。先访问 /api/health 确认真实状态，再决定是否重跑。'
        };
    }
    return {
        action: 'start',
        hint: 'compose 报告失败，旧容器已停止、新容器没起来，本地服务当前是停机的。'
    };
}

function inspectContainerState() {
    const inspected = runCommand('docker', ['inspect', '--format', '{{.State.Running}}', CONTAINER_NAME]);
    if (!inspected.ok) return { containerExists: false, containerRunning: false };
    return { containerExists: true, containerRunning: inspected.stdout.trim() === 'true' };
}

async function recoverStoppedContainer() {
    const state = inspectContainerState();
    const plan = planComposeFailureRecovery(state);
    if (plan.action !== 'start') {
        return { recovered: false, ...plan };
    }
    const started = runCommand('docker', ['start', CONTAINER_NAME]);
    if (!started.ok) {
        return { recovered: false, ...plan, hint: `${plan.hint} 自动启动容器也失败了：${pickFailureOutput(started)}` };
    }
    try {
        const localConfig = inspectPublishedContainerPort();
        const probe = await waitForLocalEndpoints(localConfig.baseUrl, { attempts: 15 });
        return {
            recovered: true,
            action: 'start',
            service_url: localConfig.baseUrl,
            probe,
            hint: `已把容器重新拉起，服务恢复到 ${localConfig.baseUrl}；本次部署仍是失败的，请排查上面的输出后再重跑。`
        };
    } catch (error) {
        return {
            recovered: false,
            ...plan,
            hint: `${plan.hint} 容器已启动但健康检查没通过：${error instanceof Error ? error.message : String(error)}`
        };
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        printHelp();
        return;
    }

    assertComposeImageAutoCleanupDeploymentAllowed(options);
    // 依赖与安装脚本的约束在 Dockerfile 里要等构建镜像时才报，先在这里快速失败。
    if (!options.skipPreflight) assertDeployPreflight();
    const deployment = readCleanGitRevision();
    const docker = runCommand('docker', buildDockerComposeArgs(options), {
        env: buildDockerComposeEnv(process.env, deployment),
        timeoutMs: resolveDockerComposeTimeoutMs()
    });
    if (!docker.ok) {
        const output = pickFailureOutput(docker);
        const recovery = await recoverStoppedContainer();
        printJson({ ok: false, phase: 'docker-compose', output, recovery });
        process.exit(1);
    }

    const image = inspectDeploymentImage(deployment);
    const localConfig = inspectPublishedContainerPort();
    if (options.skipProbe) {
        printJson({ ok: true, phase: 'docker-compose', image, probe: 'skipped' });
        return;
    }

    const probe = await waitForLocalEndpoints(localConfig.baseUrl);
    assertLocalProbeMatchesMode(probe, options);
    printJson({ ok: true, phase: 'ready', deployment: { ...deployment, ...localConfig }, image, probe });
}

if (isMainModule(import.meta.url, process.argv[1])) {
    main().catch((error) => {
        printJson({ ok: false, error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
    });
}
