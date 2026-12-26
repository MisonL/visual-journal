import {
    buildChannelEnvConfig,
    buildRedactedChannelEnvPreview
} from '../skills/visual-journal-image-agent/scripts/lib/channel-capability-matrix.mjs';
import { FIXTURE_IMAGE_BASE64, createFixtureServer } from './local-image-upstream-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const matrixScript = join(repoRoot, 'skills/visual-journal-image-agent/scripts/channel-capability-matrix.mjs');
const testApiKey = 'test-upstream-token';
const testResponsesModel = 'gpt-5.4';

describe('channel capability matrix Skill script', () => {
    // 560 秒 = 三个 runMatrix 子进程 × 130 秒 + 一个解析子进程 × 90 秒 + 断言与 I/O 余量。
    // 此前这里写 180 秒，并按「`--timeout-ms` 出现三处 = 90 秒」算预算——那个值是**单次上游请求**
    // 的预算（一条矩阵最多发 5 次），出现次数不等于请求次数，子进程数与每请求预算都要算进去。
    //
    // 边界说清楚：本文件九条用例的显式上限相加是 560+420+7×170 = 2170 秒（约 36 分钟），远超 GitHub
    // Actions quality job 的 20 分钟
    // 作业上限。这只在「每条用例的子进程同时挂死」这种病态情形下才会走满；那种情况下先收到的是作业
    // 超时，harness 的 `[harness] …SIGKILL` 标注只对已经跑完的用例有效。正常情形整文件实测：单独跑 8.2 秒、整轮并发（负载 100+）57.3 秒。
    it(
        'writes a private directly usable channel configuration after all modes pass',
        { timeout: 560_000 },
        async () => {
            const fixture = await startServer(createFixtureServer());
            const tempRoot = mkdtempSync(join(tmpdir(), 'channel-capability-matrix-'));
            const outputPath = join(tempRoot, 'channel.env');
            try {
                const result = await runMatrix(
                    [
                        '--base-url',
                        `${fixture.baseUrl}/v1`,
                        '--responses-model',
                        testResponsesModel,
                        '--allow-billable',
                        '--confirm-billable',
                        '--write-env-file',
                        outputPath,
                        '--channel-id',
                        'fixture-upstream',
                        '--timeout-ms',
                        // 单次上游请求的预算按共享机器的实测负载留余量：本机负载 685 时 5000 毫秒会被
                        // 直接打满，脚本以非零退出，用例只报「status !== 0」而看不出是超时。
                        // 夹具是本地的假上游，放宽这个值不会让真回归变成通过（失败仍会体现在
                        // report.ok / matrix 断言上）。
                        '15000'
                    ],
                    { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
                );

                assert.equal(
                    result.status,
                    0,
                    `矩阵脚本非零退出（stderr 摘要）：${result.stderr.trim().slice(0, 300) || '（无输出）'}`
                );
                assert.equal(result.stderr.trim(), '');
                assert.doesNotMatch(result.stdout, new RegExp(testApiKey));
                const report = JSON.parse(result.stdout);
                assert.equal(report.ok, true);
                assert.deepEqual(report.matrix.passed, [
                    'images-non-stream',
                    'images-sse',
                    'responses-non-stream',
                    'responses-sse'
                ]);
                assert.deepEqual(report.matrix.failed, []);
                assert.equal(report.configuration.ready, true);
                assert.deepEqual(report.configuration.tested_request_modes, [
                    'images-non-stream',
                    'images-sse',
                    'responses-non-stream',
                    'responses-sse'
                ]);
                assert.deepEqual(report.configuration.enabled_request_modes, ['images-non-stream']);
                assert.deepEqual(report.onboarding.test_request_modes, [
                    'images-non-stream',
                    'images-sse',
                    'responses-non-stream',
                    'responses-sse'
                ]);
                assert.deepEqual(report.onboarding.tested_request_modes, [
                    'images-non-stream',
                    'images-sse',
                    'responses-non-stream',
                    'responses-sse'
                ]);
                assert.deepEqual(report.onboarding.enabled_request_modes, ['images-non-stream']);
                assert.equal(report.configuration.request_mode_selection, 'default');
                assert.equal(report.write.written, true);
                assert.deepEqual(report.configuration.env_preview, [
                    'OPENAI_CHANNEL_1_ID=fixture-upstream',
                    `OPENAI_CHANNEL_1_BASE_URL=${fixture.baseUrl}/v1`,
                    'OPENAI_CHANNEL_1_API_KEYS=[redacted]',
                    'OPENAI_CHANNEL_1_REQUEST_MODES=images-non-stream',
                    'OPENAI_CHANNEL_1_REQUEST_MODE_PRIORITY=images-non-stream',
                    'IMAGE_GENERATION_BACKEND=images-api',
                    'IMAGE_STREAMING_STRATEGY=auto'
                ]);

                const content = readFileSync(outputPath, 'utf8');
                assert.match(content, /OPENAI_CHANNEL_1_ID=fixture-upstream/);
                assert.match(content, new RegExp(`OPENAI_CHANNEL_1_BASE_URL=${escapeRegExp(`${fixture.baseUrl}/v1`)}`));
                assert.match(content, new RegExp(`OPENAI_CHANNEL_1_API_KEYS=${testApiKey}`));
                assert.match(content, /OPENAI_CHANNEL_1_REQUEST_MODES=images-non-stream/);
                assert.match(content, /OPENAI_CHANNEL_1_REQUEST_MODE_PRIORITY=images-non-stream/);
                assert.match(content, /IMAGE_GENERATION_BACKEND=images-api/);
                assert.match(content, /IMAGE_STREAMING_STRATEGY=auto/);
                assert.doesNotMatch(content, /ENABLE_RESPONSES_IMAGE_BACKEND/);
                assert.doesNotMatch(content, /OPENAI_RESPONSES_API_MODEL/);
                assert.equal(statSync(outputPath).mode & 0o777, 0o600);

                const resolvedConfig = await resolveGeneratedConfig(outputPath);
                assert.equal(resolvedConfig.status, 0);
                assert.equal(resolvedConfig.stderr.trim(), '');
                assert.deepEqual(resolvedConfig.value, {
                    channel: {
                        id: 'fixture-upstream',
                        base_url: `${fixture.baseUrl}/v1`,
                        request_modes: ['images-non-stream'],
                        request_mode_priority: ['images-non-stream']
                    },
                    image_backend: 'images-api',
                    streaming_strategy: 'auto'
                });

                const refused = await runMatrix(
                    [
                        '--base-url',
                        `${fixture.baseUrl}/v1`,
                        '--responses-model',
                        testResponsesModel,
                        '--allow-billable',
                        '--confirm-billable',
                        '--write-env-file',
                        outputPath,
                        '--channel-id',
                        'fixture-upstream',
                        '--timeout-ms',
                        '15000'
                    ],
                    { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
                );
                assert.equal(refused.status, 2);
                assert.match(refused.stderr, /已存在/);
                assert.equal(refused.stdout.trim(), '');

                const overwritten = await runMatrix(
                    [
                        '--base-url',
                        `${fixture.baseUrl}/v1`,
                        '--responses-model',
                        testResponsesModel,
                        '--allow-billable',
                        '--confirm-billable',
                        '--write-env-file',
                        outputPath,
                        '--channel-id',
                        'fixture-upstream',
                        '--timeout-ms',
                        '15000',
                        '--overwrite'
                    ],
                    { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
                );
                assert.equal(overwritten.status, 0);
                assert.equal(JSON.parse(overwritten.stdout).write.written, true);
                assert.equal(statSync(outputPath).mode & 0o777, 0o600);
            } finally {
                await fixture.close();
                rmSync(tempRoot, { recursive: true, force: true });
            }
        }
    );

    it('writes only the verified Images API mode and preserves fixed probe order', { timeout: 170_000 }, async () => {
        const calls = [];
        const fixture = await startServer(
            createServer(async (request, response) => {
                const url = new URL(request.url || '/', 'http://fixture.local');
                if (request.method === 'GET' && url.pathname === '/v1/models') {
                    calls.push({ method: request.method, path: url.pathname });
                    sendJson(response, 200, { data: [{ id: 'gpt-image-2' }, { id: testResponsesModel }] });
                    return;
                }
                if (request.method === 'POST' && url.pathname === '/v1/images/generations') {
                    const body = await readJsonBody(request);
                    calls.push({ method: request.method, path: url.pathname, stream: body.stream === true });
                    if (body.stream === true) {
                        sendJson(response, 502, { error: { message: 'images sse unavailable' } });
                        return;
                    }
                    sendJson(response, 200, { data: [{ b64_json: FIXTURE_IMAGE_BASE64 }] });
                    return;
                }
                if (request.method === 'POST' && url.pathname === '/v1/responses') {
                    const body = await readJsonBody(request);
                    calls.push({ method: request.method, path: url.pathname, stream: body.stream === true });
                    sendJson(response, 503, { error: { message: 'responses unavailable' } });
                    return;
                }
                sendJson(response, 404, { error: { message: 'unknown route' } });
            })
        );
        const tempRoot = mkdtempSync(join(tmpdir(), 'channel-capability-matrix-partial-'));
        const outputPath = join(tempRoot, 'partial.env');
        try {
            const result = await runMatrix(
                [
                    '--base-url',
                    `${fixture.baseUrl}/v1`,
                    '--responses-model',
                    testResponsesModel,
                    '--allow-billable',
                    '--confirm-billable',
                    '--write-env-file',
                    outputPath,
                    '--channel-index',
                    '2',
                    '--channel-id',
                    'images-only',
                    '--timeout-ms',
                    '15000'
                ],
                { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
            );

            assert.equal(result.status, 0);
            const report = JSON.parse(result.stdout);
            assert.deepEqual(report.matrix.passed, ['images-non-stream']);
            assert.deepEqual(report.matrix.failed, ['images-sse', 'responses-non-stream', 'responses-sse']);
            assert.equal(report.matrix.coverage_complete, true);
            assert.equal(report.configuration.ready, true);
            assert.deepEqual(report.onboarding.test_request_modes, [
                'images-non-stream',
                'images-sse',
                'responses-non-stream',
                'responses-sse'
            ]);
            assert.deepEqual(report.onboarding.tested_request_modes, ['images-non-stream']);
            assert.deepEqual(report.onboarding.enabled_request_modes, ['images-non-stream']);
            assert.equal(report.write.written, true);
            assert.deepEqual(calls, [
                { method: 'GET', path: '/v1/models' },
                { method: 'POST', path: '/v1/images/generations', stream: false },
                { method: 'POST', path: '/v1/images/generations', stream: true },
                { method: 'POST', path: '/v1/responses', stream: false },
                { method: 'POST', path: '/v1/responses', stream: true }
            ]);

            const content = readFileSync(outputPath, 'utf8');
            assert.match(content, /OPENAI_CHANNEL_2_REQUEST_MODES=images-non-stream/);
            assert.match(content, /OPENAI_CHANNEL_2_REQUEST_MODE_PRIORITY=images-non-stream/);
            assert.match(content, /IMAGE_GENERATION_BACKEND=images-api/);
            assert.match(content, /IMAGE_STREAMING_STRATEGY=auto/);
            assert.doesNotMatch(content, /ENABLE_RESPONSES_IMAGE_BACKEND/);
            assert.doesNotMatch(content, /OPENAI_RESPONSES_API_MODEL/);
        } finally {
            await fixture.close();
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    // 420 秒 = 两个 runMatrix × 130 秒 + 一个解析子进程 × 90 秒 + 余量；runner 默认的 60 秒连一个
    // 子进程都装不下。
    it('selects the Responses backend when no Images API request mode is usable', { timeout: 420_000 }, async () => {
        const calls = [];
        const fixture = await startServer(
            createServer(async (request, response) => {
                const url = new URL(request.url || '/', 'http://fixture.local');
                if (request.method === 'GET' && url.pathname === '/v1/models') {
                    calls.push({ method: request.method, path: url.pathname });
                    sendJson(response, 200, { data: [{ id: 'gpt-image-2' }, { id: testResponsesModel }] });
                    return;
                }
                if (request.method === 'POST' && url.pathname === '/v1/images/generations') {
                    const body = await readJsonBody(request);
                    calls.push({ method: request.method, path: url.pathname, stream: body.stream === true });
                    sendJson(response, 503, { error: { message: 'images unavailable' } });
                    return;
                }
                if (request.method === 'POST' && url.pathname === '/v1/responses') {
                    const body = await readJsonBody(request);
                    calls.push({ method: request.method, path: url.pathname, stream: body.stream === true });
                    if (body.stream === true) {
                        sendJson(response, 503, { error: { message: 'responses sse unavailable' } });
                        return;
                    }
                    sendJson(response, 200, {
                        output: [
                            {
                                type: 'image_generation_call',
                                status: 'completed',
                                result: `data:image/png;base64,${FIXTURE_IMAGE_BASE64}`
                            }
                        ]
                    });
                    return;
                }
                sendJson(response, 404, { error: { message: 'unknown route' } });
            })
        );
        const tempRoot = mkdtempSync(join(tmpdir(), 'channel-capability-matrix-responses-only-'));
        const outputPath = join(tempRoot, 'responses-only.env');
        try {
            const defaultResult = await runMatrix(
                [
                    '--base-url',
                    `${fixture.baseUrl}/v1`,
                    '--responses-model',
                    testResponsesModel,
                    '--allow-billable',
                    '--confirm-billable',
                    '--write-env-file',
                    outputPath,
                    '--channel-index',
                    '3',
                    '--channel-id',
                    'responses-only',
                    '--timeout-ms',
                    '15000'
                ],
                { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
            );
            assert.equal(defaultResult.status, 1);
            const defaultReport = JSON.parse(defaultResult.stdout);
            assert.equal(defaultReport.configuration.request_mode_selection, 'default');
            assert.deepEqual(defaultReport.configuration.enabled_request_modes, ['images-non-stream']);
            assert.deepEqual(defaultReport.onboarding.test_request_modes, [
                'images-non-stream',
                'images-sse',
                'responses-non-stream',
                'responses-sse'
            ]);
            assert.deepEqual(defaultReport.onboarding.tested_request_modes, ['responses-non-stream']);
            assert.deepEqual(defaultReport.onboarding.enabled_request_modes, ['images-non-stream']);
            assert.ok(defaultReport.configuration.blocking_reasons.includes('enabled_request_modes_not_passed'));
            assert.equal(defaultReport.write.written, false);
            assert.equal(existsSync(outputPath), false);
            calls.length = 0;

            const result = await runMatrix(
                [
                    '--base-url',
                    `${fixture.baseUrl}/v1`,
                    '--responses-model',
                    testResponsesModel,
                    '--allow-billable',
                    '--confirm-billable',
                    '--enable-request-modes',
                    'responses-non-stream',
                    '--write-env-file',
                    outputPath,
                    '--channel-index',
                    '3',
                    '--channel-id',
                    'responses-only',
                    '--timeout-ms',
                    '15000'
                ],
                { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
            );

            assert.equal(result.status, 0);
            const report = JSON.parse(result.stdout);
            assert.deepEqual(report.matrix.passed, ['responses-non-stream']);
            assert.deepEqual(report.matrix.failed, ['images-non-stream', 'images-sse', 'responses-sse']);
            assert.equal(report.configuration.ready, true);
            assert.deepEqual(report.onboarding.test_request_modes, [
                'images-non-stream',
                'images-sse',
                'responses-non-stream',
                'responses-sse'
            ]);
            assert.deepEqual(report.onboarding.tested_request_modes, ['responses-non-stream']);
            assert.deepEqual(report.onboarding.enabled_request_modes, ['responses-non-stream']);
            assert.equal(report.configuration.image_backend, 'responses-image-generation');
            assert.equal(report.configuration.streaming_strategy, 'auto');
            assert.equal(report.write.written, true);
            assert.deepEqual(calls, [
                { method: 'GET', path: '/v1/models' },
                { method: 'POST', path: '/v1/images/generations', stream: false },
                { method: 'POST', path: '/v1/images/generations', stream: true },
                { method: 'POST', path: '/v1/responses', stream: false },
                { method: 'POST', path: '/v1/responses', stream: true }
            ]);

            const content = readFileSync(outputPath, 'utf8');
            assert.match(content, /OPENAI_CHANNEL_3_REQUEST_MODES=responses-non-stream/);
            assert.match(content, /OPENAI_CHANNEL_3_REQUEST_MODE_PRIORITY=responses-non-stream/);
            assert.match(content, /IMAGE_GENERATION_BACKEND=responses-image-generation/);
            assert.match(content, /IMAGE_STREAMING_STRATEGY=auto/);
            assert.match(content, /ENABLE_RESPONSES_IMAGE_BACKEND=true/);
            assert.match(content, new RegExp(`OPENAI_RESPONSES_API_MODEL=${testResponsesModel}`));

            const resolvedConfig = await resolveGeneratedConfig(outputPath);
            assert.equal(resolvedConfig.status, 0);
            assert.equal(resolvedConfig.stderr.trim(), '');
            assert.equal(resolvedConfig.value.channel.id, 'responses-only');
            assert.deepEqual(resolvedConfig.value.channel.request_modes, ['responses-non-stream']);
            assert.equal(resolvedConfig.value.image_backend, 'responses-image-generation');
            assert.equal(resolvedConfig.value.streaming_strategy, 'auto');
        } finally {
            await fixture.close();
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('refuses a remote URL-only result and leaves the target absent', { timeout: 170_000 }, async () => {
        const fixture = await startServer(
            createServer(async (request, response) => {
                const url = new URL(request.url || '/', 'http://fixture.local');
                if (request.method === 'GET' && url.pathname === '/v1/models') {
                    sendJson(response, 200, { data: [{ id: 'gpt-image-2' }, { id: testResponsesModel }] });
                    return;
                }
                if (request.method === 'POST' && url.pathname === '/v1/images/generations') {
                    await readJsonBody(request);
                    sendJson(response, 200, { data: [{ url: 'https://cdn.example.test/generated.png' }] });
                    return;
                }
                if (request.method === 'POST' && url.pathname === '/v1/responses') {
                    await readJsonBody(request);
                    sendJson(response, 503, { error: { message: 'responses unavailable' } });
                    return;
                }
                sendJson(response, 404, { error: { message: 'unknown route' } });
            })
        );
        const tempRoot = mkdtempSync(join(tmpdir(), 'channel-capability-matrix-remote-url-'));
        const outputPath = join(tempRoot, 'remote-url.env');
        try {
            const result = await runMatrix(
                [
                    '--base-url',
                    `${fixture.baseUrl}/v1`,
                    '--responses-model',
                    testResponsesModel,
                    '--allow-billable',
                    '--confirm-billable',
                    '--write-env-file',
                    outputPath,
                    '--channel-id',
                    'remote-url-only',
                    '--timeout-ms',
                    '15000'
                ],
                { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
            );

            assert.equal(result.status, 1);
            assert.doesNotMatch(result.stdout, new RegExp(testApiKey));
            const report = JSON.parse(result.stdout);
            assert.deepEqual(report.matrix.passed, []);
            assert.equal(report.matrix.modes['images-non-stream'].has_remote_url_result, true);
            assert.equal(report.configuration.ready, false);
            assert.deepEqual(report.onboarding.test_request_modes, [
                'images-non-stream',
                'images-sse',
                'responses-non-stream',
                'responses-sse'
            ]);
            assert.deepEqual(report.onboarding.tested_request_modes, []);
            assert.deepEqual(report.onboarding.enabled_request_modes, ['images-non-stream']);
            assert.deepEqual(report.configuration.blocking_reasons, [
                'no_consumable_image_mode',
                'enabled_request_modes_not_passed'
            ]);
            assert.equal(report.write.written, false);
            assert.equal(report.write.reason, 'configuration_not_ready');
            assert.equal(existsSync(outputPath), false);
        } finally {
            await fixture.close();
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    // 显式上限：这几条今天不起上游探测，但脚本的 `--timeout-ms` 默认就是 30000，回归一旦变成
    // 「先探测再拒」就会撞上 runner 默认 60 秒，红的时候同样只剩 `test timed out`。
    it(
        'requires explicit billable permission before it accepts a private output target',
        { timeout: 170_000 },
        async () => {
            const tempRoot = mkdtempSync(join(tmpdir(), 'channel-capability-matrix-non-billable-'));
            const outputPath = join(tempRoot, 'unverified.env');
            try {
                const result = await runMatrix(
                    [
                        '--base-url',
                        'http://127.0.0.1:9/v1',
                        '--write-env-file',
                        outputPath,
                        // 早拒路径本来不发请求，但预算算式对所有调用点都要成立：不传这个值时脚本
                        // 用默认 30000，「5×30=150 秒」就超过 130 秒硬上限。
                        '--timeout-ms',
                        '15000'
                    ],
                    {
                        GPT_IMAGE_UPSTREAM_API_KEY: testApiKey
                    }
                );

                assert.equal(result.status, 2);
                assert.match(result.stderr, /--allow-billable/);
                assert.equal(result.stdout.trim(), '');
                assert.equal(existsSync(outputPath), false);
            } finally {
                rmSync(tempRoot, { recursive: true, force: true });
            }
        }
    );

    it(
        'requires a separate confirmation flag before a billable capability matrix can run',
        { timeout: 170_000 },
        async () => {
            const result = await runMatrix(
                ['--base-url', 'http://127.0.0.1:9/v1', '--allow-billable', '--timeout-ms', '15000'],
                {
                    GPT_IMAGE_UPSTREAM_API_KEY: testApiKey
                }
            );

            assert.equal(result.status, 2);
            assert.match(result.stderr, /--confirm-billable/);
            assert.equal(result.stdout.trim(), '');
        }
    );

    it(
        'rejects a billable matrix without an API key before contacting the upstream',
        { timeout: 170_000 },
        async () => {
            const calls = [];
            const fixture = await startServer(
                createServer((request, response) => {
                    calls.push(request.url);
                    sendJson(response, 500, { error: { message: 'unexpected probe' } });
                })
            );
            try {
                const result = await runMatrix(
                    [
                        '--base-url',
                        `${fixture.baseUrl}/v1`,
                        '--allow-billable',
                        '--confirm-billable',
                        '--timeout-ms',
                        '15000'
                    ],
                    {}
                );

                assert.equal(result.status, 2);
                assert.match(result.stderr, /需要有效的 GPT_IMAGE_UPSTREAM_API_KEY/);
                assert.match(result.stderr, /未发送计费探针/);
                assert.equal(result.stdout.trim(), '');
                assert.deepEqual(calls, []);
            } finally {
                await fixture.close();
            }
        }
    );

    it('rejects remote plain HTTP before starting any upstream probe', { timeout: 170_000 }, async () => {
        const result = await runMatrix(
            [
                '--base-url',
                'http://images.internal.example.test/v1',
                '--allow-billable',
                '--confirm-billable',
                '--timeout-ms',
                '15000'
            ],
            { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey }
        );

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--allow-plain-http/);
        assert.equal(result.stdout.trim(), '');
    });

    it('requires explicit confirmation before adding a remote plain HTTP allowlist', { timeout: 170_000 }, async () => {
        const baseUrl = 'http://images.internal.example.test/v1';
        assert.throws(
            () =>
                buildChannelEnvConfig({
                    channelIndex: 4,
                    channelId: 'invalid channel',
                    baseUrl,
                    apiKey: testApiKey,
                    requestModes: ['images-non-stream'],
                    allowPlainHttp: true
                }),
            /channel_id/
        );
        assert.throws(
            () =>
                buildChannelEnvConfig({
                    channelIndex: 4,
                    channelId: 'plain-http',
                    baseUrl: 'https://user:secret@example.test/v1',
                    apiKey: testApiKey,
                    requestModes: ['images-non-stream'],
                    allowPlainHttp: true
                }),
            /不能包含凭据/
        );
        assert.throws(
            () =>
                buildChannelEnvConfig({
                    channelIndex: 4,
                    channelId: 'plain-http',
                    baseUrl,
                    apiKey: 'key,with-comma',
                    requestModes: ['images-non-stream'],
                    allowPlainHttp: true
                }),
            /api_key_contains_comma/
        );
        assert.throws(
            () =>
                buildChannelEnvConfig({
                    channelIndex: 4,
                    channelId: 'plain-http',
                    baseUrl,
                    apiKey: testApiKey,
                    requestModes: ['images-non-stream'],
                    requestModePriority: ['images-sse'],
                    allowPlainHttp: true
                }),
            /request_mode_priority/
        );
        assert.throws(
            () =>
                buildChannelEnvConfig({
                    channelIndex: 4,
                    channelId: 'plain-http',
                    baseUrl,
                    apiKey: testApiKey,
                    requestModes: ['images-non-stream']
                }),
            /--allow-plain-http/
        );
        assert.throws(
            () =>
                buildRedactedChannelEnvPreview({
                    channelIndex: 4,
                    channelId: 'plain-http',
                    baseUrl,
                    requestModes: ['images-non-stream']
                }),
            /--allow-plain-http/
        );
        const config = buildChannelEnvConfig({
            channelIndex: 4,
            channelId: 'plain-http',
            baseUrl,
            apiKey: testApiKey,
            requestModes: ['images-non-stream'],
            allowPlainHttp: true
        });
        const preview = buildRedactedChannelEnvPreview({
            channelIndex: 4,
            channelId: 'plain-http',
            baseUrl,
            requestModes: ['images-non-stream'],
            allowPlainHttp: true
        });

        assert.match(config, new RegExp(`OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS=${escapeRegExp(baseUrl)}`));
        assert.ok(preview.includes(`OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS=${baseUrl}`));
        assert.doesNotMatch(config, /OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS=http:\/\/127\.0\.0\.1/);

        const tempRoot = mkdtempSync(join(tmpdir(), 'channel-capability-matrix-plain-http-'));
        const outputPath = join(tempRoot, 'plain-http.env');
        try {
            writeFileSync(outputPath, config, { mode: 0o600 });
            const resolvedConfig = await resolveGeneratedConfig(outputPath);
            assert.equal(resolvedConfig.status, 0);
            assert.equal(resolvedConfig.stderr.trim(), '');
            assert.equal(resolvedConfig.value.channel.base_url, baseUrl);
            assert.deepEqual(resolvedConfig.value.channel.request_modes, ['images-non-stream']);
            assert.equal(resolvedConfig.value.image_backend, 'images-api');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});

async function startServer(server) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => closeServer(server)
    };
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        server.close((error) => {
            if (error) reject(error);
            else resolve();
        });
    });
}

// 子进程硬上限。下面三个文件的行号一律按 `0a1d129` 计（本仓两份同名 `channel-capability-matrix.mjs`，
// 一处是 skills/…/scripts/ 下的可执行脚本，另一处是 scripts/lib/ 下的纯函数库，别混）：
//  - `--timeout-ms` 只约束**单次上游请求**：探针每次 fetch 自建 AbortController
//    （`skills/visual-journal-image-agent/scripts/probe-upstream-image.mjs:693-694`），一条矩阵最多
//    发 5 次（同文件 `:258` 的 `GET /v1/models` + `:271-273` 对四种模式各一发，循环不短路）；
//  - 矩阵脚本自己 spawn 探针，且只有这一处 spawn
//    （`skills/visual-journal-image-agent/scripts/channel-capability-matrix.mjs:303`），所以一次
//    runMatrix = 两个进程、五个请求；
//  - DNS 探测没有计时器（`probe-upstream-image.mjs:205-217` 直接 `await dns.lookup`），TLS 探测才带
//    `timeout`（同文件 `:234`）——名字解析卡住时只有本层能收。
// 脚本自己卡在 spawn/stdio 上时那些计时器根本没在跑；没有这一层，先到的永远是 node:test 的外层上限，
// 红的时候只剩一句 `test timed out`。
//
// 取值要同时满足两件事：大于单个子进程的合法最坏耗时（否则慢但健康的子进程被自己人打死），又小于
// 调用它的用例上限（否则这一层永远轮不到先触发）。`b130b94` 两条都破（150 秒 > 当时八条用例的 120 秒，
// 又与 5×30 秒的合法最坏打平）；`b34b409` 只修了第二条（90 秒确实小于全部用例上限），第一条反而更糟。
// 130 秒 = 5×15（五个 fetch 计时器全卡满）+ 15（TLS 探测另有一个 timeoutMs 计时器）+ 30（两次起
// 进程）+ 20 秒余量（stdio 收尾等没有计时器可管的部分）。四个分项相加正好 130，没有暗账。DNS 探测**没有**任何计时器，那条一旦卡住，
// 本层是唯一能收手的一层——这也是它必须大于「全部计时器打满」的原因。
// 起进程那 30 秒是照着本仓最坏实测留的下限：`scripts/command-center.test.mjs:2426-2428` 记的是负载 194
// 时光 `node --import tsx` 就要 30.25 秒，而本层这两个进程都不带 tsx，只算两次裸 `node` 启动。
// 用例预算按「该用例内所有子进程硬上限之和 + 断言与 I/O 余量」给。
// `b34b409` 用 90 秒配 5×30 秒的内层，是把「`--timeout-ms` 出现次数」当成「请求次数」算的——
// 每处那个值管的是单次请求，不是一条矩阵的总时长。
const DEFAULT_HARD_CHILD_KILL_MS = 130_000;

function runMatrix(args, env, hardKillMs = DEFAULT_HARD_CHILD_KILL_MS) {
    return new Promise((resolveResult) => {
        const child = spawn(process.execPath, [matrixScript, ...args], {
            cwd: repoRoot,
            env: {
                ...buildIsolatedEnvironment(),
                ...env
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            // 矩阵脚本自己还会 spawn 一个探针子进程（`skills/visual-journal-image-agent/scripts/
            // channel-capability-matrix.mjs:303`，按 `0a1d129` 计），且用的是 pipe 而不是 inherit，所以
            // 孙进程不持我们的管道、`close` 不会被它拖住。不独立成组的话 SIGKILL 只打死父进程，探针会
            // 继续跑完它自己的 5×15 秒，白占整轮并发测试的 CPU。
            // 边界：Windows 上 detached 本身不抛（走 CREATE_NEW_PROCESS_GROUP），抛的是下面按负 pid
            // 发信号那一行；catch 只能退回单进程 kill，**孙进程在那个平台上仍然收不掉**。
            detached: true
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
        });
        let killed = false;
        const killer = setTimeout(() => {
            // 按进程组收（detached 让 pid == pgid）：父进程和它派出的探针子进程一起走。
            // 已退出的进程组会抛 ESRCH，catch 成 false，避免出现「正常退出却被标成 SIGKILL」。
            try {
                process.kill(-child.pid, 'SIGKILL');
                killed = true;
            } catch {
                // 两种可能：进程组已经没了（子进程正常退出，什么都不用做），或者平台没有
                // 进程组语义（Windows 上 `process.kill(-pid)` 直接抛）。后者必须退回单进程 kill，
                // 否则挂死的子进程一个都收不掉，只能等 node:test 掐——正是本层要消灭的形状。
                killed = child.kill('SIGKILL');
            }
        }, hardKillMs);
        killer.unref?.();
        child.once('error', () => {
            clearTimeout(killer);
            resolveResult({ status: undefined, stdout, stderr });
        });
        // 退出即撤定时器：`close` 要等 stdio 排干，慢管道上可能晚于硬上限，那时再置 killed 就假了。
        child.once('exit', () => {
            clearTimeout(killer);
        });
        child.once('close', (status) => {
            clearTimeout(killer);
            resolveResult({
                status: status ?? undefined,
                stdout,
                stderr: killed ? `${stderr}\n[harness] 子进程超过 ${hardKillMs}ms 硬上限被 SIGKILL` : stderr
            });
        });
    });
}

// 同 runMatrix：这条子进程也可能挂死，没有自己的收口层时，先到的还是 node:test 上限。
// 它比矩阵那条更宽（140 秒对 130 秒）：这一条用 `node --import tsx` 起进程，而本仓对 tsx 启动的
// 实测下限就是「负载 194 时 30.25 秒超时、负载 256 时 45 秒预算下仍在输出」（
// `scripts/command-center.test.mjs:2426-2428`，按 `0a1d129` 计）。它不做网络工作，所以慢只慢在起进程。
// 上限仍必须小于调用它的用例上限：用到它的三条是 560/420/170 秒，最小那条 170 秒还留 30 秒余量。
const RESOLVE_HARD_KILL_MS = 140_000;

function resolveGeneratedConfig(envFilePath) {
    const script = [
        "import { parseChannelPoolConfig } from './src/lib/channel-router.ts';",
        "import { readImageGenerationBackend, readImageStreamingStrategy } from './src/lib/image-upstream-strategy.ts';",
        'const formData = new FormData();',
        'const config = parseChannelPoolConfig(process.env);',
        'const credential = config.credentials[0];',
        'console.log(JSON.stringify({',
        '  channel: {',
        '    id: credential.channelId,',
        '    base_url: credential.baseUrl,',
        '    request_modes: credential.requestModes,',
        '    request_mode_priority: credential.requestModePriority',
        '  },',
        '  image_backend: readImageGenerationBackend(formData),',
        '  streaming_strategy: readImageStreamingStrategy(formData)',
        '}));'
    ].join('\n');
    return new Promise((resolveResult) => {
        const child = spawn(
            process.execPath,
            ['--env-file', envFilePath, '--import', 'tsx', '--input-type=module', '--eval', script],
            {
                cwd: repoRoot,
                env: buildIsolatedEnvironment(),
                stdio: ['ignore', 'pipe', 'pipe']
            }
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
        });
        // 这条子进程不发网络请求，90 秒纯粹是「起进程 + 卡住」的兜底：没有它时挂死同样只能由
        // 外层 node:test 掐掉，红相还是没有原因的一句 `test timed out`。
        let killed = false;
        const killer = setTimeout(() => {
            killed = child.kill('SIGKILL');
        }, RESOLVE_HARD_KILL_MS);
        killer.unref?.();
        child.once('error', () => {
            clearTimeout(killer);
            resolveResult({ status: undefined, stderr, value: undefined });
        });
        child.once('exit', () => {
            clearTimeout(killer);
        });
        child.once('close', (status) => {
            clearTimeout(killer);
            let value;
            try {
                value = JSON.parse(stdout);
            } catch {}
            resolveResult({
                status: status ?? undefined,
                stderr: killed
                    ? `${stderr}\n[harness] 解析子进程超过 ${RESOLVE_HARD_KILL_MS}ms 硬上限被 SIGKILL`
                    : stderr,
                value
            });
        });
    });
}

function buildIsolatedEnvironment() {
    const keepNames = ['HOME', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE'];
    const environment = { GPT_IMAGE_AGENT_LOAD_ENV_FILE: '0' };
    for (const name of keepNames) {
        if (process.env[name] !== undefined) environment[name] = process.env[name];
    }
    return environment;
}

async function readJsonBody(request) {
    let text = '';
    request.setEncoding('utf8');
    for await (const chunk of request) text += chunk;
    return text ? JSON.parse(text) : {};
}

function sendJson(response, status, body) {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
