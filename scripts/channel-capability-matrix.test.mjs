import {
    buildChannelEnvConfig,
    buildRedactedChannelEnvPreview
} from '../skills/visual-journal-image-agent/scripts/lib/channel-capability-matrix.mjs';
import { FIXTURE_IMAGE_BASE64, createFixtureServer } from './local-image-upstream-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
    // 560 秒 = 三个 runMatrix 子进程 × 130 秒 + 一个解析子进程 × 140 秒 + 断言与 I/O 余量。
    // 此前这里写 180 秒，并按「`--timeout-ms` 出现三处 = 90 秒」算预算——那个值是**单次上游请求**
    // 的预算（一条矩阵最多发 5 次），出现次数不等于请求次数，子进程数与每请求预算都要算进去。
    //
    // 边界说清楚：本文件十一条用例里十条的显式上限相加是 560+420+8×170 = 2340 秒（39 分钟），剩一条
    // 继承 runner 默认 60 秒；合计远超 GitHub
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

    // 硬上限必须能把**整个进程组**收掉：矩阵脚本自己会 spawn 一个探针子进程，只杀父进程的话探针会
    // 带着它自己的单次请求预算继续在场上跑，占掉整轮并发测试的 CPU（见上面 detached 的注释）。
    // 夹具故意不回应，所以探针一定还卡在 fetch 上；这条给的是单次请求 60 秒、硬上限 45 秒，
    // 给「两次 node 起进程」留出与文件其它处记账一致的 30 秒预算，再让本层先到。
    // 注入验证：把计时器与 exit 两处的 `process.kill(-child.pid, 'SIGKILL')` 都换成
    // `child.kill('SIGKILL')`（只杀父），下面那条「同组探针仍存活」会红（实测 1 fail）；只换一处
    // 不会红——另一处仍在收尸，所以这条用例证明的是「组会被收掉」，不是「哪个站点收的」。
    it('collects the probe grandchild when the matrix child is hard-killed', { timeout: 170_000 }, async () => {
        // Windows 上读不到进程表（listLiveProbesInGroup 返回 null），这条钉不住残留；直接跳过，
        // 别让一条「查不到」的断言把支持平台的整轮测试打红。边界与 runMatrix 的 catch 一致。
        if (process.platform === 'win32') return;
        let hits = 0;
        const fixture = await startServer(
            createServer(() => {
                hits += 1;
                // 故意不回应：探针会卡在 fetch 上，直到自己的 60 秒计时器或本层的 45 秒硬上限先到。
            })
        );
        try {
            const result = await runMatrix(
                [
                    '--base-url',
                    `${fixture.baseUrl}/v1`,
                    // 这两个旗标只是让矩阵不在计费确认那一步就退出（`validateOptions` 要求成对）。
                    // 注意覆盖范围：夹具从不回包，探针会卡在第一次 `GET /v1/models` 上就被本层收掉，
                    // 四种 request-mode 的 POST 在这条用例里一次都发不出去——它测的是「组里残留」，
                    // 不是探测编排。
                    '--allow-billable',
                    '--confirm-billable',
                    '--timeout-ms',
                    // 单次请求留 60 秒，保证下面的硬上限（45 秒）先到——负载高时起两次 node 要好几秒。
                    '60000'
                ],
                { GPT_IMAGE_UPSTREAM_API_KEY: testApiKey },
                // 硬上限必须比「两次 node 起进程 + 首请求」的合法最坏更长，否则重载机上是硬上限先到、
                // 探针还没摸到夹具，`hits >= 1` 会假红。本文件给起进程记的预算就是 30 秒
                // （见上面 130 秒那段分解），这里取 45 秒，仍远小于探针 60 秒的单次请求预算。
                45_000
            );
            assert.match(
                result.stderr,
                /\[harness\] 子进程超过 45000ms 硬上限被 SIGKILL/,
                `硬上限没有先触发：status=${result.status}，stderr=${result.stderr.slice(0, 200)}`
            );
            // 先证明确实有探针在跑：否则「组里没有残留」会因为压根没起过而恒真。
            assert.ok(hits >= 1, `夹具一次都没被访问（hits=${hits}），探针没有发过请求`);
            const probedGroup = () => listLiveProbesInGroup(result.pid);
            const first = probedGroup();
            assert.ok(first !== null, '这台机器上读不到进程表（ps 缺失或不支持 -o pgid=），残留检查没有真正执行');
            // SIGKILL 到 ps 看不见之间有一小段回收窗口，等到干净或 2 秒为止。
            // 每次轮询都要重新确认进程表读得到：把 `null`（读不到）折算成空数组，等于让
            // 「工具中途失灵」冒充「收干净了」，这条用例会静默变绿。
            let live = first;
            const deadline = Date.now() + 2_000;
            while (live.length > 0 && Date.now() < deadline) {
                await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
                const again = probedGroup();
                assert.ok(again !== null, '轮询过程中读不到进程表了，残留检查没有真正执行完');
                live = again;
            }
            assert.deepEqual(live, [], '矩阵被硬上限收掉后，同组的探针子进程仍在场上');
        } finally {
            await fixture.close();
        }
    });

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

    // 420 秒 = 两个 runMatrix × 130 秒 + 一个解析子进程 × 140 秒 + 余量；runner 默认的 60 秒连一个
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

    it('进程表读不出来时判为查不到，且读取缓冲显式放大到装得下整张表', () => {
        // spawnSync 默认 maxBuffer 是 1 MiB：进程多、命令行长的机器上 `ps -ww -axo` 的输出会超，
        // 超了返回 status=null/ENOBUFS。这时必须得到 null（用例显式变红），不能静默返回空数组
        // 把「收干净了」变成恒真。Windows 没有 ps，走平台早退，这里不钉那条边界。
        if (process.platform === 'win32') return;
        const calls = [];
        const unreadable = listLiveProbesInGroup(4242, {
            spawn: (...args) => {
                calls.push(args);
                return { status: null, error: new Error('spawnSync ENOBUFS'), stdout: '' };
            }
        });
        assert.equal(unreadable, null);
        assert.equal(calls.length, 1);
        const options = calls[0][2] ?? {};
        assert.ok(
            typeof options.maxBuffer === 'number' && options.maxBuffer >= 4 * 1024 * 1024,
            `ps 读取要显式放大 maxBuffer（1 MiB 默认值会 ENOBUFS），当前 ${options.maxBuffer}`
        );
        const rows = listLiveProbesInGroup(4242, {
            spawn: () => ({
                status: 0,
                stdout: '  11  4242  node probe-upstream-image.mjs\n  22  99  node probe-upstream-image.mjs\n'
            })
        });
        assert.deepEqual(rows, ['node probe-upstream-image.mjs']);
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
        // 夹具可能留着永不回应的挂起连接：`server.close()` 要等它们自己结束，失败路径上会白等
        // 一整轮请求超时（本文件的夹具预算是单次请求 15 秒，只有收尸那条用例是 60 秒）。
        // Node 18.2 起有 `closeAllConnections()`（package.json 的 engines 要求 >=22.15，一定有），
        // 这里直接掐掉，让收尾与「探针有没有被收干净」解耦。
        server.closeAllConnections?.();
        server.close((error) => {
            // 同一个夹具被关两次（或从没在听）时 Node 给 ERR_SERVER_NOT_RUNNING：那不该让
            // finally 抛错盖掉真正的断言失败。其余错误照旧冒出去。
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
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
// 130 秒 = 75（五个 fetch 计时器全卡满：models 一发 + 四种模式各一发）+ 15（TLS 探测的 socket
// `timeout`，注意那是空闲超时不是总时限，且 http base URL 会直接跳过它，所以这 15 秒只在 https
// 夹具上才是真分项）+ 30（两次起进程）+ 10 秒余量 = 130。
// 起进程按 30 秒记账是保守值：本仓对更重的 `node --import tsx` 有实测（负载 194 时 30.25 秒的上限
// 被打爆、负载 256 时 45 秒预算仍在输出，见 `scripts/command-center.test.mjs:2426-2428`），而本层
// 这两个进程都不带 tsx。
// DNS 探测没有任何计时器（`probe-upstream-image.mjs:205-222`），那条一旦卡住，本层是唯一能收手的
// 一层——这也是硬上限必须明显大于「全部计时器打满」而不是贴着它的原因。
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
            // 边界：Windows 上 detached 本身不抛（spawn 走 CREATE_NEW_PROCESS_GROUP），抛的是下面按
            // 负 pid 发进程组信号那一行——Node 官方文档在 `process.kill()` 一节写明 "Windows platforms
            // will throw an error if the pid is used to kill a process group"（latest-v24.x/api/process.html，
            // 核对日期 2026-12-26）。catch 只能退回单进程 kill，**孙进程在那个平台上仍然收不掉**。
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
            if (child.exitCode !== null || child.signalCode !== null) {
                // 父进程其实已经退出、只是 close（管道收尾）还没到：这时**不能**标 killed，
                // 否则会给一条正常退出的用例追加一句不成立的 SIGKILL 说明；但进程组里可能还
                // 留着探针，所以照发一次组信号收尸，失败（组已没了）就忽略。
                try {
                    process.kill(-child.pid, 'SIGKILL');
                } catch {}
                return;
            }
            try {
                process.kill(-child.pid, 'SIGKILL');
                killed = true;
            } catch {
                // 到这里只剩一种可能：平台没有进程组语义（Windows 上按负 pid 发信号会抛，见上面
                // detached 的注释）。退回单进程 kill，至少把矩阵自己收掉，不等 node:test 掐。
                killed = child.kill('SIGKILL');
            }
        }, hardKillMs);
        killer.unref?.();
        child.once('error', () => {
            clearTimeout(killer);
            // pid 供调用方按进程组核对残留；spawn 失败时可能是 undefined。
            resolveResult({ status: undefined, stdout, stderr, pid: child.pid });
        });
        // 退出即撤定时器：`close` 要等 stdio 排干，慢管道上可能晚于硬上限，那时再置 killed 就假了。
        // 但撤表不等于收工——矩阵父进程先走时探针孙进程还在组里跑自己的 5×15 秒，这里补一次
        // 尽力而为的组信号；失败（组已没了、或平台没有进程组语义）就忽略，不影响 status/stderr。
        child.once('exit', () => {
            clearTimeout(killer);
            try {
                process.kill(-child.pid, 'SIGKILL');
            } catch {}
        });
        child.once('close', (status) => {
            clearTimeout(killer);
            resolveResult({
                status: status ?? undefined,
                stdout,
                stderr: killed ? `${stderr}\n[harness] 子进程超过 ${hardKillMs}ms 硬上限被 SIGKILL` : stderr,
                pid: child.pid
            });
        });
    });
}

// 本次 runMatrix 的进程组里还有没有探针进程。矩阵子进程以 `detached: true` 启动，自己就是组长，
// 探针继承同一个 pgid，所以按 pgid 过滤能精确到这一次调用——按命令行全机匹配是不行的：
// `scripts/run-tests.mjs:9` 默认并发 2，`agent-skill-scripts-validation-*.test.mjs` 也会起探针，
// 别人的探针会被算成这里的残留（`7b65411` 修，正文里有这条的来历）。
// 返回 null 表示「这台机器上查不到进程表」（没有 ps、不支持 `-o pgid=`、或是 Windows——那个平台
// `runMatrix` 的 catch 本来就只能收父进程，已登记为边界）；**不能返回空数组**，否则工具缺位会被
// 读成「收得很干净」，这条用例就静默变成恒真。
// ps 读取的缓冲上限：spawnSync 默认 1 MiB，进程多、命令行长的机器上 `ps -ww -axo` 会超，
// 超了是 ENOBUFS（status=null），listLiveProbesInGroup 会把「读不到」报成红；显式放大后
// 整张表（本机实测几十 KB，上限 32 MiB）都装得下。
export const PROCESS_TABLE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export function listLiveProbesInGroup(pgid, { spawn = spawnSync, maxBuffer = PROCESS_TABLE_MAX_BUFFER_BYTES } = {}) {
    if (typeof pgid !== 'number' || process.platform === 'win32') return null;
    // `-ww` 是为了别让 args 按终端宽度截断：路径一深，探针文件名正好被切掉，残留就会被读成
    // 「没有残留」、用例静默变绿。注意两实现的语义不同——procps 的 `-ww` 是「不限宽」，BSD/macOS
    // 的 `-w` 是每次约加 72 列，`-ww` 仍有上限；真要零风险得换成按 pid 记账。
    const result = spawn('ps', ['-ww', '-axo', 'pid=,pgid=,args='], { encoding: 'utf8', maxBuffer });
    if (result.status !== 0 || !result.stdout) return null;
    const live = [];
    for (const line of result.stdout.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
        if (!match) continue;
        if (Number(match[2]) === pgid && match[3].includes('probe-upstream-image.mjs')) {
            live.push(match[3].slice(0, 120));
        }
    }
    return live;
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
        // 这条子进程不发网络请求，140 秒纯粹是「起 tsx 进程 + 卡住」的兜底：没有它时挂死同样只能由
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
