import {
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
    agentGenerateCapabilities,
    repoRoot,
    skillRoot,
    skillScriptsRoot,
    localUpstreamProbeTimeoutMs,
    runSkillScript,
    buildIsolatedSkillScriptEnv,
    listTextFiles,
    runSkillScriptAsync,
    createDeferred,
    waitWithTimeout,
    withServer,
    readRequestText,
    escapeRegExp,
    serverOrigin,
    fakePngBuffer,
    fakePngBase64,
    validPngBuffer
} from './agent-skill-test-helpers.mjs';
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
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

describe('Agent skill script argument validation (3/4)', () => {
    it('accepts the server-side AGENT_API_TOKEN name for Agent requests', async () => {
        await withServer(
            (request, response) => {
                assert.equal(request.headers.authorization, 'Bearer server-token');
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({ ok: true, default_model: 'gpt-image-2', known_models: [], channels: [] })
                );
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('list-models.mjs', ['--json', '--base-url', baseUrl], {
                    AGENT_API_TOKEN: 'server-token'
                });
                assert.equal(result.status, 0);
                assert.equal(result.stderr, '');
            }
        );
    });

    it('classifies list-models timeout and malformed responses explicitly', async () => {
        await withServer(
            (_request, response) => {
                setTimeout(() => {
                    response.writeHead(200, { 'content-type': 'text/plain' });
                    response.end('not-json');
                }, 100);
            },
            async (baseUrl) => {
                const timeoutResult = await runSkillScriptAsync(
                    'list-models.mjs',
                    ['--base-url', baseUrl, '--timeout-ms', '20'],
                    {},
                    { timeoutMs: 2000 }
                );
                assert.equal(timeoutResult.status, 1);
                assert.match(timeoutResult.stderr, /模型目录请求超时/);
            }
        );

        await withServer(
            (_request, response) => {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ ok: true, known_models: [] }));
            },
            async (baseUrl) => {
                const malformedResult = await runSkillScriptAsync(
                    'list-models.mjs',
                    ['--base-url', baseUrl],
                    {},
                    { timeoutMs: 2000 }
                );
                assert.equal(malformedResult.status, 1);
                assert.match(malformedResult.stderr, /模型目录请求失败/);
            }
        );
    });

    it('rejects invalid generate numeric options before dry-run output', () => {
        const result = runSkillScript('generate-image.mjs', ['--n', 'abc', 'prompt']);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--n 必须是正整数/);
        assert.equal(result.stdout.trim(), '');
    });

    it('rejects repeated --image edit image aliases', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--image',
            '/tmp/source.png',
            '--image',
            '/tmp/other.png',
            'prompt'
        ]);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--image 只能设置一次/);
        assert.equal(result.stdout.trim(), '');
    });

    it('reports non-json Agent diagnostics responses distinctly', async () => {
        const result = await enrichFailureWithAgentDiagnostics({
            baseUrl: 'http://example.test/playground',
            authHeaders: () => ({}),
            idempotencyKey: 'html-diagnostics-key',
            failureOutput: { ok: false, error: { code: 'network_error' } },
            summary: { ok: false },
            timeoutMs: 420000,
            fetchFn: async () => ({
                ok: false,
                status: 502,
                headers: new Headers({ 'content-type': 'text/html' }),
                text: async () => '<html>bad gateway</html>'
            })
        });

        assert.equal(result.summary.agent_diagnostics_checked, true);
        assert.equal(result.summary.agent_diagnostics_found, false);
        assert.equal(result.summary.agent_diagnostics_unavailable_reason, 'non_json_response');
        assert.equal(result.summary.agent_diagnostics_http_status, 502);
        assert.equal(result.failureOutput.agent_failure_diagnostics.unavailable_reason, 'non_json_response');
        assert.equal(result.failureOutput.agent_failure_diagnostics.http_status, 502);
    });

    it('rejects invalid retry attempt env values', () => {
        const result = runSkillScript('generate-image.mjs', ['prompt'], {
            GPT_IMAGE_AGENT_MAX_ATTEMPTS: 'abc'
        });

        assert.equal(result.status, 2);
        assert.match(result.stderr, /GPT_IMAGE_AGENT_MAX_ATTEMPTS 必须是正整数/);
        assert.equal(result.stdout.trim(), '');
    });

    it('lets explicit base-url override the environment service URL in dry-run output', () => {
        const generateResult = runSkillScript(
            'generate-image.mjs',
            ['--base-url', 'https://space.example.test/', '--size', '1024x1024', 'prompt'],
            { GPT_IMAGE_PLAYGROUND_URL: 'http://localhost:4783' }
        );
        assert.equal(generateResult.status, 0);
        const generateBody = JSON.parse(generateResult.stdout);
        assert.equal(generateBody.verification_scope.service_base_url, 'https://space.example.test');
        assert.equal(generateBody.verification_scope.service_base_url_source, 'user_provided');
        assert.equal(generateBody.verification_scope.interactive_confirmation_required, false);

        const editResult = runSkillScript(
            'edit-image.mjs',
            ['--base-url', 'https://space.example.test/', '--image', '/tmp/source.png', 'prompt'],
            { GPT_IMAGE_PLAYGROUND_URL: 'http://localhost:4783' }
        );
        assert.equal(editResult.status, 0);
        const editBody = JSON.parse(editResult.stdout);
        assert.equal(editBody.verification_scope.service_base_url, 'https://space.example.test');
        assert.equal(editBody.verification_scope.service_base_url_source, 'user_provided');

        const tempRoot = mkdtempSync(join(tmpdir(), 'batch-base-url-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'first', prompt: 'prompt' }));
            const batchResult = runSkillScript(
                'batch-images.mjs',
                ['--base-url', 'https://space.example.test/', '--input', inputPath],
                { GPT_IMAGE_PLAYGROUND_URL: 'http://localhost:4783' }
            );
            assert.equal(batchResult.status, 0);
            const batchBody = JSON.parse(batchResult.stdout);
            assert.equal(batchBody.verification_scope.service_base_url, 'https://space.example.test');
            assert.equal(batchBody.verification_scope.service_base_url_source, 'user_provided');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('uses an explicit connection IP without changing the upstream hostname', async () => {
        let hostHeader = '';
        await withServer(
            (request, response) => {
                hostHeader = String(request.headers.host || '');
                if (request.url === '/v1/models') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const localUrl = new URL(baseUrl);
                const result = await runSkillScriptAsync('probe-upstream-image.mjs', [
                    '--base-url',
                    `http://upstream.invalid:${localUrl.port}/v1`,
                    '--connect-ip',
                    '127.0.0.1',
                    '--timeout-ms',
                    localUpstreamProbeTimeoutMs
                ]);

                assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.connect_ip, '127.0.0.1');
                assert.equal(body.summary.connect_ip, '127.0.0.1');
                assert.equal(body.dns.reason, 'connect_ip_override');
                assert.equal(body.dns.address, '127.0.0.1');
                assert.equal(body.tls.reason, 'non_https_base_url');
                assert.equal(body.models.first_model_id, 'gpt-image-2');
                assert.equal(hostHeader, `upstream.invalid:${localUrl.port}`);
            }
        );
    });

    it('probes explicit request modes and classifies Responses 403 as unavailable', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push(`${request.method} ${request.url}`);
                if (request.url === '/v1/models') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }));
                    return;
                }
                if (request.url === '/v1/images/generations') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ b64_json: 'YmFzZTY0LWltYWdl' }] }));
                    return;
                }
                if (request.url === '/v1/responses') {
                    response.writeHead(403, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            error: {
                                code: 'permission_denied',
                                message: 'Image generation is not enabled for this group',
                                type: 'invalid_request_error'
                            }
                        })
                    );
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('probe-upstream-image.mjs', [
                    '--base-url',
                    `${baseUrl}/v1`,
                    '--allow-billable',
                    '--request-mode',
                    'images-non-stream,responses-non-stream',
                    '--responses-model',
                    'gpt-4.1-mini',
                    '--timeout-ms',
                    '1000'
                ]);

                assert.equal(result.status, 1);
                const body = JSON.parse(result.stdout);
                assert.equal(body.ok, false);
                assert.equal(body.billable, true);
                assert.deepEqual(body.request_modes.requested, ['images-non-stream', 'responses-non-stream']);
                assert.deepEqual(body.request_modes.passed, ['images-non-stream']);
                assert.deepEqual(body.request_modes.failed, ['responses-non-stream']);
                assert.deepEqual(body.request_modes.skipped, []);
                assert.deepEqual(body.request_modes.not_selected, ['images-sse', 'responses-sse']);
                assert.equal(body.request_modes.suggested_channel_config, 'images-non-stream');
                assert.equal(body.request_modes.suggested_env_key, 'OPENAI_CHANNEL_N_REQUEST_MODES');
                assert.equal(body.request_modes.modes['images-non-stream'].ok, true);
                assert.equal(body.request_modes.modes['responses-non-stream'].ok, false);
                assert.equal(body.request_modes.modes['responses-non-stream'].category, 'responses_disabled');
                assert.match(body.request_modes.modes['responses-non-stream'].error, /Image generation is not enabled/);
                assert.equal(body.request_modes.modes['responses-non-stream'].responses_model, 'gpt-4.1-mini');
                assert.deepEqual(requests, ['GET /v1/models', 'POST /v1/images/generations', 'POST /v1/responses']);
            }
        );
    });

    it('saves the first final upstream SSE image only when explicitly requested', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'probe-upstream-save-'));
        const outputPath = join(tempRoot, 'probe.png');
        const laterImageBase64 = fakePngBase64(2, 1);
        try {
            await withServer(
                (request, response) => {
                    if (request.url === '/v1/models') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }));
                        return;
                    }
                    if (request.url === '/v1/images/generations') {
                        response.writeHead(200, {
                            'content-type': 'text/event-stream',
                            'cache-control': 'no-cache',
                            connection: 'keep-alive'
                        });
                        response.write(
                            'event: image_generation.partial_image\n' +
                                'data: {"type":"image_generation.partial_image","b64_json":"YmFzZTY0LWltYWdl"}\n\n'
                        );
                        response.write(
                            'event: image_generation.completed\n' +
                                `data: {"type":"image_generation.completed","b64_json":"${FIXTURE_IMAGE_BASE64}"}\n\n`
                        );
                        response.write(
                            'event: image_generation.completed\n' +
                                `data: {"type":"image_generation.completed","b64_json":"${laterImageBase64}"}\n\n`
                        );
                        response.end('data: [DONE]\n\n');
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync('probe-upstream-image.mjs', [
                        '--base-url',
                        baseUrl + '/v1',
                        '--allow-billable',
                        '--request-mode',
                        'images-sse',
                        '--save-first-image',
                        outputPath,
                        '--timeout-ms',
                        '1000'
                    ]);

                    assert.equal(result.status, 0);
                    const body = JSON.parse(result.stdout);
                    const mode = body.request_modes.modes['images-sse'];
                    assert.equal(mode.saved_image.ok, true);
                    assert.equal(mode.saved_image.path, outputPath);
                    assert.equal(mode.saved_image.byte_length, Buffer.from(FIXTURE_IMAGE_BASE64, 'base64').byteLength);
                    assert.deepEqual(mode.saved_image.dimensions, { width: 1, height: 1 });
                    assert.equal(mode.saved_image.source, 'b64_json');
                    assert.equal(readFileSync(outputPath).toString('base64'), FIXTURE_IMAGE_BASE64);
                    assert.equal(result.stdout.includes(FIXTURE_IMAGE_BASE64), false);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('keeps GPT2Image-compatible generate options on server orchestration dry-runs', () => {
        const result = runSkillScript('generate-image.mjs', [
            '--image-backend',
            'responses',
            '--responses-model',
            'gpt-5.4-mini',
            '--thinking',
            'medium',
            '--prompt-optimization',
            'false',
            '--force-web',
            'prompt'
        ]);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.endpoint, 'http://localhost:4783/api/agent/image-requests');
        assert.equal(body.routing_guidance.transport, 'server_orchestrated');
        assert.equal(body.request.image_backend, 'responses');
        assert.equal(body.request.responsesModel, 'gpt-5.4-mini');
        assert.equal(body.request.thinking, 'medium');
        assert.equal(body.request.promptOptimization, false);
        assert.equal(body.request.force_web, true);
        assert.equal(result.stderr.trim(), '');
    });

    it('explains explicit page SSE dry-runs without blaming high-resolution routing', () => {
        const result = runSkillScript('generate-image.mjs', ['--page-sse', '--size', '1024x1024', 'prompt']);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.endpoint, 'http://localhost:4783/api/images');
        assert.equal(body.routing_guidance.transport, 'page_sse');
        assert.match(body.routing_guidance.reason, /Explicit --page-sse/);
        assert.doesNotMatch(body.routing_guidance.reason, /max_edge>2048/);
        assert.equal(result.stderr.trim(), '');
    });

    it('keeps default generate on server orchestration when request modes are declared', async () => {
        const requests = [];
        let imageRequestBody = '';
        await withServer(
            async (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify(
                            agentGenerateCapabilities({
                                supported: {
                                    request_modes: [
                                        'images-non-stream',
                                        'images-sse',
                                        'responses-non-stream',
                                        'responses-sse'
                                    ]
                                },
                                upstream_request_headers: {
                                    channels: [
                                        {
                                            id: 'images',
                                            request_modes: ['images-non-stream', 'images-sse']
                                        },
                                        {
                                            id: 'responses',
                                            request_modes: ['responses-sse']
                                        }
                                    ]
                                }
                            })
                        )
                    );
                    return;
                }
                if (request.url === '/api/agent/image-requests') {
                    imageRequestBody = await readRequestText(request);
                    response.writeHead(202, { 'content-type': 'application/json', 'retry-after': '1' });
                    response.end(
                        JSON.stringify({
                            job: {
                                id: 'job-orchestrated-1',
                                state: 'running',
                                result_url: '/api/agent/jobs/job-orchestrated-1/result',
                                retry_after_seconds: 1
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-orchestrated-1/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'job-orchestrated-1',
                            idempotency_key: 'orchestrated-key',
                            cached: false,
                            images: [
                                {
                                    id: 'artifact-orchestrated-1',
                                    filename: 'orchestrated.webp',
                                    content_url: '/api/agent/artifacts/artifact-orchestrated-1/content',
                                    width: 1254,
                                    height: 1254
                                }
                            ],
                            execution: {
                                transport: 'agent_job_polling',
                                endpoint: '/api/agent/image-requests',
                                route_mode: 'job',
                                image_backend: 'images-api',
                                stream_mode: 'non_stream',
                                streaming_strategy: 'off',
                                channel_request_mode: 'images-non-stream',
                                channel_request_mode_fallback_applied: false,
                                route_decision: {
                                    requested_backend: 'images-api',
                                    preferred_channel_request_mode: 'images-non-stream',
                                    selected_channel_request_mode: 'images-non-stream',
                                    fallback_applied: false,
                                    selected_channel_id: 'channel-orchestrated',
                                    upstream_host: 'upstream.example.test'
                                }
                            },
                            timing: { server_elapsed_ms: 1234 }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/images/generate' || request.url === '/api/images') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'unexpected client-selected route' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--idempotency-key',
                        'orchestrated-key',
                        '--size',
                        '3072x2048',
                        '--streaming-strategy',
                        'off',
                        '--image-backend',
                        'responses',
                        '--responses-model',
                        'gpt-5.4-mini',
                        '--thinking',
                        'medium',
                        '--prompt-optimization',
                        'false',
                        '--force-web',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.deepEqual(body.routing, {
                    transport: 'server_orchestrated',
                    endpoint: '/api/agent/image-requests'
                });
                assert.equal(body.summary.transport, 'agent_job_polling');
                assert.equal(body.summary.endpoint, '/api/agent/image-requests');
                assert.equal(body.summary.route_mode, 'job');
                assert.equal(body.summary.channel_request_mode, 'images-non-stream');
                assert.equal(body.summary.channel_request_mode_fallback_applied, false);
                assert.deepEqual(body.summary.route_decision, {
                    requested_backend: 'images-api',
                    preferred_channel_request_mode: 'images-non-stream',
                    selected_channel_request_mode: 'images-non-stream',
                    fallback_applied: false,
                    selected_channel_id: 'channel-orchestrated',
                    upstream_host: 'upstream.example.test'
                });
                assert.deepEqual(body.summary.content_urls, ['/api/agent/artifacts/artifact-orchestrated-1/content']);
                assert.deepEqual(body.summary.actual_dimensions, { width: 1254, height: 1254 });
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/image-requests',
                        'GET /api/agent/jobs/job-orchestrated-1/result'
                    ]
                );
                const requestBody = JSON.parse(imageRequestBody);
                assert.equal(requestBody.size, '3072x2048');
                assert.equal(requestBody.streaming_strategy, 'off');
                assert.equal(requestBody.image_backend, 'responses');
                assert.equal(requestBody.responsesModel, 'gpt-5.4-mini');
                assert.equal(requestBody.thinking, 'medium');
                assert.equal(requestBody.promptOptimization, false);
                assert.equal(requestBody.force_web, true);
            }
        );
    });

    it('does not automatically fall back after an explicit billable page SSE generate failure', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            agent_streaming: {
                                page_sse: { supported: true, endpoint: '/api/images' }
                            },
                            agent_jobs: { supported: true, mode: 'job_polling' }
                        })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.end('data: {"type":"error","error":"stream failed","status":502}\n\n');
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'unexpected fallback' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--page-sse', '--size', '3072x2048', '--quality', 'high', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_failed');
                assert.match(body.error.message, /stream failed/);
                assert.match(body.next_step, /新的 Idempotency-Key/);
                assert.match(body.next_step, /服务端编排入口/);
                assert.equal(body.routing.fallback_endpoint, '/api/agent/image-requests');
                assert.equal(body.routing.fallback_mode, 'manual_after_diagnosis');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/images']
                );
            }
        );
    });

    it('preserves object page SSE error messages', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            agent_streaming: {
                                page_sse: { supported: true, endpoint: '/api/images' }
                            },
                            agent_jobs: { supported: true, mode: 'job_polling' }
                        })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.end(
                        [
                            'data: {"type":"error","error":{"message":"bad request from page","code":"validation_error","status":400}}',
                            '',
                            ''
                        ].join('\n')
                    );
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--page-sse', '--size', '3072x2048', '--quality', 'high', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_failed');
                assert.equal(body.billable, true);
                assert.equal(body.error.status, 400);
                assert.match(body.error.message, /bad request from page/);
                assert.doesNotMatch(body.error.message, /\[object Object\]/);
            }
        );
    });

    it('saves raw page SSE events when a generate log path is configured', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-sse-log-'));
        try {
            const logPath = join(tempRoot, 'events.jsonl');
            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                agent_streaming: {
                                    page_sse: { supported: true, endpoint: '/api/images' }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'event: image_generation.partial_image',
                                'data: {"type":"image_generation.partial_image","partial_image_b64":"abc"}',
                                '',
                                'data: {"type":"completed","filename":"image.png","path":"/generated/image.png"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"image.png","path":"/generated/image.png"}]}',
                                '',
                                ''
                            ].join('\n')
                        );
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'generate-image.mjs',
                        ['--allow-billable', '--page-sse', '--sse-log', logPath, '--size', '1024x1024', 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const logLines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(logLines.length, 5);
                    assert.equal(logLines[0].event, 'request_started');
                    assert.equal(logLines[0].client_request_id.startsWith('agent-generate-'), true);
                    assert.match(logLines[1].raw_event, /partial_image/);
                    assert.match(logLines[3].raw_event, /"type":"done"/);
                    assert.equal(logLines[4].event, 'request_completed');
                    assert.equal(typeof logLines[4].elapsed_ms, 'number');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('enriches failed Agent generate summaries with Agent state diagnostics', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ ok: true }));
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            error: { code: 'unexpected_error', message: 'fetch failed', retryable: false }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/diagnostics/requests?idempotency_key=diag-generate-key') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            found: true,
                            diagnostics: {
                                request: {
                                    request_id: 'req_generate_diag',
                                    idempotency_key: 'diag-generate-key',
                                    status: 'failed'
                                },
                                error: {
                                    code: 'unexpected_error',
                                    retryable: false,
                                    diagnostics: {
                                        channel_request_mode: 'images-non-stream',
                                        channel_request_mode_fallback_applied: true,
                                        route_decision: {
                                            requested_backend: 'images-api',
                                            preferred_channel_request_mode: 'images-sse',
                                            fallback_channel_request_mode: 'images-non-stream',
                                            selected_channel_request_mode: 'images-non-stream',
                                            fallback_applied: true,
                                            selected_channel_id: 'channel-a',
                                            upstream_host: 'upstream.example.test'
                                        },
                                        selected_channel_id: 'channel-a',
                                        upstream_host: 'upstream.example.test',
                                        transport_error_kind: 'aborted',
                                        retry_after_ms: 30000,
                                        cooldown_until: '2026-06-11T12:00:00.000Z',
                                        cooldown_target: {
                                            channel_id: 'channel-a',
                                            request_mode: 'images-non-stream'
                                        }
                                    }
                                }
                            }
                        })
                    );
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--agent',
                        '--idempotency-key',
                        'diag-generate-key',
                        '--size',
                        '1024x1024',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.summary.request_id, 'req_generate_diag');
                assert.equal(body.summary.channel_request_mode, 'images-non-stream');
                assert.equal(body.summary.channel_request_mode_fallback_applied, true);
                assert.deepEqual(body.summary.route_decision, {
                    requested_backend: 'images-api',
                    preferred_channel_request_mode: 'images-sse',
                    fallback_channel_request_mode: 'images-non-stream',
                    selected_channel_request_mode: 'images-non-stream',
                    fallback_applied: true,
                    selected_channel_id: 'channel-a',
                    upstream_host: 'upstream.example.test'
                });
                assert.equal(body.summary.selected_channel_id, 'channel-a');
                assert.equal(body.summary.upstream_host, 'upstream.example.test');
                assert.equal(body.summary.transport_error_kind, 'aborted');
                assert.equal(body.summary.retry_after_ms, 30000);
                assert.equal(body.summary.cooldown_until, '2026-06-11T12:00:00.000Z');
                assert.deepEqual(body.summary.cooldown_target, {
                    channel_id: 'channel-a',
                    request_mode: 'images-non-stream'
                });
                assert.equal(body.summary.agent_diagnostics_checked, true);
                assert.equal(body.summary.agent_diagnostics_found, true);
                assert.equal(body.agent_failure_diagnostics.request_id, 'req_generate_diag');
                assert.equal(body.agent_failure_diagnostics.status, 'failed');
                assert.deepEqual(body.agent_failure_diagnostics.cooldown_target, {
                    channel_id: 'channel-a',
                    request_mode: 'images-non-stream'
                });
                assert.deepEqual(body.agent_failure_diagnostics.route_decision, {
                    requested_backend: 'images-api',
                    preferred_channel_request_mode: 'images-sse',
                    fallback_channel_request_mode: 'images-non-stream',
                    selected_channel_request_mode: 'images-non-stream',
                    fallback_applied: true,
                    selected_channel_id: 'channel-a',
                    upstream_host: 'upstream.example.test'
                });
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/images/generate',
                        'GET /api/agent/diagnostics/requests?idempotency_key=diag-generate-key'
                    ]
                );
            }
        );
    });

    it('uses page SSE client request id max length declared by capabilities', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            agent_streaming: {
                                page_sse: {
                                    supported: true,
                                    endpoint: '/api/images',
                                    auth: { required: false, schemes: [], form_field: 'passwordHash' },
                                    client_request_id: { max_length: 12 }
                                }
                            },
                            agent_jobs: { supported: true, mode: 'job_polling' }
                        })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'unexpected page call' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--page-sse',
                        '--size',
                        '3072x2048',
                        '--quality',
                        'high',
                        '--idempotency-key',
                        'too-long-page-key',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_client_request_id_too_long');
                assert.match(body.error.message, /不能超过 12 个字符/);
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities']
                );
            }
        );
    });

    it('enforces timeout while waiting for page SSE body events', async () => {
        let pageSseRequestReceived = false;
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            agent_streaming: {
                                page_sse: {
                                    supported: true,
                                    endpoint: '/api/images',
                                    auth: { required: false, schemes: [], form_field: 'passwordHash' }
                                }
                            },
                            agent_jobs: { supported: true, mode: 'job_polling' }
                        })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    pageSseRequestReceived = true;
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.write(': keepalive\n\n');
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--page-sse',
                        '--timeout-ms',
                        '1000',
                        '--size',
                        '1024x1024',
                        '--quality',
                        'high',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl },
                    { timeoutMs: 10_000 }
                );

                assert.equal(result.timedOut, false);
                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                assert.equal(pageSseRequestReceived, true);
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_failed');
                assert.match(body.error.message, /\/api\/images/);
            }
        );
    });

    it('passes streaming strategy off through explicit Agent JSON generate requests', async () => {
        const requests = [];
        let agentRequestBody = '';
        await withServer(
            async (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            agent_streaming: {
                                page_sse: { supported: true, endpoint: '/api/images' }
                            },
                            agent_jobs: { supported: true, mode: 'job_polling' }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    agentRequestBody = await readRequestText(request);
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            images: [
                                {
                                    filename: 'agent-off.png',
                                    content_url: '/api/agent/artifacts/artifact-off/content',
                                    metadata_url: '/api/agent/artifacts/artifact-off',
                                    width: 1254,
                                    height: 1254
                                }
                            ],
                            timing: { server_elapsed_ms: 4321 }
                        })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'unexpected page SSE call' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--agent',
                        '--size',
                        '3072x2048',
                        '--quality',
                        'high',
                        '--streaming-strategy',
                        'off',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.images[0].filename, 'agent-off.png');
                assert.deepEqual(body.routing, { transport: 'agent_json', endpoint: '/api/agent/images/generate' });
                assert.equal(body.summary.ok, true);
                assert.equal(body.summary.billable, true);
                assert.equal(body.summary.idempotency_key.startsWith('agent-generate-'), true);
                assert.equal(body.summary.transport, 'agent_json');
                assert.equal(body.summary.endpoint, '/api/agent/images/generate');
                assert.equal(body.summary.route_mode, 'agent');
                assert.deepEqual(body.summary.content_urls, ['/api/agent/artifacts/artifact-off/content']);
                assert.deepEqual(body.summary.absolute_content_urls, [
                    `${baseUrl}/api/agent/artifacts/artifact-off/content`
                ]);
                assert.deepEqual(body.summary.actual_dimensions, { width: 1254, height: 1254 });
                assert.deepEqual(body.summary.image_dimensions, [{ width: 1254, height: 1254 }]);
                assert.equal(typeof body.summary.elapsed_ms, 'number');
                assert.equal(body.summary.elapsed_source, 'client_script');
                assert.equal(body.summary.server_elapsed_ms, 4321);
                assert.equal(body.summary.elapsed_breakdown.upstream_or_server_ms, 4321);
                assert.equal(body.summary.next_action, 'done');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/agent/images/generate']
                );
                const requestBody = JSON.parse(agentRequestBody);
                assert.equal(requestBody.size, '3072x2048');
                assert.equal(requestBody.streaming_strategy, 'off');
            }
        );
    });

    it('rejects generate page SSE partial images outside the selected backend capability before POST', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            agent_streaming: { page_sse: { supported: true } },
                            defaults: { partial_images: 2 },
                            limits: {
                                partial_images: { min: 0, max: 4 },
                                partial_images_by_backend: {
                                    'images-api': { min: 0, max: 4 },
                                    'responses-image-generation': { min: 1, max: 3 }
                                }
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'page SSE should not be called' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--image-backend',
                        'responses',
                        '--responses-model',
                        'gpt-5.4-mini',
                        '--partial-images',
                        '0',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 2);
                assert.equal(result.stdout.trim(), '');
                assert.match(result.stderr, /partial_images 必须在当前 capabilities 允许的 1 到 3 之间/);
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities']
                );
            }
        );
    });

    it('prints page SSE guidance for high-resolution edit dry-runs', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--size',
            '3072x2048',
            '--quality',
            'high',
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.routing_guidance.recommended_endpoint, '/api/images');
        assert.equal(body.routing_guidance.transport, 'page_sse');
        assert.equal(body.routing_guidance.strength, 'default');
        assert.equal(result.stderr.trim(), '');
    });

    it('shows edit dimension-check in dry-run requests', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--dimension-check',
            '--size',
            '1024x1024',
            '--agent',
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 0);
        assert.equal(result.stderr.trim(), '');
        const body = JSON.parse(result.stdout);
        assert.equal(body.request.dimension_check, true);
        assert.equal(body.routing_guidance.transport, 'agent_json');
    });

    it('passes GPT2Image-compatible edit options to page SSE form-data', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-fields-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            let pageSseRequestBody = '';

            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ agent_streaming: { page_sse: { supported: true } } }));
                        return;
                    }
                    if (request.url === '/api/images') {
                        pageSseRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"edit.jpg","path":"/generated/edit.jpg"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"edit.jpg","path":"/generated/edit.jpg"}]}',
                                '',
                                ''
                            ].join('\n')
                        );
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'edit-image.mjs',
                        [
                            '--allow-billable',
                            '--format',
                            'jpeg',
                            '--output-compression',
                            '85',
                            '--moderation',
                            'auto',
                            '--image-backend',
                            'responses',
                            '--responses-model',
                            'gpt-5.4-mini',
                            '--thinking',
                            'medium',
                            '--prompt-optimization',
                            'false',
                            '--force-web',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.match(pageSseRequestBody, /name="output_format"\r?\n\r?\njpeg/);
                    assert.match(pageSseRequestBody, /name="output_compression"\r?\n\r?\n85/);
                    assert.match(pageSseRequestBody, /name="moderation"\r?\n\r?\nauto/);
                    assert.match(pageSseRequestBody, /name="image_backend"\r?\n\r?\nresponses-image-generation/);
                    assert.match(pageSseRequestBody, /name="responsesModel"\r?\n\r?\ngpt-5\.4-mini/);
                    assert.match(pageSseRequestBody, /name="thinking"\r?\n\r?\nmedium/);
                    assert.match(pageSseRequestBody, /name="promptOptimization"\r?\n\r?\nfalse/);
                    assert.match(pageSseRequestBody, /name="force_web"\r?\n\r?\ntrue/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('checks explicit Agent edit output dimensions from base64 images', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-agent-dim-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));

            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify(agentGenerateCapabilities()));
                        return;
                    }
                    if (request.url === '/api/agent/images/edit') {
                        await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                request_id: 'edit-dimension-ok',
                                idempotency_key: 'edit-dimension-ok-key',
                                execution: {
                                    transport: 'agent_json',
                                    endpoint: '/api/agent/images/edit',
                                    route_mode: 'agent',
                                    channel_request_mode: 'images-non-stream',
                                    channel_request_mode_fallback_applied: false,
                                    route_decision: {
                                        requested_backend: 'images-api',
                                        preferred_channel_request_mode: 'images-non-stream',
                                        selected_channel_request_mode: 'images-non-stream'
                                    },
                                    selected_channel_id: 'edit-dim-channel',
                                    upstream_host: 'edit-dim-upstream.example.test'
                                },
                                images: [{ id: 'edit-ok', filename: 'edit.png', b64_json: fakePngBase64(1024, 1024) }]
                            })
                        );
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'edit-image.mjs',
                        [
                            '--allow-billable',
                            '--agent',
                            '--dimension-check',
                            '--size',
                            '1024x1024',
                            '--idempotency-key',
                            'edit-dimension-ok-key',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.deepEqual(body.images[0].dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.summary.actual_dimensions, { width: 1024, height: 1024 });
                    assert.equal(body.summary.channel_request_mode, 'images-non-stream');
                    assert.equal(body.summary.selected_channel_id, 'edit-dim-channel');
                    assert.equal(body.summary.upstream_host, 'edit-dim-upstream.example.test');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects explicit edit page SSE when stream-mode is non_stream before network requests', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--allow-billable',
            '--page-sse',
            '--stream-mode',
            'non_stream',
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 2);
        assert.equal(result.stdout.trim(), '');
        assert.match(result.stderr, /stream_mode=non_stream/);
    });

    it('rejects invalid generate upstream streaming options before dry-run output', () => {
        const invalidPartialImages = runSkillScript('generate-image.mjs', ['--partial-images', '5', 'prompt']);
        assert.equal(invalidPartialImages.status, 2);
        assert.match(invalidPartialImages.stderr, /--partial-images 必须是 0 到 4 的整数/);
        assert.equal(invalidPartialImages.stdout.trim(), '');

        const invalidBackend = runSkillScript('generate-image.mjs', ['--image-backend', 'unknown-backend', 'prompt']);
        assert.equal(invalidBackend.status, 2);
        assert.match(invalidBackend.stderr, /--image-backend 必须是/);
        assert.equal(invalidBackend.stdout.trim(), '');

        const invalidStrategy = runSkillScript('generate-image.mjs', [
            '--streaming-strategy',
            'unknown-strategy',
            'prompt'
        ]);
        assert.equal(invalidStrategy.status, 2);
        assert.match(invalidStrategy.stderr, /--streaming-strategy 必须是/);
        assert.equal(invalidStrategy.stdout.trim(), '');

        const invalidResponseMode = runSkillScript('generate-image.mjs', ['--response-mode', 'url', 'prompt']);
        assert.equal(invalidResponseMode.status, 2);
        assert.match(invalidResponseMode.stderr, /--response-mode 必须是 path、base64 或 both/);
        assert.equal(invalidResponseMode.stdout.trim(), '');

        const invalidThinking = runSkillScript('generate-image.mjs', [
            '--image-backend',
            'responses',
            '--responses-model',
            'gpt-5.4-mini',
            '--thinking',
            'unknown',
            'prompt'
        ]);
        assert.equal(invalidThinking.status, 2);
        assert.match(invalidThinking.stderr, /--thinking 必须是/);
        assert.equal(invalidThinking.stdout.trim(), '');

        const invalidPromptOptimization = runSkillScript('generate-image.mjs', [
            '--image-backend',
            'responses',
            '--responses-model',
            'gpt-5.4-mini',
            '--prompt-optimization',
            'maybe',
            'prompt'
        ]);
        assert.equal(invalidPromptOptimization.status, 2);
        assert.match(invalidPromptOptimization.stderr, /--prompt-optimization 必须是 true 或 false/);
        assert.equal(invalidPromptOptimization.stdout.trim(), '');

        const emptyResponsesModel = runSkillScript('generate-image.mjs', [
            '--image-backend',
            'responses',
            '--responses-model',
            '   ',
            'prompt'
        ]);
        assert.equal(emptyResponsesModel.status, 2);
        assert.match(emptyResponsesModel.stderr, /--responses-model 必须是非空字符串/);
        assert.equal(emptyResponsesModel.stdout.trim(), '');

        const responsesModelWithoutBackend = runSkillScript('generate-image.mjs', [
            '--responses-model',
            'gpt-5.4-mini',
            'prompt'
        ]);
        assert.equal(responsesModelWithoutBackend.status, 2);
        assert.match(responsesModelWithoutBackend.stderr, /--responses-model 必须同时设置 --image-backend/);
        assert.equal(responsesModelWithoutBackend.stdout.trim(), '');

        const responsesModelImagesBackend = runSkillScript('generate-image.mjs', [
            '--image-backend',
            'images-api',
            '--responses-model',
            'gpt-5.4-mini',
            'prompt'
        ]);
        assert.equal(responsesModelImagesBackend.status, 2);
        assert.match(responsesModelImagesBackend.stderr, /--responses-model 仅适用于 --image-backend/);
        assert.equal(responsesModelImagesBackend.stdout.trim(), '');

        const disabledAutoPageSse = runSkillScript('generate-image.mjs', [
            '--size',
            '3072x2048',
            '--streaming-strategy',
            'off',
            'prompt'
        ]);
        assert.equal(disabledAutoPageSse.status, 0);
        const disabledAutoPageSseBody = JSON.parse(disabledAutoPageSse.stdout);
        assert.equal(disabledAutoPageSseBody.endpoint, 'http://localhost:4783/api/agent/image-requests');
        assert.equal(disabledAutoPageSseBody.routing_guidance.recommended_endpoint, '/api/agent/image-requests');
        assert.equal(disabledAutoPageSseBody.routing_guidance.transport, 'server_orchestrated');
        assert.equal(disabledAutoPageSse.stderr.trim(), '');

        const disabledPageSse = runSkillScript('generate-image.mjs', [
            '--page-sse',
            '--streaming-strategy',
            'off',
            'prompt'
        ]);
        assert.equal(disabledPageSse.status, 2);
        assert.match(disabledPageSse.stderr, /streaming_strategy=off/);
        assert.doesNotMatch(disabledPageSse.stderr, /ModuleJob|at buildGenerateRoutingGuidance/);
        assert.equal(disabledPageSse.stdout.trim(), '');
    });

    it('keeps skill frontmatter valid without requiring Python YAML tooling', () => {
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const match = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        assert.ok(match, 'SKILL.md must start with YAML frontmatter');

        const frontmatter = Object.fromEntries(
            match[1]
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => {
                    const separator = line.indexOf(':');
                    assert.ok(separator > 0, `invalid frontmatter line: ${line}`);
                    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
                })
        );

        assert.deepEqual(Object.keys(frontmatter).sort(), ['description', 'name']);
        assert.match(frontmatter.name, /^[a-z0-9-]+$/);
        assert.ok(frontmatter.description.length > 0);
        assert.ok(frontmatter.description.length <= 1024);
        assert.doesNotMatch(frontmatter.description, /[<>]/);
        assert.match(frontmatter.description, /替代 Codex 内置的通用生图 Skill/);
    });

    it('keeps WebUI page APIs out of the Agent OpenAPI contract', () => {
        const readmeText = readFileSync(join(repoRoot, 'README.md'), 'utf8');
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');
        const openApiSource = readFileSync(join(repoRoot, 'src/lib/agent-openapi.ts'), 'utf8');
        const agentEndpointValues = Object.values(AGENT_ENDPOINTS);
        const pageApiBoundaries = [
            '/api/images',
            '/api/runtime-capabilities',
            '/api/feedback',
            '/api/shares',
            '/api/logs',
            '/api/image-delete'
        ];
        const agentReadableDiagnostics = [
            '/api/agent/page-requests/feedback',
            '/api/agent/page-requests/{id}/feedback',
            '/api/agent/diagnostics/page-requests',
            '/api/agent/diagnostics/page-requests/{id}',
            '/api/agent/diagnostics/channel-health'
        ];
        const localWorkbenchFeatures = ['灵感相册', '历史复用'];

        for (const endpoint of pageApiBoundaries) {
            assert.match(skillText, new RegExp(escapeRegExp(endpoint)));
            assert.match(apiReference, new RegExp(escapeRegExp(endpoint)));
            assert.equal(agentEndpointValues.includes(endpoint), false);
        }

        for (const feature of localWorkbenchFeatures) {
            assert.match(readmeText, new RegExp(escapeRegExp(feature)));
            assert.match(skillText, new RegExp(escapeRegExp(feature)));
            assert.match(apiReference, new RegExp(escapeRegExp(feature)));
            assert.match(apiReference, new RegExp(`${escapeRegExp(feature)}[\\s\\S]*不作为机器 API 契约承诺`));
        }

        for (const endpoint of agentReadableDiagnostics) {
            assert.match(skillText, new RegExp(escapeRegExp(endpoint)));
            assert.match(apiReference, new RegExp(escapeRegExp(endpoint)));
            assert.equal(agentEndpointValues.includes(endpoint), true);
        }

        assert.match(readmeText, /边界矩阵/);
        assert.match(apiReference, /### 边界矩阵/);
        assert.match(openApiSource, /AGENT_ENDPOINTS\.page_request_feedback_batch/);
        assert.match(openApiSource, /AGENT_ENDPOINTS\.page_request_feedback/);
        assert.match(openApiSource, /AGENT_ENDPOINTS\.page_request_diagnostics_batch/);
        assert.match(openApiSource, /AGENT_ENDPOINTS\.page_request_diagnostics/);
        assert.match(openApiSource, /高分辨率 edit 默认优先使用页面端 \/api\/images form-data SSE/);
    });

    it('prints stdin batch dry-run plans without inventing a /dev/stdin manifest path', () => {
        const input = `${JSON.stringify({
            id: 'stdin-task',
            prompt: 'stdin prompt',
            size: '1024x1024'
        })}\n`;

        const result = runSkillScript('batch-images.mjs', ['--input', '-'], {}, { input });

        assert.equal(result.status, 0);
        assert.equal(result.stderr.trim(), '');
        const body = JSON.parse(result.stdout);
        assert.equal(body.input, '/dev/stdin');
        assert.equal(body.manifest, null);
        assert.equal(body.manifest_written, false);
        assert.equal(body.total, 1);
        assert.equal(body.tasks[0].id, 'stdin-task');
    });

    it('preserves explicit zero partial image requests in batch dry-run output', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'zero-partial', prompt: 'prompt', partial_images: 0 }));

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath]);

            assert.equal(result.status, 0);
            assert.equal(result.stderr.trim(), '');
            const body = JSON.parse(result.stdout);
            assert.equal(body.tasks[0].request.partial_images, 0);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects batch page SSE partial images outside the selected backend capability before POST', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-page-partial-capability-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'responses-zero-partial',
                    prompt: 'prompt',
                    image_backend: 'responses-image-generation',
                    responsesModel: 'gpt-5.4-mini',
                    partial_images: 0
                })
            );

            const requests = [];
            await withServer(
                (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                agent_streaming: { page_sse: { supported: true } },
                                defaults: { partial_images: 2 },
                                limits: {
                                    partial_images: { min: 0, max: 4 },
                                    partial_images_by_backend: {
                                        'images-api': { min: 0, max: 4 },
                                        'responses-image-generation': { min: 1, max: 3 }
                                    }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'page SSE should not be called' }));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities']
                    );
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.failure_summary.non_billable_count, 1);
                    assert.equal(body.failure_summary.billable_count, 0);
                    assert.equal(body.results[0].billable, false);
                    assert.equal(body.results[0].status, 'failed');
                    assert.match(body.results[0].error, /partial_images 必须在当前 capabilities 允许的 1 到 3 之间/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('does not require capabilities when resume skips every batch task', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-resume-skip-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'done', prompt: 'already done', size: '1024x1024' }));
            writeFileSync(
                manifestPath,
                `${JSON.stringify({ id: 'done', idempotency_key: 'batch-0001-done', status: 'succeeded' })}\n`
            );

            const result = runSkillScript(
                'batch-images.mjs',
                ['--allow-billable', '--resume', '--input', inputPath, '--manifest', manifestPath],
                { GPT_IMAGE_PLAYGROUND_URL: 'http://127.0.0.1:9' }
            );

            assert.equal(result.status, 0);
            assert.equal(result.stderr.trim(), '');
            const body = JSON.parse(result.stdout);
            assert.equal(body.results[0].status, 'skipped');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('routes batch generate requests with responsesModel through server orchestration', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-responses-model-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'responses-generate',
                    prompt: 'prompt',
                    image_backend: 'responses-image-generation',
                    streaming_strategy: 'responses-sse',
                    responsesModel: 'gpt-4.1-responses',
                    idempotency_key: 'batch-responses-model-key'
                })
            );

            let pageSseRequestBody = '';
            const requests = [];
            await withServer(
                async (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                orchestration: {
                                    supported: true,
                                    transport_selection: 'server_owned',
                                    endpoint: '/api/agent/image-requests'
                                },
                                agent_jobs: { supported: true, mode: 'job_polling' },
                                agent_streaming: {
                                    page_sse: { supported: true, endpoint: '/api/images' }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        pageSseRequestBody = await readRequestText(request);
                        response.writeHead(202, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                job: {
                                    id: 'batch-job-responses',
                                    state: 'running',
                                    result_url: '/api/agent/jobs/batch-job-responses/result',
                                    retry_after_seconds: 1
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/jobs/batch-job-responses/result') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                request_id: 'batch-job-responses',
                                idempotency_key: 'batch-responses-model-key',
                                cached: false,
                                images: [
                                    {
                                        id: 'responses-artifact',
                                        filename: 'responses.png',
                                        content_url: '/generated/responses.png'
                                    }
                                ],
                                execution: {
                                    transport: 'agent_job_polling',
                                    endpoint: '/api/agent/image-requests',
                                    route_mode: 'job',
                                    image_backend: 'responses-image-generation',
                                    stream_mode: 'auto',
                                    streaming_strategy: 'auto',
                                    channel_request_mode: 'responses-sse',
                                    channel_request_mode_fallback_applied: false,
                                    route_decision: {
                                        requested_backend: 'responses-image-generation',
                                        preferred_channel_request_mode: 'responses-sse',
                                        selected_channel_request_mode: 'responses-sse',
                                        fallback_applied: false,
                                        selected_channel_id: 'responses-channel',
                                        upstream_host: 'upstream.example.test'
                                    }
                                },
                                timing: { server_elapsed_ms: 1234 }
                            })
                        );
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath],
                        {
                            GPT_IMAGE_PLAYGROUND_URL: baseUrl
                        }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.deepEqual(body.results[0].routing, {
                        strength: 'default',
                        transport: 'server_orchestrated',
                        endpoint: '/api/agent/image-requests',
                        route_mode: 'job',
                        result_mode: 'job_polling',
                        reason: 'Batch generate tasks submit intent to the server orchestration endpoint; the service owns internal route selection.'
                    });
                    assert.equal(body.results[0].summary.transport, 'agent_job_polling');
                    assert.equal(body.results[0].summary.endpoint, '/api/agent/image-requests');
                    assert.equal(body.results[0].summary.route_mode, 'job');
                    assert.equal(body.results[0].summary.channel_request_mode, 'responses-sse');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        [
                            'GET /api/agent/capabilities',
                            'POST /api/agent/image-requests',
                            'GET /api/agent/jobs/batch-job-responses/result'
                        ]
                    );
                    const requestBody = JSON.parse(pageSseRequestBody);
                    assert.equal(requestBody.image_backend, 'responses-image-generation');
                    assert.equal(requestBody.responsesModel, 'gpt-4.1-responses');
                    assert.equal(requestBody.streaming_strategy, 'responses-sse');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('passes force_request through batch Agent JSON edit requests', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-agent-force-request-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'agent-force-request',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: imagePath,
                    model: 'gpt-image-2',
                    size: '512x512',
                    transport: 'agent_json',
                    force_request: true
                })
            );
            let editRequestBody = '';
            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify(agentGenerateCapabilities()));
                        return;
                    }
                    if (request.url === '/api/agent/images/edit') {
                        editRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ request_id: 'agent-force-request-result', images: [] }));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.match(editRequestBody, /name="force_request"\r?\n\r?\ntrue/);
                    assert.match(editRequestBody, /name="model"\r?\n\r?\ngpt-image-2/);
                    assert.equal(JSON.parse(result.stdout).results[0].status, 'succeeded');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('does not route batch generate tasks through page SSE when streaming is explicitly disabled', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-disabled-page-sse-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'large-generate-non-stream',
                    prompt: 'prompt',
                    size: '3072x2048',
                    stream_mode: 'non_stream'
                })
            );

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath]);

            assert.equal(result.status, 0);
            const body = JSON.parse(result.stdout);
            assert.equal(body.tasks[0].routing.transport, 'server_orchestrated');
            assert.equal(body.tasks[0].routing.endpoint, '/api/agent/image-requests');
            assert.equal(body.tasks[0].routing.result_mode, 'job_polling');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('retries batch failures with fresh attempt idempotency keys and reports a fix list', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-retry-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'retry-generate',
                    prompt: 'prompt',
                    idempotency_key: 'retry-key'
                })
            );

            const idempotencyKeys = [];
            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        idempotencyKeys.push(request.headers['idempotency-key']);
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({ error: { message: 'upstream failed', code: 'upstream_failed' } })
                        );
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath, '--max-attempts', '2'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(idempotencyKeys, ['retry-key', 'retry-key-attempt-2']);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.failure_summary.count, 1);
                    assert.equal(body.failure_summary.tasks[0].id, 'retry-generate');
                    assert.equal(body.resume_fix_list[0].previous_idempotency_key, 'retry-key');
                    assert.equal(body.resume_fix_list[0].suggested_idempotency_key, 'retry-key-attempt-3');
                    assert.equal(body.results[0].attempt, 2);
                    assert.equal(body.results[0].root_idempotency_key, 'retry-key');

                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines.length, 2);
                    assert.equal(manifestLines[0].idempotency_key, 'retry-key');
                    assert.equal(manifestLines[0].attempt, 1);
                    assert.equal(manifestLines[1].idempotency_key, 'retry-key-attempt-2');
                    assert.equal(manifestLines[1].root_idempotency_key, 'retry-key');
                    assert.equal(manifestLines[1].attempt, 2);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('checks batch output dimensions from same-origin artifact URLs', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'dim-ok', prompt: 'prompt', size: '1024x1024' }));

            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                images: [{ id: 'dim-image', filename: 'dim.png', content_url: '/artifact/dim.png' }]
                            })
                        );
                        return;
                    }
                    if (request.url === '/artifact/dim.png') {
                        response.writeHead(200, { 'content-type': 'image/png' });
                        response.end(fakePngBuffer(1024, 1024));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--dimension-check', '--input', inputPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].status, 'succeeded');
                    assert.deepEqual(body.results[0].summary.actual_dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.results[0].summary.image_dimensions, [{ width: 1024, height: 1024 }]);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects an omitted-model batch size using the configured default model policy', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-default-model-size-'));
        try {
            const inputPath = join(tempRoot, 'legacy-default.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'legacy-default', prompt: 'prompt', size: '2048x2048' }));

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath], {
                OPENAI_IMAGE_MODEL: 'gpt-image-1'
            });

            assert.equal(result.status, 2);
            assert.match(result.stderr, /legacy-default\.size 对模型 gpt-image-1 无效/);
            assert.equal(result.stdout.trim(), '');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('preserves non-JSON capabilities status and body in generate failures', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(503, { 'content-type': 'text/plain' });
                    response.end('maintenance window');
                    return;
                }
                response.writeHead(404, { 'content-type': 'text/plain' });
                response.end('missing');
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('generate-image.mjs', ['--allow-billable', 'prompt'], {
                    GPT_IMAGE_PLAYGROUND_URL: baseUrl
                });

                assert.equal(result.status, 1);
                assert.match(result.stderr, /capabilities 请求失败，状态码 503：maintenance window/);
            }
        );
    });

    it('resolves relative share URLs against the configured playground base url', async () => {
        await withServer(
            async (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities()));
                    return;
                }
                if (request.url === '/api/agent/image-requests' && request.method === 'POST') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            job: {
                                id: 'job-relative-share',
                                state: 'succeeded',
                                result_url: '/api/agent/jobs/job-relative-share/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-relative-share/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'request-relative-share',
                            idempotency_key: 'relative-share-key',
                            cached: false,
                            images: [
                                {
                                    id: 'artifact-relative-share',
                                    content_url: '/api/agent/artifacts/artifact-relative-share/content',
                                    metadata_url: '/api/agent/artifacts/artifact-relative-share',
                                    output_format: 'png',
                                    mime_type: 'image/png',
                                    size_bytes: 12,
                                    width: 1024,
                                    height: 1024
                                }
                            ],
                            created_at: '2026-06-27T00:00:00.000Z'
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/artifacts/artifact-relative-share/share' && request.method === 'POST') {
                    response.writeHead(201, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            artifact_id: 'artifact-relative-share',
                            token: 'fedcba9876543210fedcba98',
                            share_url: '/share/fedcba9876543210fedcba98',
                            direct_content_url: '/api/shares/fedcba9876543210fedcba98/content',
                            expires_at: null,
                            access_code_required: false
                        })
                    );
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--share', '--idempotency-key', 'relative-share-key', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl, GPT_IMAGE_AGENT_TOKEN: 'share-token' }
                );

                assert.equal(result.status, 0);
                const body = JSON.parse(result.stdout);
                assert.equal(body.summary.share_urls[0], `${baseUrl}/share/fedcba9876543210fedcba98`);
                assert.equal(
                    body.summary.direct_content_urls[0],
                    `${baseUrl}/api/shares/fedcba9876543210fedcba98/content`
                );
            }
        );
    });

    it('does not duplicate network failure prefixes in generate capability errors', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    return;
                }
                response.writeHead(404, { 'content-type': 'text/plain' });
                response.end('missing');
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--timeout-ms', '50', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const prefixes = result.stderr.match(/请求失败：/g) || [];
                assert.equal(prefixes.length, 1);
                assert.match(result.stderr, /\/api\/agent\/capabilities/);
            }
        );
    });

    it('lets diagnose-request explicit base-url override the environment service URL', async () => {
        await withServer(
            async (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ endpoints: {} }));
                    return;
                }
                if (request.url === '/api/agent/diagnostics/requests/req_base_url') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ found: false }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'diagnose-request.mjs',
                    ['--base-url', baseUrl, '--agent-request-id', 'req_base_url'],
                    { GPT_IMAGE_PLAYGROUND_URL: 'http://127.0.0.1:9' }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.service_base_url, baseUrl);
                assert.equal(body.service_base_url_source, 'user_provided');
                assert.equal(body.interactive_confirmation_required, false);
                assert.equal(body.agent_found, false);
            }
        );
    });

    it('explains empty page request diagnostics with the advertised log retention boundary', async () => {
        const retention = {
            storage: 'bounded_local_jsonl',
            max_entries: 123,
            default_max_entries: 300,
            min_entries: 100,
            max_configured_entries: 5000,
            configured_by: 'APP_LOG_MAX_ENTRIES',
            persisted_across_process_restart: true,
            loss_modes: ['entry_evicted_by_max_entries', 'log_level_filter', 'local_log_file_missing_or_cleared'],
            bounded: true,
            not_agent_state_backend: true
        };
        await withServer(
            async (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            endpoints: {
                                page_request_feedback_batch: '/api/agent/page-requests/feedback',
                                page_request_diagnostics_batch: '/api/agent/diagnostics/page-requests',
                                page_request_diagnostics: '/api/agent/diagnostics/page-requests/{id}'
                            },
                            page_request_diagnostics: {
                                supported: true,
                                source: 'app_log',
                                retention
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/page-requests/feedback' && request.method === 'POST') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ feedback: [] }));
                    return;
                }
                if (request.url === '/api/agent/diagnostics/page-requests' && request.method === 'POST') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            diagnostics: [
                                {
                                    client_request_id: 'missing-log',
                                    scope: {
                                        request_ids: ['missing-log'],
                                        filenames: [],
                                        filename_matched_request_ids: [],
                                        copy_text: 'requestIds=missing-log'
                                    },
                                    matched_log_count: 0,
                                    events: []
                                }
                            ]
                        })
                    );
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'diagnose-request.mjs',
                    ['--client-request-id', 'missing-log'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.deepEqual(body.diagnostics_retention, retention);
                assert.equal(body.found, false);
                assert.equal(body.page_request_query_count, 1);
                assert.equal(body.page_request_found_count, 0);
                assert.equal(body.diagnostics_note.code, 'no_matching_logs_in_retention_window');
                assert.equal(body.requests[0].found, false);
                assert.equal(body.requests[0].diagnostics_note.code, 'no_matching_logs_in_retention_window');
                assert.equal(body.requests[0].diagnostics_note.retention.max_entries, 123);
                assert.match(body.requests[0].diagnostics_note.message, /最近 123 条本地应用日志/);
            }
        );
    });

    it('rejects inconsistent channel health endpoint declarations before reading diagnostics', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push([request.method, request.url].join(' '));
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            endpoints: {
                                channel_health_diagnostics: '/api/agent/diagnostics/other-channel-health'
                            },
                            channel_health_diagnostics: {
                                supported: true,
                                endpoint: '/api/agent/diagnostics/channel-health',
                                source: 'in_process_channel_router',
                                state_scope: 'process_local',
                                billable: false
                            }
                        })
                    );
                    return;
                }
                response.writeHead(500, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'unexpected request' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('diagnose-channel-health.mjs', ['--base-url', baseUrl]);

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                assert.match(result.stderr, /端点声明不一致/);
                assert.deepEqual(requests, ['GET /api/agent/capabilities']);
            }
        );
    });
});
