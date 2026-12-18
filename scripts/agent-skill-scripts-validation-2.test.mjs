import {
    enrichFailureWithAgentDiagnostics,
    parseRetryAfterValue,
    validateAgentEditRequestAgainstCapabilities,
    validateAgentGenerateRequestAgainstCapabilities,
    FIXTURE_IMAGE_BASE64,
    agentGenerateCapabilities,
    repoRoot,
    skillRoot,
    localUpstreamProbeTimeoutMs,
    runSkillScript,
    listTextFiles,
    runSkillScriptAsync,
    withServer,
    readRequestText,
    serverOrigin,
    fakePngBuffer,
    fakePngBase64
} from './agent-skill-test-helpers.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

describe('Agent skill script argument validation (2/4)', () => {
    it('lists declared models with JSON output and the configured Agent token', async () => {
        await withServer(
            (request, response) => {
                assert.equal(request.url, '/api/agent/models');
                assert.equal(request.headers.authorization, 'Bearer list-models-token');
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        ok: true,
                        default_model: 'custom-default',
                        known_models: [{ id: 'custom-default' }],
                        channels: [{ id: 'images', models: ['custom-default'], probe_status: 'not_probed' }]
                    })
                );
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('list-models.mjs', ['--json', '--base-url', baseUrl], {
                    GPT_IMAGE_AGENT_TOKEN: 'list-models-token'
                });
                assert.equal(result.status, 0);
                assert.equal(result.stderr, '');
                assert.equal(JSON.parse(result.stdout).default_model, 'custom-default');
            }
        );
    });

    it('rejects invalid list-models arguments before making a request', () => {
        const missingValue = runSkillScript('list-models.mjs', ['--base-url']);
        assert.equal(missingValue.status, 2);
        assert.match(missingValue.stderr, /--base-url 需要参数值/);

        const unknown = runSkillScript('list-models.mjs', ['--unknown']);
        assert.equal(unknown.status, 2);
        assert.match(unknown.stderr, /未知参数：--unknown/);
    });

    it('uses the public partial image range for requests that resolve to non-stream mode', () => {
        const capabilities = agentGenerateCapabilities({
            upstream_request_headers: {
                channels: [{ request_modes: ['images-non-stream'] }]
            },
            limits: {
                ...agentGenerateCapabilities().limits,
                partial_images_by_backend: {
                    'images-api': { min: 1, max: 3 },
                    'responses-image-generation': { min: 1, max: 3 }
                }
            }
        });

        assert.doesNotThrow(() =>
            validateAgentGenerateRequestAgainstCapabilities(
                { n: 1, partial_images: 0, image_backend: 'images-api', stream_mode: 'non_stream' },
                capabilities
            )
        );
        assert.doesNotThrow(() =>
            validateAgentEditRequestAgainstCapabilities(
                {
                    n: 1,
                    partial_images: 4,
                    image_backend: 'images-api',
                    stream_mode: 'auto',
                    streaming_strategy: 'off'
                },
                capabilities
            )
        );
        assert.throws(
            () =>
                validateAgentGenerateRequestAgainstCapabilities(
                    { n: 1, partial_images: 4, image_backend: 'images-api', stream_mode: 'auto' },
                    { ...capabilities, upstream_request_headers: { channels: [{ request_modes: ['images-sse'] }] } }
                ),
            /partial_images 必须在当前 capabilities 允许的 1 到 3 之间/
        );
    });

    it('rejects mixing --image with positional edit image path', () => {
        const result = runSkillScript('edit-image.mjs', ['/tmp/source.png', '--image', '/tmp/other.png', 'prompt']);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--image 与位置参数 <image-path> 不能同时设置/);
        assert.equal(result.stdout.trim(), '');
    });

    it('caps Agent diagnostics enrichment timeout independently of image request timeouts', async () => {
        const startedAt = Date.now();
        const result = await enrichFailureWithAgentDiagnostics({
            baseUrl: 'http://example.test/playground',
            authHeaders: () => ({}),
            idempotencyKey: 'slow-diagnostics-key',
            failureOutput: { ok: false, error: { code: 'network_error' } },
            summary: {
                ok: false,
                retryable: true,
                next_action: 'retry_after_wait'
            },
            timeoutMs: 420000,
            diagnosticsTimeoutMs: 25,
            fetchFn: (_url, init) =>
                new Promise((_resolve, reject) => {
                    init.signal.addEventListener('abort', () => {
                        const error = new Error('aborted');
                        error.name = 'AbortError';
                        reject(error);
                    });
                })
        });

        assert.equal(result.summary.agent_diagnostics_checked, true);
        assert.equal(result.summary.agent_diagnostics_found, false);
        assert.equal(result.summary.agent_diagnostics_unavailable_reason, 'diagnostics_timeout');
        assert.equal(result.failureOutput.agent_failure_diagnostics.unavailable_reason, 'diagnostics_timeout');
        assert.equal(result.summary.retryable, true);
        assert.equal(result.summary.next_action, 'retry_after_wait');
        assert.ok(Date.now() - startedAt < 1000);
    });

    it('rejects invalid conversion quality before writing output', () => {
        const result = runSkillScript('convert-image-format.mjs', ['--quality', '101', '/tmp/source.png']);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--quality 必须是 1 到 100/);
        assert.equal(result.stdout.trim(), '');
    });

    it('rejects service base URLs with embedded credentials before dry-run output', () => {
        const result = runSkillScript('generate-image.mjs', ['prompt'], {
            GPT_IMAGE_PLAYGROUND_URL: 'https://user:secret@example.test'
        });

        assert.equal(result.status, 2);
        assert.match(result.stderr, /base URL/);
        assert.match(result.stderr, /不能包含凭据/);
        assert.doesNotMatch(result.stderr, /secret/);
        assert.equal(result.stdout.trim(), '');
    });

    it('uses the configured default model for upstream probes and local planning', async () => {
        let imageRequestModel = '';
        await withServer(
            async (request, response) => {
                if (request.url === '/v1/models') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ id: 'custom-image-model' }] }));
                    return;
                }
                if (request.url === '/v1/images/generations') {
                    const body = JSON.parse(await readRequestText(request));
                    imageRequestModel = body.model;
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ b64_json: 'YmFzZTY0LWltYWdl' }] }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const probe = await runSkillScriptAsync(
                    'probe-upstream-image.mjs',
                    [
                        '--base-url',
                        `${baseUrl}/v1`,
                        '--allow-billable',
                        '--request-mode',
                        'images-non-stream',
                        '--timeout-ms',
                        localUpstreamProbeTimeoutMs
                    ],
                    { GPT_IMAGE_UPSTREAM_API_KEY: 'probe-secret', OPENAI_IMAGE_MODEL: 'custom-image-model' }
                );
                assert.equal(probe.status, 0, `${probe.stderr}\n${probe.stdout}`);
                assert.equal(JSON.parse(probe.stdout).request_modes.passed[0], 'images-non-stream');

                const generate = runSkillScript('generate-image.mjs', ['--base-url', `${baseUrl}/v1`, 'prompt'], {
                    OPENAI_IMAGE_MODEL: 'custom-image-model'
                });
                assert.equal(generate.status, 0, generate.stderr);
                assert.equal(JSON.parse(generate.stdout).request.model, 'custom-image-model');
                assert.equal(imageRequestModel, 'custom-image-model');
            }
        );
    });

    it('redacts short API keys from structured upstream probe errors', async () => {
        await withServer(
            (request, response) => {
                assert.equal(request.headers.authorization, 'Bearer k');
                response.writeHead(401, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        error: {
                            code: 'credential-k-invalid',
                            type: 'upstream-k-error',
                            message: 'key k rejected'
                        }
                    })
                );
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'probe-upstream-image.mjs',
                    ['--base-url', `${baseUrl}/v1`, '--timeout-ms', localUpstreamProbeTimeoutMs],
                    { GPT_IMAGE_UPSTREAM_API_KEY: 'k' }
                );

                assert.equal(result.status, 1);
                assert.doesNotMatch(result.stdout, /credential-k-invalid/);
                assert.doesNotMatch(result.stdout, /upstream-k-error/);
                assert.doesNotMatch(result.stdout, /key k rejected/);
                assert.match(result.stdout, /\[redacted\]/);
                assert.doesNotMatch(result.stderr, /credential-k-invalid|upstream-k-error|key k rejected/);
            }
        );
    });

    it('does not mark pending Responses image calls as a usable request mode', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/v1/models') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }));
                    return;
                }
                if (request.url === '/v1/responses') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            output: [
                                {
                                    type: 'image_generation_call',
                                    status: 'pending',
                                    result: FIXTURE_IMAGE_BASE64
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
                const result = await runSkillScriptAsync('probe-upstream-image.mjs', [
                    '--base-url',
                    `${baseUrl}/v1`,
                    '--allow-billable',
                    '--request-mode',
                    'responses-non-stream',
                    '--responses-model',
                    'gpt-4.1-mini',
                    '--timeout-ms',
                    '1000'
                ]);

                assert.equal(result.status, 1);
                const body = JSON.parse(result.stdout);
                const mode = body.request_modes.modes['responses-non-stream'];
                assert.deepEqual(body.request_modes.passed, []);
                assert.deepEqual(body.request_modes.failed, ['responses-non-stream']);
                assert.equal(mode.ok, false);
                assert.equal(mode.error, 'missing_image_call_result');
                assert.equal(mode.has_consumable_image, false);
            }
        );
    });

    it('includes explicit upstream streaming options in generate dry-run requests', () => {
        const result = runSkillScript('generate-image.mjs', [
            '--image-backend',
            'responses',
            '--stream-mode',
            'stream',
            '--streaming-strategy',
            'responses-sse',
            '--partial-images',
            '3',
            'prompt'
        ]);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.request.image_backend, 'responses');
        assert.equal(body.request.stream_mode, 'stream');
        assert.equal(body.request.streaming_strategy, 'responses-sse');
        assert.equal(body.request.partial_images, 3);
        assert.equal(result.stderr.trim(), '');
    });

    it('rejects single generate dimension-check without a fixed requested size before remote execution', () => {
        const result = runSkillScript('generate-image.mjs', ['--dimension-check', '--size', 'auto', 'prompt']);

        assert.equal(result.status, 2);
        assert.equal(result.stdout.trim(), '');
        assert.match(result.stderr, /--dimension-check 需要 --size 为 WIDTHxHEIGHT/);
    });

    it('keeps the configured model when remote capabilities omit a valid default', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities({ defaults: {} })));
                    return;
                }
                if (request.url === '/api/runtime-capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ streamingBatch: {}, channelRouting: {} }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--check-remote', '--size', '1024x1024', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl, OPENAI_IMAGE_MODEL: 'custom-image-model' }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.request.model, 'custom-image-model');
                assert.equal(body.verification_scope.remote_check.default_model, null);
                assert.equal(body.verification_scope.remote_check.capabilities.default_model, null);
            }
        );
    });

    it('expands generate presets into concrete dry-run request fields', () => {
        const agentResult = runSkillScript('generate-image.mjs', ['--preset', '4k-agent-nonstream', 'prompt']);
        assert.equal(agentResult.status, 0);
        const agentBody = JSON.parse(agentResult.stdout);
        assert.equal(agentBody.endpoint, 'http://localhost:4783/api/agent/images/generate');
        assert.equal(agentBody.request.size, '3840x2160');
        assert.equal(agentBody.request.quality, 'high');
        assert.equal(agentBody.request.stream_mode, 'non_stream');
        assert.equal(agentBody.routing_guidance.transport, 'agent_json');

        const upstreamSseResult = runSkillScript('generate-image.mjs', [
            '--preset',
            '4k-upstream-sse-newapi',
            'prompt'
        ]);
        assert.equal(upstreamSseResult.status, 0);
        const upstreamSseBody = JSON.parse(upstreamSseResult.stdout);
        assert.equal(upstreamSseBody.request.size, '3840x2160');
        assert.equal(upstreamSseBody.request.stream_mode, 'stream');
        assert.equal(upstreamSseBody.request.streaming_strategy, 'newapi-keepalive-sse');
        assert.equal(upstreamSseBody.request.partial_images, 2);
    });

    it('reports non-SSE page server failures as billable page SSE failures', async () => {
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
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: { message: 'upstream page failed' } }));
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
                assert.equal(body.billable, true);
                assert.equal(body.error.code, 'page_sse_failed');
                assert.equal(body.error.status, 500);
                assert.match(body.error.message, /upstream page failed/);
                assert.equal(body.routing.fallback_mode, 'manual_after_diagnosis');
            }
        );
    });

    it('reports page SSE partial image diagnostics when no final image arrives', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({ agent_streaming: { page_sse: { supported: true, endpoint: '/api/images' } } })
                    );
                    return;
                }
                if (request.url === '/api/images') {
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.end(
                        [
                            'data: {"type":"image_generation.partial_image","partial_image_b64":"partial-a"}',
                            '',
                            'data: {"type":"done","images":[]}',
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
                    ['--allow-billable', '--page-sse', '--size', '1024x1024', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_failed');
                assert.match(body.error.message, /未返回最终图片/);
                assert.equal(body.error.diagnostics.partial_image_count, 1);
                assert.equal(body.error.diagnostics.completed_event_count, 0);
                assert.equal(body.error.diagnostics.done_received, true);
                assert.equal(body.error.diagnostics.final_image_count, 0);
                assert.equal(body.error.diagnostics.last_upstream_event_type, 'done');
            }
        );
    });

    it('rejects overlong page SSE client request ids before sending the stream request', async () => {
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
                                    auth: { required: false, schemes: [], form_field: 'passwordHash' }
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
                    ['--allow-billable', '--page-sse', '--size', '3072x2048', '--quality', 'high', 'prompt'],
                    {
                        GPT_IMAGE_PLAYGROUND_URL: baseUrl,
                        GPT_IMAGE_AGENT_IDEMPOTENCY_KEY: 'x'.repeat(129)
                    }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_client_request_id_too_long');
                assert.match(body.error.message, /不能超过 128 个字符/);
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities']
                );
            }
        );
    });

    it('does not report diagnostics lookup failures as upstream transport errors', async () => {
        await withServer(
            (request, response) => {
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
                if (request.url === '/api/agent/diagnostics/requests?idempotency_key=diag-unavailable-key') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'diagnostics unavailable' }));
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
                        'diag-unavailable-key',
                        '--size',
                        '1024x1024',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.summary.transport_error_kind, null);
                assert.equal(body.summary.agent_diagnostics_checked, true);
                assert.equal(body.summary.agent_diagnostics_found, false);
                assert.equal(body.summary.agent_diagnostics_unavailable_reason, 'status_500');
                assert.equal(body.agent_failure_diagnostics.unavailable_reason, 'status_500');
            }
        );
    });

    it('omits implicit page streaming controls unless explicitly requested', async () => {
        let pageRequestBody = '';
        await withServer(
            async (request, response) => {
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
                    pageRequestBody = await readRequestText(request);
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.end(
                        [
                            'data: {"type":"completed","filename":"image.png","b64_json":"final-base64","output_format":"png"}',
                            '',
                            'data: {"type":"done","client_request_id":"page-request-default-streaming"}',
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
                    ['--allow-billable', '--page-sse', '--size', '1024x1024', '--quality', 'high', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                assert.doesNotMatch(pageRequestBody, /name="stream"/);
                assert.doesNotMatch(pageRequestBody, /name="image_streaming_strategy"/);
            }
        );
    });

    it('preserves completed page SSE images when the done event lists fewer images', async () => {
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
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.end(
                        [
                            'data: {"type":"completed","filename":"image-a.png","b64_json":"base64-a","path":"/api/image/image-a.png","output_format":"png"}',
                            '',
                            'data: {"type":"completed","filename":"image-b.png","b64_json":"base64-b","path":"/api/image/image-b.png","output_format":"png"}',
                            '',
                            'data: {"type":"done","client_request_id":"page-request-2","images":[{"filename":"image-a.png"}]}',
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

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.images.length, 2);
                assert.equal(body.images[0].filename, 'image-a.png');
                assert.equal(body.images[1].filename, 'image-b.png');
                assert.equal(body.images[1].path, '/api/image/image-b.png');
                assert.equal(body.images[1].absolute_path, `${baseUrl}/api/image/image-b.png`);
                assert.equal(body.images[1].clientRequestId, 'page-request-2');
            }
        );
    });

    it('passes GPT2Image-compatible generate options to page SSE only when explicitly requested', async () => {
        const requests = [];
        let pageSseRequestBody = '';
        await withServer(
            async (request, response) => {
                requests.push({ method: request.method, url: request.url });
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
                            'data: {"type":"completed","filename":"generate.jpg","path":"/generated/generate.jpg"}',
                            '',
                            'data: {"type":"done","images":[{"filename":"generate.jpg","path":"/generated/generate.jpg"}]}',
                            '',
                            ''
                        ].join('\n')
                    );
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'unexpected Agent generate call' }));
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
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/images']
                );
                assert.match(pageSseRequestBody, /name="mode"\r?\n\r?\ngenerate/);
                assert.match(pageSseRequestBody, /name="image_backend"\r?\n\r?\nresponses-image-generation/);
                assert.match(pageSseRequestBody, /name="responsesModel"\r?\n\r?\ngpt-5\.4-mini/);
                assert.match(pageSseRequestBody, /name="thinking"\r?\n\r?\nmedium/);
                assert.match(pageSseRequestBody, /name="promptOptimization"\r?\n\r?\nfalse/);
                assert.match(pageSseRequestBody, /name="force_web"\r?\n\r?\ntrue/);
            }
        );
    });

    it('keeps generate response controls on server orchestration when streaming is disabled', async () => {
        const requests = [];
        let imageRequestBody = '';
        await withServer(
            async (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities()));
                    return;
                }
                if (request.url === '/api/agent/image-requests') {
                    imageRequestBody = await readRequestText(request);
                    response.writeHead(202, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            job: {
                                id: 'job-nonstream-controls',
                                state: 'running',
                                result_url: '/api/agent/jobs/job-nonstream-controls/result',
                                retry_after_seconds: 1
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-nonstream-controls/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'job-nonstream-controls',
                            idempotency_key: 'nonstream-controls-key',
                            cached: false,
                            images: [
                                {
                                    id: 'artifact-nonstream-controls',
                                    filename: 'nonstream.webp',
                                    content_url: '/api/agent/artifacts/artifact-nonstream-controls/content'
                                }
                            ],
                            execution: {
                                transport: 'agent_job_polling',
                                endpoint: '/api/agent/image-requests',
                                route_mode: 'job',
                                image_backend: 'responses-image-generation',
                                stream_mode: 'non_stream',
                                streaming_strategy: 'auto'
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
                        '--idempotency-key',
                        'nonstream-controls-key',
                        '--image-backend',
                        'responses',
                        '--responses-model',
                        'gpt-5.4-mini',
                        '--stream-mode',
                        'non_stream',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const requestBody = JSON.parse(imageRequestBody);
                assert.equal(requestBody.image_backend, 'responses');
                assert.equal(requestBody.responsesModel, 'gpt-5.4-mini');
                assert.equal(requestBody.stream_mode, 'non_stream');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/image-requests',
                        'GET /api/agent/jobs/job-nonstream-controls/result'
                    ]
                );
            }
        );
    });

    it('routes GPT2Image-compatible edit options through page SSE dry-runs', () => {
        const result = runSkillScript('edit-image.mjs', [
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
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 0);
        assert.equal(result.stderr.trim(), '');
        const body = JSON.parse(result.stdout);
        assert.equal(body.routing_guidance.transport, 'page_sse');
        assert.equal(body.request.output_format, 'jpeg');
        assert.equal(body.request.output_compression, 85);
        assert.equal(body.request.moderation, 'auto');
        assert.equal(body.request.image_backend, 'responses-image-generation');
        assert.equal(body.request.responsesModel, 'gpt-5.4-mini');
        assert.equal(body.request.thinking, 'medium');
        assert.equal(body.request.promptOptimization, false);
        assert.equal(body.request.force_web, true);
    });

    it('reports edit dimension-check artifact download failures as validation failures', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-dim-download-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));

            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify(
                                agentGenerateCapabilities({ agent_streaming: { page_sse: { supported: true } } })
                            )
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"edit.png","path":"/artifact/missing-edit.png"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"edit.png","path":"/artifact/missing-edit.png"}]}',
                                '',
                                ''
                            ].join('\n')
                        );
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing artifact' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'edit-image.mjs',
                        [
                            '--allow-billable',
                            '--dimension-check',
                            '--page-sse',
                            '--size',
                            '1024x1024',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stdout.trim(), '');
                    const body = JSON.parse(result.stderr);
                    assert.equal(body.error.code, 'dimension_check_failed');
                    assert.match(body.error.message, /下载产物失败，状态码 404/);
                    assert.equal(body.validation_failure_kind, 'generated_artifact_failed_dimension_check');
                    assert.equal(body.summary.dimension_check_failed, true);
                    assert.deepEqual(body.summary.expected_dimensions, { width: 1024, height: 1024 });
                    assert.equal(body.summary.actual_dimensions, null);
                    assert.equal(body.summary.transport, 'page_sse');
                    assert.equal(body.response.images[0].absolute_path, `${baseUrl}/artifact/missing-edit.png`);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('uses the remote default before validating an omitted-model edit size', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-remote-default-override-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            const requests = [];
            let editRequestBody = '';

            await withServer(
                async (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify(agentGenerateCapabilities({ defaults: { model: 'gpt-image-2' } })));
                        return;
                    }
                    if (request.url === '/api/agent/images/edit') {
                        editRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ request_id: 'remote-default-edit-request', images: [] }));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'edit-image.mjs',
                        ['--allow-billable', '--agent', '--size', '2048x2048', imagePath, 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl, OPENAI_IMAGE_MODEL: 'gpt-image-1' }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/agent/images/edit']
                    );
                    assert.match(editRequestBody, /name="model"\r?\n\r?\ngpt-image-2/);
                    assert.match(editRequestBody, /name="size"\r?\n\r?\n2048x2048/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects default WebP edit dry-runs when streaming is explicitly disabled', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--size',
            '3072x2048',
            '--stream-mode',
            'non_stream',
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 2);
        assert.equal(result.stdout.trim(), '');
        assert.match(result.stderr, /默认 WebP 图生图输出需要页面 SSE/);
    });

    it('sends upstream streaming fields in billable edit multipart requests', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            const requests = [];
            let editRequestBody = '';

            await withServer(
                async (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/images/edit') {
                        editRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ images: [{ id: 'edit-image', filename: 'edit.png' }] }));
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
                            '--stream-mode',
                            'stream',
                            '--streaming-strategy',
                            'responses-sse',
                            '--partial-images',
                            '3',
                            '--force-request',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/agent/images/edit']
                    );
                    assert.match(editRequestBody, /name="stream_mode"\r?\n\r?\nstream/);
                    assert.match(editRequestBody, /name="streaming_strategy"\r?\n\r?\nresponses-sse/);
                    assert.match(editRequestBody, /name="partial_images"\r?\n\r?\n3/);
                    assert.match(editRequestBody, /name="force_request"\r?\n\r?\ntrue/);
                    assert.match(editRequestBody, /name="image_0"; filename="source\.png"/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('keeps the skill package free of machine-specific and shell-specific paths', () => {
        const forbiddenPatterns = [
            /\/Users\/[^`\\s)]+/,
            /\/Volumes\/[^`\\s)]+/,
            /\/home\/[^`\\s)]+/,
            /C:\\\\Users\\\\[^`\\s)]+/i,
            /\.\.\/\.\.\/\.\.\/src\//,
            /\.\.\/\.\.\/\.\.\/\.\.\/src\//,
            /```bash/,
            /(^|\n)[A-Z_][A-Z0-9_]*=.*\s+node\s/,
            /\\\r?\n\s+--/
        ];

        const matches = [];
        for (const filePath of listTextFiles(skillRoot)) {
            const content = readFileSync(filePath, 'utf8');
            for (const pattern of forbiddenPatterns) {
                if (pattern.test(content)) {
                    matches.push(filePath);
                    break;
                }
            }
        }

        assert.deepEqual(matches, []);
    });

    it('documents batch capacity and dimension guardrails for real Agent runs', () => {
        const readmeText = readFileSync(join(repoRoot, 'README.md'), 'utf8');
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');

        assert.match(readmeText, /npm run first-run/);
        assert.match(readmeText, /npm run first-run -- --json/);
        assert.match(readmeText, /\.env\.agent\.local\.example/);
        assert.match(readmeText, /--base-url http:\/\/localhost:4783/);
        assert.match(skillText, /npm run first-run/);
        assert.match(skillText, /-- --json/);
        assert.match(skillText, /--base-url <url>/);
        assert.match(skillText, /\.env\.agent\.local\.example/);
        assert.match(skillText, /page_sse_real_smoke_status/);
        assert.match(skillText, /responses_image_backend_real_smoke_status/);
        assert.match(skillText, /summary\.page_sse_real_smoke/);
        assert.match(skillText, /兼容聚合状态/);
        assert.match(skillText, /summary\.responses_page_sse_generate_smoke/);
        assert.match(skillText, /summary\.responses_agent_generate_smoke/);
        assert.match(skillText, /responses_agent_generate_1k/);
        assert.match(skillText, /request_mode_controls/);
        assert.match(skillText, /summary\.real_smoke_checks/);
        assert.match(apiReference, /npm run first-run/);
        assert.match(apiReference, /npm run first-run -- --json/);
        assert.match(apiReference, /--base-url <url>/);
        assert.match(apiReference, /\.env\.agent\.local\.example/);
        assert.match(apiReference, /page_sse_real_smoke_status/);
        assert.match(apiReference, /responses_image_backend_real_smoke_status/);
        assert.match(apiReference, /summary\.page_sse_real_smoke/);
        assert.match(apiReference, /兼容聚合状态/);
        assert.match(apiReference, /summary\.responses_page_sse_generate_smoke/);
        assert.match(apiReference, /summary\.responses_agent_generate_smoke/);
        assert.match(apiReference, /responses_agent_generate_1k/);
        assert.match(apiReference, /request_mode_controls/);
        assert.match(apiReference, /summary\.real_smoke_checks/);
        assert.match(skillText, /公开分享可直接打开 `direct_content_urls`，设置访问码时优先给用户 `share_urls`/);
        assert.match(apiReference, /公开分享可直接打开 `direct_content_urls`，设置访问码时优先给用户 `share_urls`/);
        assert.match(apiReference, /顶层 `shares`、`summary\.share_urls` 和 `summary\.direct_content_urls` 输出结果/);

        assert.match(skillText, /不要手动并行启动多个单张脚本/);
        assert.match(skillText, /capacity_feedback/);
        assert.match(skillText, /channelQueue\.capacityPerCredential/);
        assert.match(skillText, /输出格式固定为 Agent WebP 契约/);
        assert.match(skillText, /Agent edit 只是对照路径，不保证与页面 SSE 的像素尺寸完全一致/);
        assert.match(skillText, /复杂 UI、长提示词、高质量图生图遇到 5 分钟级超时/);
        assert.match(skillText, /Codex 会话日志会持久保存命令输出/);
        assert.match(skillText, /npm run env:summary/);
        assert.match(skillText, /verification_scope\.mode=local_planning_only/);
        assert.match(skillText, /--check-remote/);
        assert.match(skillText, /remote_contract_and_local_planning/);
        assert.match(skillText, /manifest_written=false/);
        assert.match(skillText, /Hugging Face Space Secrets 只能写入和列出名称/);

        assert.match(apiReference, /不要手动并行启动多个单张脚本来绕过 `capacity_feedback`/);
        assert.match(apiReference, /streamingBatch\.recommendedConcurrency/);
        assert.match(apiReference, /channelQueue\.capacityPerCredential/);
        assert.match(apiReference, /尺寸敏感任务必须使用生成\/编辑\/批量 `--dimension-check` 或下载后校验/);
        assert.match(apiReference, /编辑 `--dimension-check` 会读取响应 `b64_json` 或同 origin `content_url`/);
        assert.match(apiReference, /channel_capacity_queue_aborted/);
        assert.match(apiReference, /npm run env:summary/);
        assert.match(apiReference, /verification_scope\.mode=local_planning_only/);
        assert.match(apiReference, /--check-remote/);
        assert.match(apiReference, /remote_contract_and_local_planning/);
        assert.match(apiReference, /manifest_written=false/);
        assert.match(apiReference, /Hugging Face Space Secrets 只能写入和列出名称/);
        assert.match(apiReference, /这个失败表示上游已生成但本地验收未通过/);
        assert.match(apiReference, /`validation_failure_count>0` 而 `request_failure_count=0`/);
    });

    it('prints batch dry-run JSONL plans without contacting the service', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                [
                    JSON.stringify({
                        id: 'first item',
                        prompt: 'first prompt',
                        size: '1024x1024',
                        output_format: 'jpg',
                        output_compression: '80'
                    }),
                    JSON.stringify({
                        mode: 'edit',
                        id: 'edit item',
                        prompt: 'edit prompt',
                        image_paths: ['/tmp/source-a.png', '/tmp/source-b.png'],
                        mask_path: '/tmp/mask.png'
                    })
                ].join('\n')
            );

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath, '--ordered-prefix', 'demo']);

            assert.equal(result.status, 0);
            assert.equal(result.stderr.trim(), '');
            const body = JSON.parse(result.stdout);
            assert.equal(body.dry_run, true);
            assert.equal(body.billable, false);
            assert.equal(body.verification_scope.mode, 'local_planning_only');
            assert.equal(body.verification_scope.remote_capabilities_verified, false);
            assert.equal(body.verification_scope.runtime_capacity_verified, false);
            assert.equal(body.manifest_written, false);
            assert.equal(body.manifest_write_reason, 'dry_run');
            assert.equal(body.total, 2);
            assert.equal(body.concurrency, 1);
            assert.equal(body.guardrails.ordered_prefix, 'demo');
            assert.equal(body.guardrails.repeat_ordered_prefix_on_real_run, true);
            assert.equal(body.guardrails.dimension_check_recommended, true);
            assert.match(body.guardrails.dimension_check_reason, /--dimension-check/);
            assert.equal(body.tasks[0].endpoint, '/api/agent/image-requests');
            assert.equal(body.tasks[0].idempotency_key, 'demo-0001-first-item');
            assert.equal(body.tasks[0].request.model, 'gpt-image-2');
            assert.equal(body.tasks[0].request.output_format, 'jpeg');
            assert.equal(body.tasks[0].request.output_compression, 80);
            assert.equal(body.tasks[1].endpoint, '/api/images');
            assert.equal(body.tasks[1].routing.transport, 'page_sse');
            assert.equal(body.tasks[1].idempotency_key, 'demo-0002-edit-item');
            assert.deepEqual(body.tasks[1].request.image_fields, ['image_0', 'image_1']);
            assert.equal(body.tasks[1].request.mask, 'provided');
            assert.equal(body.tasks[1].request.output_format, 'webp');
            assert.equal(body.tasks[1].request.output_compression, 100);
            assert.equal('image_path' in body.tasks[1].request, false);
            assert.equal('image_paths' in body.tasks[1].request, false);
            assert.equal('mask_path' in body.tasks[1].request, false);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects batch concurrency with strict consecutive failure stopping', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-concurrency-stop-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'first', prompt: 'prompt' }));

            const result = runSkillScript('batch-images.mjs', [
                '--input',
                inputPath,
                '--concurrency',
                '2',
                '--max-consecutive-failures',
                '1'
            ]);

            assert.equal(result.status, 2);
            assert.match(result.stderr, /不能同时使用 --max-consecutive-failures/);
            assert.equal(result.stdout.trim(), '');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects batch Agent JSON requests outside the advertised partial image capability', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-partial-capability-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'too-many-partials',
                    prompt: 'prompt',
                    partial_images: 4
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
                                limits: {
                                    partial_images: { min: 1, max: 3 }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'generate should not be called' }));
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
                    assert.equal(body.results[0].status, 'failed');
                    assert.match(body.results[0].error, /partial_images 必须在当前 capabilities 允许的 1 到 3 之间/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('limits batch worker concurrency to runtime capacity feedback when requested concurrency is higher', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-capacity-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                [
                    JSON.stringify({ id: 'first', prompt: 'first prompt', idempotency_key: 'first-key' }),
                    JSON.stringify({ id: 'second', prompt: 'second prompt', idempotency_key: 'second-key' })
                ].join('\n')
            );

            let activeGenerateRequests = 0;
            let maxActiveGenerateRequests = 0;
            const requests = [];
            await withServer(
                async (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/runtime-capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                streamingBatch: { recommendedConcurrency: 1 },
                                channelQueue: {
                                    enabled: true,
                                    capacityPerCredential: 1,
                                    maxWaitMs: 420000,
                                    maxSize: 50,
                                    active: 0,
                                    queued: 0
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        activeGenerateRequests += 1;
                        maxActiveGenerateRequests = Math.max(maxActiveGenerateRequests, activeGenerateRequests);
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        activeGenerateRequests -= 1;
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                images: [
                                    {
                                        id: request.headers['idempotency-key'],
                                        filename: `${request.headers['idempotency-key']}.png`,
                                        b64_json: fakePngBase64(2, 1)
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
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--concurrency', '2'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.requested_concurrency, 2);
                    assert.equal(body.effective_concurrency, 1);
                    assert.equal(body.capacity_feedback.adjusted, true);
                    assert.equal(body.capacity_feedback.recommended_concurrency, 1);
                    assert.equal(body.capacity_feedback.channel_queue.enabled, true);
                    assert.equal(maxActiveGenerateRequests, 1);
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        [
                            'GET /api/runtime-capabilities',
                            'GET /api/agent/capabilities',
                            'POST /api/agent/image-requests',
                            'POST /api/agent/image-requests'
                        ]
                    );
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('keeps completed edit images in the failure output when the page SSE stream breaks', async () => {
        // 编辑脚本走共享的 buildPageSseFailureOutput：部分成功后失败也要把
        // 已付费的图按成功同样的格式带出来（含 base64），否则字节随进程退出丢失。
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-partial-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                agent_streaming: { page_sse: { supported: true, endpoint: '/api/images' } },
                                agent_jobs: { supported: true, mode: 'job_polling' }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"edit.png","b64_json":"edit-base64","path":"/api/image/edit.png"}',
                                '',
                                'data: {"type":"error","error":"upstream died","partial_image_count":1,"images":[{"filename":"edit.png","path":"/api/image/edit.png","output_format":"png"}]}',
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
                            '--page-sse',
                            '--size',
                            '3072x2048',
                            '--quality',
                            'high',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stdout.trim(), '');
                    const body = JSON.parse(result.stderr);
                    assert.equal(body.error.code, 'page_sse_failed');
                    assert.equal(body.error.partial_images.length, 1);
                    assert.equal(body.error.partial_images[0].filename, 'edit.png');
                    assert.equal(body.error.partial_images[0].b64_json, 'edit-base64');
                    // 失败输出缺 output_format 时按编辑默认格式（webp）标注，不能写成 png。
                    assert.equal(body.error.partial_images[0].output_format, 'webp');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('routes high-resolution batch edit tasks through page SSE', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-page-sse-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    mode: 'edit',
                    id: 'edit-large',
                    prompt: 'edit prompt',
                    image_path: imagePath,
                    size: '3072x2048',
                    idempotency_key: 'batch-edit-page-sse-key'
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
                                agent_streaming: {
                                    page_sse: { supported: true, endpoint: '/api/images' }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        pageSseRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"batch-edit.png","path":"/generated/batch-edit.png"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"batch-edit.png","path":"/generated/batch-edit.png"}]}',
                                '',
                                ''
                            ].join('\n')
                        );
                        return;
                    }
                    if (request.url === '/api/agent/images/edit') {
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'unexpected Agent edit call' }));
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
                    assert.equal(body.results[0].routing.transport, 'page_sse');
                    assert.equal(body.results[0].routing.strength, 'default');
                    assert.equal(body.results[0].summary.ok, true);
                    assert.equal(body.results[0].summary.transport, 'page_sse');
                    assert.equal(body.results[0].summary.endpoint, '/api/images');
                    assert.equal(typeof body.results[0].summary.elapsed_ms, 'number');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/images']
                    );
                    assert.match(pageSseRequestBody, /name="mode"\r?\n\r?\nedit/);
                    assert.match(pageSseRequestBody, /name="clientRequestId"\r?\n\r?\nbatch-edit-page-sse-key/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('revalidates size after applying a server-declared default model', async () => {
        let imageRequests = 0;
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities({ defaults: { model: 'gpt-image-1' } })));
                    return;
                }
                if (request.url === '/api/agent/image-requests') imageRequests += 1;
                response.writeHead(500, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'unexpected request' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--size', '2048x2048', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 2);
                assert.match(result.stderr, /gpt-image-1.*1024x1024/);
                assert.equal(imageRequests, 0);
            }
        );
    });

    it('keeps batch responsesModel routing on server orchestration when page SSE capability is unavailable', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-responses-model-no-sse-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'responses-no-page-sse',
                    prompt: 'prompt',
                    image_backend: 'responses-image-generation',
                    responsesModel: 'gpt-4.1-responses'
                })
            );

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
                                agent_jobs: { supported: true, mode: 'job_polling' }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        response.writeHead(202, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                job: {
                                    id: 'batch-no-page-sse-job',
                                    state: 'running',
                                    result_url: '/api/agent/jobs/batch-no-page-sse-job/result',
                                    retry_after_seconds: 1
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/jobs/batch-no-page-sse-job/result') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                request_id: 'batch-no-page-sse-job',
                                idempotency_key: 'responses-no-page-sse',
                                cached: false,
                                images: [
                                    {
                                        id: 'batch-no-page-sse-artifact',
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
                                    channel_request_mode: 'images-non-stream',
                                    channel_request_mode_fallback_applied: false,
                                    route_decision: {
                                        requested_backend: 'responses-image-generation',
                                        preferred_channel_request_mode: 'images-non-stream',
                                        selected_channel_request_mode: 'images-non-stream',
                                        fallback_applied: false,
                                        selected_channel_id: 'images-channel',
                                        upstream_host: 'upstream.example.test'
                                    }
                                },
                                timing: { server_elapsed_ms: 987 }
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
                    assert.equal(body.results[0].ok, true);
                    assert.deepEqual(body.results[0].routing, {
                        strength: 'default',
                        transport: 'server_orchestrated',
                        endpoint: '/api/agent/image-requests',
                        route_mode: 'job',
                        result_mode: 'job_polling',
                        reason: 'Batch generate tasks submit intent to the server orchestration endpoint; the service owns internal route selection.'
                    });
                    assert.equal(body.results[0].summary.transport, 'agent_job_polling');
                    assert.equal(body.results[0].summary.channel_request_mode, 'images-non-stream');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        [
                            'GET /api/agent/capabilities',
                            'POST /api/agent/image-requests',
                            'GET /api/agent/jobs/batch-no-page-sse-job/result'
                        ]
                    );
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('re-fetches batch page SSE capabilities after a transient capabilities failure', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-page-sse-capability-retry-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    mode: 'edit',
                    id: 'edit-large-capability-retry',
                    prompt: 'edit prompt',
                    image_path: imagePath,
                    size: '3072x2048',
                    idempotency_key: 'capability-retry-key'
                })
            );

            let capabilitiesRequests = 0;
            const requests = [];
            await withServer(
                (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        capabilitiesRequests += 1;
                        if (capabilitiesRequests === 1) {
                            response.writeHead(503, { 'content-type': 'text/plain' });
                            response.end('capabilities maintenance');
                            return;
                        }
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
                                'data: {"type":"completed","filename":"retry-edit.png","path":"/generated/retry-edit.png","output_format":"png"}',
                                '',
                                'data: {"type":"done"}',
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
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath, '--max-attempts', '2'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'GET /api/agent/capabilities', 'POST /api/images']
                    );
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].attempt, 2);
                    assert.equal(body.results[0].root_idempotency_key, 'capability-retry-key');
                    assert.equal(body.results[0].response.images[0].filename, 'retry-edit.png');

                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines.length, 2);
                    assert.equal(manifestLines[0].status, 'failed');
                    assert.equal(manifestLines[0].idempotency_key, 'capability-retry-key');
                    assert.equal(manifestLines[1].status, 'succeeded');
                    assert.equal(manifestLines[1].idempotency_key, 'capability-retry-key-attempt-2');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('stops batch execution after max consecutive failures and leaves later tasks resumable', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-circuit-breaker-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(
                inputPath,
                [
                    JSON.stringify({ id: 'first-fail', prompt: 'first', idempotency_key: 'first-key' }),
                    JSON.stringify({ id: 'second-skip', prompt: 'second', idempotency_key: 'second-key' })
                ].join('\n')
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
                        response.end(JSON.stringify({ error: 'upstream failed' }));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        [
                            '--allow-billable',
                            '--input',
                            inputPath,
                            '--manifest',
                            manifestPath,
                            '--max-consecutive-failures',
                            '1'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(idempotencyKeys, ['first-key']);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.failed, 1);
                    assert.equal(body.results[0].status, 'failed');
                    assert.equal(body.results[1].status, 'skipped');
                    assert.equal(body.results[1].skipped_reason, 'max_consecutive_failures');
                    assert.equal(body.results[1].billable, false);
                    assert.equal(body.failure_summary.count, 1);

                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines.length, 2);
                    assert.equal(manifestLines[0].status, 'failed');
                    assert.equal(manifestLines[1].status, 'skipped');
                    assert.equal(manifestLines[1].skipped_reason, 'max_consecutive_failures');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('fails batch dimension-check mismatches and invalid size parameters', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const invalidInputPath = join(tempRoot, 'invalid.jsonl');
            writeFileSync(invalidInputPath, JSON.stringify({ id: 'bad-size', prompt: 'prompt', size: 'wide' }));
            const invalidResult = runSkillScript('batch-images.mjs', ['--input', invalidInputPath]);
            assert.equal(invalidResult.status, 2);
            assert.match(invalidResult.stderr, /bad-size\.size 必须是 auto 或 WIDTHxHEIGHT/);
            assert.equal(invalidResult.stdout.trim(), '');

            const nonPositiveInputPath = join(tempRoot, 'non-positive.jsonl');
            writeFileSync(
                nonPositiveInputPath,
                JSON.stringify({ id: 'non-positive-size', prompt: 'prompt', size: '0x3840' })
            );
            const nonPositiveResult = runSkillScript('batch-images.mjs', ['--input', nonPositiveInputPath]);
            assert.equal(nonPositiveResult.status, 2);
            assert.match(nonPositiveResult.stderr, /non-positive-size\.size 的宽度和高度必须是正数/);
            assert.equal(nonPositiveResult.stdout.trim(), '');

            const invalidModelInputPath = join(tempRoot, 'invalid-model.jsonl');
            writeFileSync(
                invalidModelInputPath,
                JSON.stringify({
                    id: 'invalid-model',
                    prompt: 'prompt',
                    model: 'bad-model',
                    size: 'wide'
                })
            );
            const invalidModelResult = runSkillScript('batch-images.mjs', ['--input', invalidModelInputPath]);
            assert.equal(invalidModelResult.status, 2);
            assert.match(invalidModelResult.stderr, /invalid-model\.size 必须是 auto 或 WIDTHxHEIGHT/);
            assert.equal(invalidModelResult.stdout.trim(), '');

            const customModelInputPath = join(tempRoot, 'custom-model.jsonl');
            writeFileSync(
                customModelInputPath,
                JSON.stringify({ id: 'custom-model', prompt: 'prompt', model: 'bad-model', size: '2048x2048' })
            );
            const customModelResult = runSkillScript('batch-images.mjs', ['--input', customModelInputPath]);
            assert.equal(customModelResult.status, 0);
            assert.match(customModelResult.stdout, /bad-model/);

            const pngCompressionInputPath = join(tempRoot, 'png-compression.jsonl');
            writeFileSync(
                pngCompressionInputPath,
                JSON.stringify({
                    id: 'png-compression',
                    prompt: 'prompt',
                    output_format: 'png',
                    output_compression: 80
                })
            );
            const pngCompressionResult = runSkillScript('batch-images.mjs', ['--input', pngCompressionInputPath]);
            assert.equal(pngCompressionResult.status, 0);
            assert.equal(pngCompressionResult.stderr.trim(), '');
            const pngCompressionBody = JSON.parse(pngCompressionResult.stdout);
            assert.equal(pngCompressionBody.tasks[0].request.normalizations.output_compression_ignored_for_png, true);
            assert.equal(pngCompressionBody.tasks[0].request.output_compression, undefined);

            const conflictingFormatInputPath = join(tempRoot, 'conflicting-format.jsonl');
            writeFileSync(
                conflictingFormatInputPath,
                JSON.stringify({
                    id: 'conflicting-format',
                    prompt: 'prompt',
                    output_format: 'png',
                    format: 'webp'
                })
            );
            const conflictingFormatResult = runSkillScript('batch-images.mjs', ['--input', conflictingFormatInputPath]);
            assert.equal(conflictingFormatResult.status, 2);
            assert.match(conflictingFormatResult.stderr, /conflicting-format\.output_format 与 format 不能同时设置/);
            assert.equal(conflictingFormatResult.stdout.trim(), '');

            const editFormatInputPath = join(tempRoot, 'edit-format.jsonl');
            writeFileSync(
                editFormatInputPath,
                JSON.stringify({
                    id: 'edit-format',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    size: '1024x1024',
                    output_format: 'jpeg'
                })
            );
            const editFormatResult = runSkillScript('batch-images.mjs', ['--input', editFormatInputPath]);
            assert.equal(editFormatResult.status, 0);
            assert.equal(editFormatResult.stderr.trim(), '');
            const editFormatBody = JSON.parse(editFormatResult.stdout);
            assert.equal(editFormatBody.tasks[0].routing.transport, 'page_sse');
            assert.match(editFormatBody.tasks[0].routing.reason, /GPT2Image-compatible edit options/);
            assert.equal(editFormatBody.tasks[0].request.output_format, 'jpeg');

            const editBackendInputPath = join(tempRoot, 'edit-backend.jsonl');
            writeFileSync(
                editBackendInputPath,
                JSON.stringify({
                    id: 'edit-backend',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    image_backend: 'responses-image-generation'
                })
            );
            const editBackendResult = runSkillScript('batch-images.mjs', ['--input', editBackendInputPath]);
            assert.equal(editBackendResult.status, 0);
            assert.equal(editBackendResult.stderr.trim(), '');
            const editBackendBody = JSON.parse(editBackendResult.stdout);
            assert.equal(editBackendBody.tasks[0].routing.transport, 'page_sse');
            assert.equal(editBackendBody.tasks[0].request.image_backend, 'responses-image-generation');

            const editBackgroundInputPath = join(tempRoot, 'edit-background.jsonl');
            writeFileSync(
                editBackgroundInputPath,
                JSON.stringify({
                    id: 'edit-background',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    background: 'opaque'
                })
            );
            const editBackgroundResult = runSkillScript('batch-images.mjs', ['--input', editBackgroundInputPath]);
            assert.equal(editBackgroundResult.status, 2);
            assert.match(editBackgroundResult.stderr, /edit-background\.background 仅适用于 generate 任务/);
            assert.equal(editBackgroundResult.stdout.trim(), '');

            const editResponsesModelInputPath = join(tempRoot, 'edit-responses-model.jsonl');
            writeFileSync(
                editResponsesModelInputPath,
                JSON.stringify({
                    id: 'edit-responses-model',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    responsesModel: 'gpt-4.1'
                })
            );
            const editResponsesModelResult = runSkillScript('batch-images.mjs', [
                '--input',
                editResponsesModelInputPath
            ]);
            assert.equal(editResponsesModelResult.status, 2);
            assert.match(
                editResponsesModelResult.stderr,
                /edit-responses-model\.responsesModel 必须同时设置 image_backend=responses-image-generation/
            );
            assert.equal(editResponsesModelResult.stdout.trim(), '');

            const generateImagePathInputPath = join(tempRoot, 'generate-image-path.jsonl');
            writeFileSync(
                generateImagePathInputPath,
                JSON.stringify({
                    id: 'generate-image-path',
                    mode: 'generate',
                    prompt: 'prompt',
                    image_path: 'source.png'
                })
            );
            const generateImagePathResult = runSkillScript('batch-images.mjs', ['--input', generateImagePathInputPath]);
            assert.equal(generateImagePathResult.status, 2);
            assert.match(generateImagePathResult.stderr, /generate-image-path\.image_path 仅适用于 edit 任务/);
            assert.equal(generateImagePathResult.stdout.trim(), '');

            const camelCaseBackendInputPath = join(tempRoot, 'camel-case-backend.jsonl');
            writeFileSync(
                camelCaseBackendInputPath,
                JSON.stringify({
                    id: 'camel-case-backend',
                    prompt: 'prompt',
                    imageBackend: 'responses'
                })
            );
            const camelCaseBackendResult = runSkillScript('batch-images.mjs', ['--input', camelCaseBackendInputPath]);
            assert.equal(camelCaseBackendResult.status, 2);
            assert.match(camelCaseBackendResult.stderr, /camel-case-backend\.imageBackend 不是支持的 batch JSONL 字段/);
            assert.equal(camelCaseBackendResult.stdout.trim(), '');

            const formFieldStreamingInputPath = join(tempRoot, 'form-field-streaming.jsonl');
            writeFileSync(
                formFieldStreamingInputPath,
                JSON.stringify({
                    id: 'form-field-streaming',
                    prompt: 'prompt',
                    image_backend: 'responses-image-generation',
                    image_streaming_strategy: 'responses-sse'
                })
            );
            const formFieldStreamingResult = runSkillScript('batch-images.mjs', [
                '--input',
                formFieldStreamingInputPath
            ]);
            assert.equal(formFieldStreamingResult.status, 2);
            assert.match(
                formFieldStreamingResult.stderr,
                /form-field-streaming\.image_streaming_strategy 不是支持的 batch JSONL 字段/
            );
            assert.equal(formFieldStreamingResult.stdout.trim(), '');

            const camelCaseResponseModeInputPath = join(tempRoot, 'camel-case-response-mode.jsonl');
            writeFileSync(
                camelCaseResponseModeInputPath,
                JSON.stringify({
                    id: 'camel-case-response-mode',
                    prompt: 'prompt',
                    responseMode: 'both'
                })
            );
            const camelCaseResponseModeResult = runSkillScript('batch-images.mjs', [
                '--input',
                camelCaseResponseModeInputPath
            ]);
            assert.equal(camelCaseResponseModeResult.status, 2);
            assert.match(
                camelCaseResponseModeResult.stderr,
                /camel-case-response-mode\.responseMode 不是支持的 batch JSONL 字段/
            );
            assert.equal(camelCaseResponseModeResult.stdout.trim(), '');

            const numericImagePathInputPath = join(tempRoot, 'numeric-image-path.jsonl');
            writeFileSync(
                numericImagePathInputPath,
                JSON.stringify({
                    id: 'numeric-image-path',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 123
                })
            );
            const numericImagePathResult = runSkillScript('batch-images.mjs', ['--input', numericImagePathInputPath]);
            assert.equal(numericImagePathResult.status, 2);
            assert.match(numericImagePathResult.stderr, /numeric-image-path\.image_path 必须是非空字符串/);
            assert.equal(numericImagePathResult.stdout.trim(), '');

            const emptyImagePathsInputPath = join(tempRoot, 'empty-image-paths.jsonl');
            writeFileSync(
                emptyImagePathsInputPath,
                JSON.stringify({
                    id: 'empty-image-paths',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_paths: []
                })
            );
            const emptyImagePathsResult = runSkillScript('batch-images.mjs', ['--input', emptyImagePathsInputPath]);
            assert.equal(emptyImagePathsResult.status, 2);
            assert.match(emptyImagePathsResult.stderr, /empty-image-paths\.image_paths 必须是非空字符串数组/);
            assert.equal(emptyImagePathsResult.stdout.trim(), '');

            const invalidImagePathsInputPath = join(tempRoot, 'invalid-image-paths.jsonl');
            writeFileSync(
                invalidImagePathsInputPath,
                JSON.stringify({
                    id: 'invalid-image-paths',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_paths: ['source.png', 123]
                })
            );
            const invalidImagePathsResult = runSkillScript('batch-images.mjs', ['--input', invalidImagePathsInputPath]);
            assert.equal(invalidImagePathsResult.status, 2);
            assert.match(invalidImagePathsResult.stderr, /invalid-image-paths\.image_paths\[1\] 必须是非空字符串/);
            assert.equal(invalidImagePathsResult.stdout.trim(), '');

            const conflictingImagePathsInputPath = join(tempRoot, 'conflicting-image-paths.jsonl');
            writeFileSync(
                conflictingImagePathsInputPath,
                JSON.stringify({
                    id: 'conflicting-image-paths',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    image_paths: ['source-a.png']
                })
            );
            const conflictingImagePathsResult = runSkillScript('batch-images.mjs', [
                '--input',
                conflictingImagePathsInputPath
            ]);
            assert.equal(conflictingImagePathsResult.status, 2);
            assert.match(
                conflictingImagePathsResult.stderr,
                /conflicting-image-paths\.image_path 与 image_paths 不能同时设置/
            );
            assert.equal(conflictingImagePathsResult.stdout.trim(), '');

            const invalidMaskInputPath = join(tempRoot, 'invalid-mask.jsonl');
            writeFileSync(
                invalidMaskInputPath,
                JSON.stringify({
                    id: 'invalid-mask',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    mask_path: {}
                })
            );
            const invalidMaskResult = runSkillScript('batch-images.mjs', ['--input', invalidMaskInputPath]);
            assert.equal(invalidMaskResult.status, 2);
            assert.match(invalidMaskResult.stderr, /invalid-mask\.mask_path 必须是非空字符串/);
            assert.equal(invalidMaskResult.stdout.trim(), '');

            const transparentInputPath = join(tempRoot, 'transparent.jsonl');
            writeFileSync(
                transparentInputPath,
                JSON.stringify({
                    id: 'transparent-background',
                    prompt: 'prompt',
                    background: 'transparent'
                })
            );
            const transparentResult = runSkillScript('batch-images.mjs', ['--input', transparentInputPath]);
            assert.equal(transparentResult.status, 0);
            assert.equal(transparentResult.stderr.trim(), '');
            const transparentBody = JSON.parse(transparentResult.stdout);
            assert.equal(transparentBody.tasks[0].request.background, 'transparent');

            const stringPageSseInputPath = join(tempRoot, 'string-page-sse.jsonl');
            writeFileSync(
                stringPageSseInputPath,
                JSON.stringify({
                    id: 'string-page-sse',
                    prompt: 'prompt',
                    page_sse: 'true'
                })
            );
            const stringPageSseResult = runSkillScript('batch-images.mjs', ['--input', stringPageSseInputPath]);
            assert.equal(stringPageSseResult.status, 2);
            assert.match(stringPageSseResult.stderr, /string-page-sse\.page_sse 必须是布尔值/);
            assert.equal(stringPageSseResult.stdout.trim(), '');

            const stringComplexUiInputPath = join(tempRoot, 'string-complex-ui.jsonl');
            writeFileSync(
                stringComplexUiInputPath,
                JSON.stringify({
                    id: 'string-complex-ui',
                    prompt: 'prompt',
                    complex_ui: 'true'
                })
            );
            const stringComplexUiResult = runSkillScript('batch-images.mjs', ['--input', stringComplexUiInputPath]);
            assert.equal(stringComplexUiResult.status, 2);
            assert.match(stringComplexUiResult.stderr, /string-complex-ui\.complex_ui 必须是布尔值/);
            assert.equal(stringComplexUiResult.stdout.trim(), '');

            const numericResumeInputPath = join(tempRoot, 'numeric-resume.jsonl');
            writeFileSync(
                numericResumeInputPath,
                JSON.stringify({
                    id: 'numeric-resume',
                    prompt: 'prompt',
                    resume_or_recover: 1
                })
            );
            const numericResumeResult = runSkillScript('batch-images.mjs', ['--input', numericResumeInputPath]);
            assert.equal(numericResumeResult.status, 2);
            assert.match(numericResumeResult.stderr, /numeric-resume\.resume_or_recover 必须是布尔值/);
            assert.equal(numericResumeResult.stdout.trim(), '');

            const unsupportedTransportInputPath = join(tempRoot, 'unsupported-transport.jsonl');
            writeFileSync(
                unsupportedTransportInputPath,
                JSON.stringify({
                    id: 'unsupported-transport',
                    prompt: 'prompt',
                    transport: 'unsupported'
                })
            );
            const unsupportedTransportResult = runSkillScript('batch-images.mjs', [
                '--input',
                unsupportedTransportInputPath
            ]);
            assert.equal(unsupportedTransportResult.status, 2);
            assert.match(
                unsupportedTransportResult.stderr,
                /unsupported-transport\.transport 必须是 page_sse 或 agent_json/
            );
            assert.equal(unsupportedTransportResult.stdout.trim(), '');

            const generateAgentTransportInputPath = join(tempRoot, 'generate-agent-transport.jsonl');
            writeFileSync(
                generateAgentTransportInputPath,
                JSON.stringify({
                    id: 'generate-agent-transport',
                    prompt: 'prompt',
                    transport: 'agent_json'
                })
            );
            const generateAgentTransportResult = runSkillScript('batch-images.mjs', [
                '--input',
                generateAgentTransportInputPath
            ]);
            assert.equal(generateAgentTransportResult.status, 2);
            assert.match(
                generateAgentTransportResult.stderr,
                /generate-agent-transport\.transport=agent_json 仅适用于 edit 任务/
            );
            assert.equal(generateAgentTransportResult.stdout.trim(), '');

            const agentEditTransportInputPath = join(tempRoot, 'agent-edit-transport.jsonl');
            writeFileSync(
                agentEditTransportInputPath,
                JSON.stringify({
                    id: 'agent-edit-transport',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_paths: ['/tmp/source-a.png', '/tmp/source-b.png'],
                    force_request: true,
                    transport: 'agent_json'
                })
            );
            const agentEditTransportResult = runSkillScript('batch-images.mjs', [
                '--input',
                agentEditTransportInputPath
            ]);
            assert.equal(agentEditTransportResult.status, 0);
            assert.equal(agentEditTransportResult.stderr.trim(), '');
            const agentEditTransportBody = JSON.parse(agentEditTransportResult.stdout);
            assert.equal(agentEditTransportBody.tasks[0].endpoint, '/api/agent/images/edit');
            assert.equal(agentEditTransportBody.tasks[0].routing.transport, 'agent_json');
            assert.deepEqual(agentEditTransportBody.tasks[0].request.image_fields, ['image_0', 'image_1']);
            assert.equal(agentEditTransportBody.tasks[0].request.force_request, true);

            const agentEditNonStreamInputPath = join(tempRoot, 'agent-edit-non-stream.jsonl');
            writeFileSync(
                agentEditNonStreamInputPath,
                JSON.stringify({
                    id: 'agent-edit-non-stream',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: '/tmp/source.png',
                    stream_mode: 'non_stream',
                    streaming_strategy: 'off',
                    transport: 'agent_json'
                })
            );
            const agentEditNonStreamResult = runSkillScript('batch-images.mjs', [
                '--input',
                agentEditNonStreamInputPath
            ]);
            assert.equal(agentEditNonStreamResult.status, 0);
            assert.equal(agentEditNonStreamResult.stderr.trim(), '');
            const agentEditNonStreamBody = JSON.parse(agentEditNonStreamResult.stdout);
            assert.equal(agentEditNonStreamBody.tasks[0].routing.transport, 'agent_json');
            assert.equal(agentEditNonStreamBody.tasks[0].request.stream_mode, 'non_stream');
            assert.equal(agentEditNonStreamBody.tasks[0].request.streaming_strategy, 'off');

            const agentEditPageSseConflictInputPath = join(tempRoot, 'agent-edit-page-sse-conflict.jsonl');
            writeFileSync(
                agentEditPageSseConflictInputPath,
                JSON.stringify({
                    id: 'agent-edit-page-sse-conflict',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: '/tmp/source.png',
                    page_sse: true,
                    transport: 'agent_json'
                })
            );
            const agentEditPageSseConflictResult = runSkillScript('batch-images.mjs', [
                '--input',
                agentEditPageSseConflictInputPath
            ]);
            assert.equal(agentEditPageSseConflictResult.status, 2);
            assert.match(
                agentEditPageSseConflictResult.stderr,
                /agent-edit-page-sse-conflict\.transport=agent_json 不能同时设置 page_sse=true/
            );
            assert.equal(agentEditPageSseConflictResult.stdout.trim(), '');

            const agentEditPageFieldInputPath = join(tempRoot, 'agent-edit-page-field.jsonl');
            writeFileSync(
                agentEditPageFieldInputPath,
                JSON.stringify({
                    id: 'agent-edit-page-field',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: '/tmp/source.png',
                    output_format: 'png',
                    transport: 'agent_json'
                })
            );
            const agentEditPageFieldResult = runSkillScript('batch-images.mjs', [
                '--input',
                agentEditPageFieldInputPath
            ]);
            assert.equal(agentEditPageFieldResult.status, 2);
            assert.match(
                agentEditPageFieldResult.stderr,
                /agent-edit-page-field\.transport=agent_json 不支持页面 SSE 高级字段：output_format/
            );
            assert.equal(agentEditPageFieldResult.stdout.trim(), '');

            const responsesModelNonStreamInputPath = join(tempRoot, 'responses-model-non-stream.jsonl');
            writeFileSync(
                responsesModelNonStreamInputPath,
                JSON.stringify({
                    id: 'responses-model-non-stream',
                    prompt: 'prompt',
                    image_backend: 'responses-image-generation',
                    responsesModel: 'gpt-4.1',
                    stream_mode: 'non_stream'
                })
            );
            const responsesModelNonStreamResult = runSkillScript('batch-images.mjs', [
                '--input',
                responsesModelNonStreamInputPath
            ]);
            assert.equal(responsesModelNonStreamResult.status, 0);
            assert.equal(responsesModelNonStreamResult.stderr.trim(), '');
            const responsesModelNonStreamBody = JSON.parse(responsesModelNonStreamResult.stdout);
            assert.equal(responsesModelNonStreamBody.tasks[0].routing.transport, 'server_orchestrated');
            assert.equal(responsesModelNonStreamBody.tasks[0].routing.endpoint, '/api/agent/image-requests');
            assert.equal(responsesModelNonStreamBody.tasks[0].request.responsesModel, 'gpt-4.1');
            assert.equal(responsesModelNonStreamBody.tasks[0].request.stream_mode, 'non_stream');

            const responsesModelWithoutBackendInputPath = join(tempRoot, 'responses-model-without-backend.jsonl');
            writeFileSync(
                responsesModelWithoutBackendInputPath,
                JSON.stringify({
                    id: 'responses-model-without-backend',
                    prompt: 'prompt',
                    responsesModel: 'gpt-4.1'
                })
            );
            const responsesModelWithoutBackendResult = runSkillScript('batch-images.mjs', [
                '--input',
                responsesModelWithoutBackendInputPath
            ]);
            assert.equal(responsesModelWithoutBackendResult.status, 2);
            assert.match(
                responsesModelWithoutBackendResult.stderr,
                /responses-model-without-backend\.responsesModel 必须同时设置 image_backend=responses-image-generation/
            );
            assert.equal(responsesModelWithoutBackendResult.stdout.trim(), '');

            const responsesModelImagesBackendInputPath = join(tempRoot, 'responses-model-images-backend.jsonl');
            writeFileSync(
                responsesModelImagesBackendInputPath,
                JSON.stringify({
                    id: 'responses-model-images-backend',
                    prompt: 'prompt',
                    image_backend: 'images-api',
                    responsesModel: 'gpt-4.1'
                })
            );
            const responsesModelImagesBackendResult = runSkillScript('batch-images.mjs', [
                '--input',
                responsesModelImagesBackendInputPath
            ]);
            assert.equal(responsesModelImagesBackendResult.status, 2);
            assert.match(
                responsesModelImagesBackendResult.stderr,
                /responses-model-images-backend\.responsesModel 仅适用于 image_backend=responses-image-generation/
            );
            assert.equal(responsesModelImagesBackendResult.stdout.trim(), '');

            const mismatchInputPath = join(tempRoot, 'mismatch.jsonl');
            writeFileSync(mismatchInputPath, JSON.stringify({ id: 'dim-bad', prompt: 'prompt', size: '1024x1024' }));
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
                                execution: {
                                    transport: 'agent_job_polling',
                                    endpoint: '/api/agent/image-requests',
                                    route_mode: 'job',
                                    channel_request_mode: 'images-non-stream',
                                    channel_request_mode_fallback_applied: true,
                                    route_decision: {
                                        requested_backend: 'images-api',
                                        preferred_channel_request_mode: 'images-sse',
                                        fallback_channel_request_mode: 'images-non-stream',
                                        selected_channel_request_mode: 'images-non-stream'
                                    },
                                    selected_channel_id: 'dimension-channel',
                                    upstream_host: 'dimension-upstream.example.test'
                                },
                                images: [
                                    { id: 'dim-image-bad', filename: 'dim-bad.png', b64_json: fakePngBase64(512, 512) },
                                    { id: 'dim-image-ok', filename: 'dim-ok.png', b64_json: fakePngBase64(1024, 1024) }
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
                        'batch-images.mjs',
                        ['--allow-billable', '--dimension-check', '--input', mismatchInputPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.ok, false);
                    assert.equal(body.results[0].error.code, 'dimension_check_failed');
                    assert.match(body.results[0].error.message, /尺寸校验失败/);
                    assert.deepEqual(body.results[0].error.expected_dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.results[0].error.actual_dimensions, { width: 512, height: 512 });
                    assert.equal(body.results[0].validation_failure_kind, 'generated_artifact_failed_dimension_check');
                    assert.equal(body.results[0].response.images[0].b64_json, undefined);
                    assert.equal(body.results[0].response.images[0].b64_json_length, fakePngBase64(512, 512).length);
                    assert.deepEqual(body.results[0].response.images[0].dimensions, { width: 512, height: 512 });
                    assert.equal(body.results[0].response.images[1].b64_json, undefined);
                    assert.equal(body.results[0].response.images[1].b64_json_length, fakePngBase64(1024, 1024).length);
                    assert.deepEqual(body.results[0].response.images[1].dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.results[0].summary.artifact_ids, ['dim-image-bad', 'dim-image-ok']);
                    assert.deepEqual(body.results[0].summary.image_dimensions, [
                        { width: 512, height: 512 },
                        { width: 1024, height: 1024 }
                    ]);
                    assert.deepEqual(body.results[0].summary.expected_dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.results[0].summary.actual_dimensions, { width: 512, height: 512 });
                    assert.equal(body.results[0].summary.dimension_check_failed, true);
                    assert.equal(body.results[0].summary.transport, 'agent_job_polling');
                    assert.equal(body.results[0].summary.endpoint, '/api/agent/image-requests');
                    assert.equal(body.results[0].summary.route_mode, 'job');
                    assert.equal(body.results[0].summary.channel_request_mode, 'images-non-stream');
                    assert.equal(body.results[0].summary.channel_request_mode_fallback_applied, true);
                    assert.deepEqual(body.results[0].summary.route_decision, {
                        requested_backend: 'images-api',
                        preferred_channel_request_mode: 'images-sse',
                        fallback_channel_request_mode: 'images-non-stream',
                        selected_channel_request_mode: 'images-non-stream'
                    });
                    assert.equal(body.results[0].summary.selected_channel_id, 'dimension-channel');
                    assert.equal(body.results[0].summary.upstream_host, 'dimension-upstream.example.test');
                    assert.equal(body.failure_summary.validation_failure_count, 1);
                    assert.equal(body.failure_summary.request_failure_count, 0);
                    assert.equal(
                        body.failure_summary.tasks[0].failure_kind,
                        'generated_artifact_failed_dimension_check'
                    );
                    assert.deepEqual(body.failure_summary.tasks[0].artifact_ids, ['dim-image-bad', 'dim-image-ok']);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('caps retry-after values before sleeping', () => {
        assert.equal(parseRetryAfterValue('5'), 5);
        assert.equal(parseRetryAfterValue('0'), 1);
        assert.equal(parseRetryAfterValue('999999999999999999999'), 60);
        assert.equal(parseRetryAfterValue('not-a-number', 7), 7);
    });

    it('creates artifact share links through the Agent share endpoint when requested', async () => {
        const requests = [];
        await withServer(
            async (request, response) => {
                requests.push({
                    method: request.method,
                    url: request.url,
                    authorization: request.headers.authorization
                });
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
                                id: 'job-share',
                                state: 'succeeded',
                                result_url: '/api/agent/jobs/job-share/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-share/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'request-share',
                            idempotency_key: 'share-key',
                            cached: false,
                            images: [
                                {
                                    id: 'artifact-share',
                                    content_url: '/api/agent/artifacts/artifact-share/content',
                                    metadata_url: '/api/agent/artifacts/artifact-share',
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
                if (request.url === '/api/agent/artifacts/artifact-share/share' && request.method === 'POST') {
                    assert.equal(request.headers.authorization, 'Bearer share-token');
                    assert.deepEqual(JSON.parse(await readRequestText(request)), {
                        expires_in_minutes: 60,
                        access_code: 'share-code'
                    });
                    response.writeHead(201, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            artifact_id: 'artifact-share',
                            token: '0123456789abcdef01234567',
                            share_url: `${serverOrigin(request)}/share/0123456789abcdef01234567`,
                            direct_content_url: `${serverOrigin(request)}/api/shares/0123456789abcdef01234567/content`,
                            expires_at: '2026-06-28T00:00:00.000Z',
                            access_code_required: true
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
                        '--share',
                        '--share-expires-minutes',
                        '60',
                        '--idempotency-key',
                        'share-key',
                        'prompt'
                    ],
                    {
                        GPT_IMAGE_PLAYGROUND_URL: baseUrl,
                        GPT_IMAGE_AGENT_TOKEN: 'share-token',
                        GPT_IMAGE_SHARE_ACCESS_CODE: 'share-code'
                    }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.shares.length, 1);
                assert.equal(body.shares[0].artifact_id, 'artifact-share');
                assert.equal(body.shares[0].access_code_required, true);
                assert.equal(body.summary.share_urls[0], `${baseUrl}/share/0123456789abcdef01234567`);
                assert.equal(
                    body.summary.direct_content_urls[0],
                    `${baseUrl}/api/shares/0123456789abcdef01234567/content`
                );
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/image-requests',
                        'GET /api/agent/jobs/job-share/result',
                        'POST /api/agent/artifacts/artifact-share/share'
                    ]
                );
            }
        );
    });

    it('treats blank share access code env as unset', async () => {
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
                                id: 'job-share-blank-access-code',
                                state: 'succeeded',
                                result_url: '/api/agent/jobs/job-share-blank-access-code/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-share-blank-access-code/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'request-share-blank-access-code',
                            idempotency_key: 'share-blank-access-code-key',
                            cached: false,
                            images: [
                                {
                                    id: 'artifact-share-blank-access-code',
                                    content_url: '/api/agent/artifacts/artifact-share-blank-access-code/content',
                                    metadata_url: '/api/agent/artifacts/artifact-share-blank-access-code',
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
                if (
                    request.url === '/api/agent/artifacts/artifact-share-blank-access-code/share' &&
                    request.method === 'POST'
                ) {
                    response.writeHead(201, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            artifact_id: 'artifact-share-blank-access-code',
                            token: '0123456789abcdef01234567',
                            share_url: '/share/0123456789abcdef01234567',
                            direct_content_url: '/api/shares/0123456789abcdef01234567/content',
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
                    ['--allow-billable', '--share', '--idempotency-key', 'share-blank-access-code-key', 'prompt'],
                    {
                        GPT_IMAGE_PLAYGROUND_URL: baseUrl,
                        GPT_IMAGE_AGENT_TOKEN: 'share-token',
                        GPT_IMAGE_SHARE_ACCESS_CODE: '   '
                    }
                );

                assert.equal(result.status, 0);
                const body = JSON.parse(result.stdout);
                assert.equal(body.shares[0].access_code_required, false);
                assert.equal(body.summary.share_urls[0], `${baseUrl}/share/0123456789abcdef01234567`);
            }
        );
    });

    it('reads Agent state diagnostics by request id and idempotency key without page feedback calls', async () => {
        const requests = [];
        await withServer(
            async (request, response) => {
                requests.push({
                    method: request.method,
                    url: request.url,
                    authorization: request.headers.authorization
                });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            endpoints: {
                                agent_request_diagnostics: '/api/agent/diagnostics/requests/{id}',
                                agent_request_diagnostics_lookup: '/api/agent/diagnostics/requests'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/diagnostics/requests/req_1') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            found: true,
                            diagnostics: {
                                request: {
                                    request_id: 'req_1',
                                    idempotency_key: 'idem_req_1',
                                    mode: 'generate',
                                    status: 'succeeded'
                                },
                                response: {
                                    image_count: 1,
                                    timing: { elapsed_ms: 61234, server_elapsed_ms: 61000 },
                                    execution: {
                                        transport: 'agent_json',
                                        endpoint: '/api/agent/images/generate',
                                        request_headers: {
                                            user_agent_effective: 'visual-journal/2.4.0',
                                            has_extra_headers: false
                                        }
                                    }
                                }
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/diagnostics/requests?idempotency_key=idem_2') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            found: true,
                            diagnostics: {
                                request: {
                                    request_id: 'req_2',
                                    idempotency_key: 'idem_2',
                                    mode: 'generate',
                                    status: 'failed'
                                },
                                error: {
                                    code: 'upstream_unavailable',
                                    retryable: true,
                                    diagnostics: {
                                        transport_error_kind: 'dns',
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
                    'diagnose-request.mjs',
                    ['--agent-request-id', 'req_1', '--idempotency-key', 'idem_2'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl, GPT_IMAGE_AGENT_TOKEN: 'diag-token' }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.billable, false);
                assert.equal(body.page_request_count, 0);
                assert.equal(body.request_count, 0);
                assert.equal(body.agent_request_count, 2);
                assert.deepEqual(body.requests, []);
                assert.equal(body.agent_requests[0].lookup.type, 'request_id');
                assert.equal(body.agent_requests[0].diagnostics.response.timing.elapsed_ms, 61234);
                assert.equal(
                    body.agent_requests[0].diagnostics.response.execution.request_headers.user_agent_effective,
                    'visual-journal/2.4.0'
                );
                assert.equal(body.agent_requests[1].lookup.type, 'idempotency_key');
                assert.equal(body.agent_requests[1].diagnostics.error.diagnostics.transport_error_kind, 'dns');
                assert.equal(
                    body.agent_requests[1].diagnostics.error.diagnostics.cooldown_target.request_mode,
                    'images-non-stream'
                );
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'GET /api/agent/diagnostics/requests/req_1',
                        'GET /api/agent/diagnostics/requests?idempotency_key=idem_2'
                    ]
                );
                assert.equal(requests[1].authorization, 'Bearer diag-token');
                assert.equal(requests[2].authorization, 'Bearer diag-token');
            }
        );
    });

    it('fails diagnostics when the diagnostics batch response violates the contract', async () => {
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
                    response.end(JSON.stringify({ targets: [{ type: 'page_request', id: 'web-diag' }] }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('diagnose-request.mjs', ['--client-request-id', 'web-diag'], {
                    GPT_IMAGE_PLAYGROUND_URL: baseUrl
                });

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                assert.match(result.stderr, /批量诊断响应缺少 diagnostics 数组/);
            }
        );
    });

    it('does not guess a channel health endpoint when capabilities do not declare support', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ endpoints: {} }));
                    return;
                }
                response.writeHead(500, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'unexpected request' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('diagnose-channel-health.mjs', ['--base-url', baseUrl]);

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                assert.match(result.stderr, /channel_health_diagnostics/);
            }
        );
    });
});
