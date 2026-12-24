#!/usr/bin/env node

import { isMainModule } from './command-center-utils.mjs';
import { readPositiveIntegerEnv } from './env-utils.mjs';
import { validateSpaceUrl } from './hf-space-doctor-utils.mjs';

const DEFAULT_SPACE_URL = 'https://misonl-visual-journal.hf.space';
const KEEPALIVE_USER_AGENT = 'visual-journal-keepalive/1.0';
// 探 /api/health：它会真的写一次输出目录，磁盘满/权限错位这类故障才能被发现。
// /api/auth-status 只读一个环境变量，进程活着就返回 200，看不出这些故障。
const DEFAULT_KEEPALIVE_PATH = '/api/health';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 1;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

function normalizeUrl(rawUrl, path) {
    const urlError = validateSpaceUrl(rawUrl);
    if (urlError) {
        throw new Error(urlError.replace('HF Space URL', 'HF_SPACE_KEEPALIVE_URL'));
    }
    const baseUrl = new URL(rawUrl);
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return new URL(normalizedPath, baseUrl).toString();
}

function readExpectedPasswordRequired() {
    const rawValue = process.env.HF_SPACE_KEEPALIVE_EXPECT_PASSWORD_REQUIRED?.trim();
    if (!rawValue) return undefined;
    if (rawValue === 'true') return true;
    if (rawValue === 'false') return false;
    throw new Error('HF_SPACE_KEEPALIVE_EXPECT_PASSWORD_REQUIRED must be true or false');
}

function readResponseContentType(response) {
    return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() || 'unknown';
}

async function readJsonResponse(response) {
    const contentType = readResponseContentType(response);
    const text = await response.text();
    if (!text) return { body: undefined, contentType, bodyType: 'empty' };
    try {
        return { body: JSON.parse(text), contentType, bodyType: 'json' };
    } catch {
        return { body: undefined, contentType, bodyType: 'non-json' };
    }
}

function readKeepaliveConfig() {
    const spaceUrl = process.env.HF_SPACE_KEEPALIVE_URL?.trim() || DEFAULT_SPACE_URL;
    const path = process.env.HF_SPACE_KEEPALIVE_PATH?.trim() || DEFAULT_KEEPALIVE_PATH;
    const timeoutMs = readPositiveIntegerEnv('HF_SPACE_KEEPALIVE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1_000);
    const maxAttempts = readPositiveIntegerEnv('HF_SPACE_KEEPALIVE_MAX_ATTEMPTS', DEFAULT_MAX_ATTEMPTS);
    const retryDelayMs = readPositiveIntegerEnv('HF_SPACE_KEEPALIVE_RETRY_DELAY_MS', DEFAULT_RETRY_DELAY_MS);
    const retryMaxDelayMs = readPositiveIntegerEnv(
        'HF_SPACE_KEEPALIVE_RETRY_MAX_DELAY_MS',
        Math.max(DEFAULT_RETRY_MAX_DELAY_MS, retryDelayMs),
        retryDelayMs
    );
    const expectedPasswordRequired = readExpectedPasswordRequired();
    const authStatusPath = path.split('?')[0].replace(/\/+$/, '');
    if (expectedPasswordRequired !== undefined && !authStatusPath.endsWith('/api/auth-status')) {
        // 只有 /api/auth-status 的响应体里有 passwordRequired（/api/health 故意不带字段，
        // 免得把鉴权状态暴露给未认证探针），配在别的路径上这个期望永远满足不了。
        throw new Error(
            'HF_SPACE_KEEPALIVE_EXPECT_PASSWORD_REQUIRED 只对 /api/auth-status 有效，请同时设 HF_SPACE_KEEPALIVE_PATH=/api/auth-status'
        );
    }
    const url = normalizeUrl(spaceUrl, path);

    return { url, timeoutMs, maxAttempts, retryDelayMs, retryMaxDelayMs, expectedPasswordRequired };
}

function formatKeepaliveError(error, timeoutMs) {
    if (error?.name === 'AbortError') {
        return `Keepalive request timed out after ${timeoutMs}ms`;
    }
    return error instanceof Error ? error.message : String(error);
}

async function waitBeforeRetry(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryDelayMs(config, completedAttempts) {
    const multiplier = 2 ** Math.min(completedAttempts - 1, 30);
    return Math.min(config.retryDelayMs * multiplier, config.retryMaxDelayMs);
}

async function pingKeepaliveEndpointOnce(config, attemptLabel) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
    const startedAt = Date.now();

    try {
        const response = await fetch(config.url, {
            headers: {
                'User-Agent': KEEPALIVE_USER_AGENT
            },
            signal: controller.signal
        });
        const elapsedMs = Date.now() - startedAt;
        const result = await readJsonResponse(response);

        if (!response.ok) {
            throw new Error(
                `Keepalive endpoint failed with HTTP ${response.status} (${result.contentType}; ${result.bodyType} body)`
            );
        }
        if (result.bodyType === 'non-json') {
            throw new Error(`Keepalive endpoint returned non-JSON body (${result.contentType})`);
        }
        // 探到 /api/health 时要求 body 明确报告 ok；503 已经由 !response.ok 拦下，
        // 这里再挡一次「200 但自述 degraded」的降级情况。
        if (result.bodyType === 'json' && typeof result.body?.status === 'string' && result.body.status !== 'ok') {
            throw new Error(`keepalive health status is ${result.body.status}`);
        }
        if (
            config.expectedPasswordRequired !== undefined &&
            result.body?.passwordRequired !== config.expectedPasswordRequired
        ) {
            throw new Error(
                `passwordRequired expected ${config.expectedPasswordRequired}, got ${result.body?.passwordRequired}`
            );
        }

        console.log(
            JSON.stringify(
                {
                    ok: true,
                    url: config.url,
                    status: response.status,
                    elapsedMs,
                    contentType: result.contentType,
                    healthStatus: result.body?.status,
                    passwordRequired: result.body?.passwordRequired,
                    attempt: attemptLabel
                },
                null,
                2
            )
        );
    } finally {
        clearTimeout(timeout);
    }
}

async function pingKeepaliveEndpoint() {
    const config = readKeepaliveConfig();
    let lastError;

    for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
        try {
            const attemptLabel = `${attempt}/${config.maxAttempts}`;
            await pingKeepaliveEndpointOnce(config, attemptLabel);
            return;
        } catch (error) {
            lastError = error;
            const nextRetryDelayMs = attempt < config.maxAttempts ? getRetryDelayMs(config, attempt) : undefined;
            console.error(
                JSON.stringify(
                    {
                        ok: false,
                        attempt: `${attempt}/${config.maxAttempts}`,
                        error: formatKeepaliveError(error, config.timeoutMs),
                        ...(nextRetryDelayMs === undefined ? {} : { nextRetryDelayMs })
                    },
                    null,
                    2
                )
            );
            if (nextRetryDelayMs !== undefined) {
                await waitBeforeRetry(nextRetryDelayMs);
            }
        }
    }

    throw new Error(`Keepalive attempt already reported: ${formatKeepaliveError(lastError, config.timeoutMs)}`);
}

// 没有守卫的话，任何 import 这个模块的测试都会立刻打一轮线上 Space。
if (isMainModule(import.meta.url, process.argv[1])) {
    pingKeepaliveEndpoint().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith('Keepalive attempt already reported: ')) {
            console.error(JSON.stringify({ ok: false, error: message }, null, 2));
        }
        process.exit(1);
    });
}
