import {
    readCapabilitiesImageTransportTimeoutMs,
    resolveAgentToken,
    resolveSameOriginUrl,
    validateAgentEditRequestAgainstCapabilities,
    validateAgentGenerateRequestAgainstCapabilities,
    agentGenerateCapabilities,
    skillRoot,
    localUpstreamProbeTimeoutMs,
    runSkillScript,
    buildIsolatedSkillScriptEnv,
    runSkillScriptAsync,
    createDeferred,
    waitWithTimeout,
    withServer,
    readRequestText,
    fakePngBuffer,
    fakePngBase64,
    validPngBuffer
} from './agent-skill-test-helpers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

describe('Agent skill script argument validation (1/4)', () => {
    it('resolves the client token from either supported environment variable', () => {
        assert.equal(resolveAgentToken({ GPT_IMAGE_AGENT_TOKEN: 'legacy', AGENT_API_TOKEN: 'server' }), 'legacy');
        assert.equal(resolveAgentToken({ AGENT_API_TOKEN: 'server' }), 'server');
        assert.equal(resolveAgentToken({}), '');
    });

    it('rejects cross-origin model-directory redirects without forwarding credentials', async () => {
        const received = [];
        await withServer(
            (request, response) => {
                received.push({ url: request.url, authorization: request.headers.authorization });
                response.writeHead(302, { location: 'https://attacker.example/api/agent/models' });
                response.end();
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('list-models.mjs', ['--json', '--base-url', baseUrl], {
                    GPT_IMAGE_AGENT_TOKEN: 'redirect-secret'
                });
                assert.equal(result.status, 1);
                assert.match(result.stderr, /拒绝跨源重定向/);
                assert.deepEqual(received, [{ url: '/api/agent/models', authorization: 'Bearer redirect-secret' }]);
            }
        );
    });

    it('enforces one-sided capability ranges when a legacy service omits one bound', () => {
        const capabilities = {
            limits: {
                generate_images: { min: 2 },
                edit_images: { max: 3 }
            }
        };

        assert.throws(
            () => validateAgentGenerateRequestAgainstCapabilities({ n: 1 }, capabilities),
            /不能小于当前 capabilities 允许的最小值 2/
        );
        assert.doesNotThrow(() => validateAgentGenerateRequestAgainstCapabilities({ n: 2 }, capabilities));
        assert.throws(
            () => validateAgentEditRequestAgainstCapabilities({ n: 4 }, capabilities),
            /不能大于当前 capabilities 允许的最大值 3/
        );
        assert.doesNotThrow(() => validateAgentEditRequestAgainstCapabilities({ n: 3 }, capabilities));
    });

    it('accepts --image as an edit image path alias', () => {
        const result = runSkillScript('edit-image.mjs', ['--image', '/tmp/source.png', 'prompt']);

        assert.equal(result.status, 0);
        assert.equal(result.stderr.trim(), '');
        const body = JSON.parse(result.stdout);
        assert.equal(body.request.image_path, '/tmp/source.png');
        assert.equal(body.request.prompt, 'prompt');
    });

    it('rejects malformed or non-positive image sizes before dry-run or network requests', () => {
        const generateResult = runSkillScript('generate-image.mjs', ['--size', '0x2048', 'prompt']);
        assert.equal(generateResult.status, 2);
        assert.match(generateResult.stderr, /--size 的宽度和高度必须是正数/);
        assert.equal(generateResult.stdout.trim(), '');

        const editResult = runSkillScript('edit-image.mjs', ['--size', '2048x0', '/tmp/source.png', 'prompt']);
        assert.equal(editResult.status, 2);
        assert.match(editResult.stderr, /--size 的宽度和高度必须是正数/);
        assert.equal(editResult.stdout.trim(), '');

        const probeResult = runSkillScript('probe-upstream-image.mjs', ['--size', 'invalid-size']);
        assert.equal(probeResult.status, 2);
        assert.match(probeResult.stderr, /--size 必须是 auto 或 WIDTHxHEIGHT/);
        assert.equal(probeResult.stdout.trim(), '');

        const legacyForceResult = runSkillScript('generate-image.mjs', [
            '--model',
            'gpt-image-1',
            '--force-request',
            '--size',
            '512x512',
            'prompt'
        ]);
        assert.equal(legacyForceResult.status, 2);
        assert.match(legacyForceResult.stderr, /请使用 auto、1024x1024、1536x1024 或 1024x1536/);
        assert.equal(legacyForceResult.stdout.trim(), '');
    });

    it('converts local images to webp by default', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-convert-'));
        try {
            const inputPath = join(tempRoot, 'source.png');
            writeFileSync(inputPath, validPngBuffer());

            const result = runSkillScript('convert-image-format.mjs', [inputPath]);

            assert.equal(result.status, 0);
            assert.equal(result.stderr.trim(), '');
            const body = JSON.parse(result.stdout);
            assert.equal(body.ok, true);
            assert.equal(body.output.format, 'webp');
            assert.equal(body.output.quality, 100);
            assert.match(body.output.path, /source\.webp$/);
            const output = readFileSync(body.output.path);
            assert.equal(output.toString('ascii', 0, 4), 'RIFF');
            assert.equal(output.toString('ascii', 8, 12), 'WEBP');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('inherits longer image transport timeout from capabilities by default', () => {
        assert.equal(
            readCapabilitiesImageTransportTimeoutMs({ image_transport: { upstream_timeout_ms: 900_000 } }, 420_000),
            900_000
        );
        assert.equal(
            readCapabilitiesImageTransportTimeoutMs({ image_transport: { upstream_timeout_ms: 300_000 } }, 420_000),
            420_000
        );
    });

    it('emits a non-billable upstream probe summary with stable request headers', async () => {
        let userAgent = '';
        await withServer(
            (request, response) => {
                userAgent = String(request.headers['user-agent'] || '');
                if (request.url === '/v1/models') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('probe-upstream-image.mjs', [
                    '--base-url',
                    `${baseUrl}/v1`,
                    '--timeout-ms',
                    localUpstreamProbeTimeoutMs
                ]);

                assert.equal(result.status, 0);
                const body = JSON.parse(result.stdout);
                assert.equal(body.ok, true);
                assert.equal(body.billable, false);
                assert.equal(body.models.model_count, 1);
                assert.equal(body.models.first_model_id, 'gpt-image-2');
                assert.equal(body.models.image_count, undefined);
                assert.equal(body.models.first_b64_length, undefined);
                assert.equal(body.summary.ok, true);
                assert.equal(body.summary.billable, false);
                assert.equal(body.summary.transport, 'upstream_probe');
                assert.equal(body.summary.endpoint.endsWith('/v1/models'), true);
                assert.equal(body.summary.request_headers.user_agent_effective, 'visual-journal/probe');
                assert.equal(body.summary.request_headers.has_extra_headers, false);
                assert.deepEqual(body.summary.request_headers.allowed_header_names, ['authorization', 'user-agent']);
                assert.deepEqual(body.summary.request_headers.configured_header_names, []);
                assert.equal(userAgent, 'visual-journal/probe');
            }
        );
    });

    it('redacts an API key echoed in an upstream probe error body', async () => {
        await withServer(
            (request, response) => {
                assert.equal(request.headers.authorization, 'Bearer echoed-probe-secret');
                response.writeHead(401, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        error: { message: 'invalid credential echoed-probe-secret' }
                    })
                );
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'probe-upstream-image.mjs',
                    ['--base-url', `${baseUrl}/v1`, '--timeout-ms', localUpstreamProbeTimeoutMs],
                    { GPT_IMAGE_UPSTREAM_API_KEY: 'echoed-probe-secret' }
                );

                assert.equal(result.status, 1);
                assert.doesNotMatch(result.stdout, /echoed-probe-secret/);
                assert.doesNotMatch(result.stderr, /echoed-probe-secret/);
            }
        );
    });

    it('treats data URL image results as consumable in upstream probe output', async () => {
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
                                    status: 'completed',
                                    url: 'data:image/png;base64,YmFzZTY0LWltYWdl'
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

                assert.equal(result.status, 0);
                const body = JSON.parse(result.stdout);
                const mode = body.request_modes.modes['responses-non-stream'];
                assert.deepEqual(body.request_modes.passed, ['responses-non-stream']);
                assert.equal(body.request_modes.suggested_channel_config, 'responses-non-stream');
                assert.equal(mode.ok, true);
                assert.equal(mode.has_inline_base64, true);
                assert.equal(mode.has_consumable_image, true);
                assert.equal(mode.has_remote_url_result, false);
            }
        );
    });

    it('does not read prompt files during default generate dry-run', () => {
        const result = runSkillScript('generate-image.mjs', ['--prompt-file', '/tmp/missing-agent-prompt.txt']);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.dry_run, true);
        assert.equal(body.billable, false);
        assert.equal(body.verification_scope.mode, 'local_planning_only');
        assert.equal(body.verification_scope.remote_capabilities_verified, false);
        assert.equal(body.verification_scope.runtime_capacity_verified, false);
        assert.equal(body.verification_scope.auth_verified, false);
        assert.equal(body.request.output_format, 'webp');
        assert.equal(body.request.output_compression, 100);
        assert.equal(result.stderr.trim(), '');
    });

    it('prints server orchestration guidance for high-resolution generate dry-runs', () => {
        const result = runSkillScript('generate-image.mjs', ['--size', '3072x2048', '--quality', 'high', 'prompt']);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.endpoint, 'http://localhost:4783/api/agent/image-requests');
        assert.equal(body.routing_guidance.recommended_endpoint, '/api/agent/image-requests');
        assert.equal(body.routing_guidance.transport, 'server_orchestrated');
        assert.equal(body.routing_guidance.result_mode, 'job_polling');
        assert.match(body.routing_guidance.reason, /服务端负责选择内部执行路径/);
        assert.equal(result.stderr.trim(), '');
    });

    it('can combine generate dry-run planning with non-billable remote checks', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify(
                            agentGenerateCapabilities({
                                supported: {
                                    request_modes: ['images-non-stream', 'images-sse']
                                },
                                agent_streaming: {
                                    page_sse: { supported: true, endpoint: '/api/images' }
                                },
                                defaults: {
                                    partial_images: 2,
                                    model: 'gpt-image-2-1k'
                                }
                            })
                        )
                    );
                    return;
                }
                if (request.url === '/api/runtime-capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            streamingBatch: { enabled: true, recommendedConcurrency: 2 },
                            channelRouting: { effectiveRequestModes: ['images-non-stream'] }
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
                    ['--check-remote', '--size', '1536x2288', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.verification_scope.mode, 'remote_contract_and_local_planning');
                assert.equal(body.verification_scope.remote_capabilities_verified, true);
                assert.equal(body.verification_scope.runtime_capacity_verified, true);
                assert.equal(body.verification_scope.auth_verified, true);
                assert.equal(body.verification_scope.billable_request_sent, false);
                assert.equal(body.request.model, 'gpt-image-2-1k');
                assert.equal(body.request.size, '1536x2288');
                assert.equal(body.verification_scope.remote_check.default_model, 'gpt-image-2-1k');
                assert.equal(body.verification_scope.remote_check.capabilities.default_model, 'gpt-image-2-1k');
                assert.deepEqual(body.verification_scope.remote_check.capabilities.request_modes, [
                    'images-non-stream',
                    'images-sse'
                ]);
                assert.deepEqual(body.verification_scope.remote_check.runtime.effective_request_modes, [
                    'images-non-stream'
                ]);
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'GET /api/runtime-capabilities']
                );
            }
        );
    });

    it('fails generate contract checks when the default orchestration contract is missing', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities({ orchestration: undefined })));
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(400, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            error: {
                                code: 'idempotency_key_required',
                                message: 'missing key',
                                retryable: false
                            }
                        })
                    );
                    return;
                }
                response.writeHead(500, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'unexpected contract probe' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('generate-image.mjs', ['--contract-check', 'contract check'], {
                    GPT_IMAGE_PLAYGROUND_URL: baseUrl
                });

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'orchestration_required');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/agent/images/generate']
                );
            }
        );
    });

    it('reports non-JSON page 4xx failures as non-billable request rejections', async () => {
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
                    response.writeHead(401, { 'content-type': 'text/plain' });
                    response.end('missing passwordHash');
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
                assert.equal(body.billable, false);
                assert.equal(body.error.code, 'page_sse_request_rejected');
                assert.equal(body.error.status, 401);
                assert.match(body.error.message, /missing passwordHash/);
                assert.equal(body.routing.fallback_mode, 'fix_request_before_retry');
            }
        );
    });

    it('fails page SSE output when the stream ends before the done event', async () => {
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
                            'data: {"type":"completed","filename":"image.png","b64_json":"final-base64","path":"/api/image/image.png","output_format":"png"}',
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
                assert.match(body.error.message, /缺少最终 done 事件/);
                assert.equal(body.error.diagnostics.partial_image_count, 0);
                assert.equal(body.error.diagnostics.completed_event_count, 1);
                assert.equal(body.error.diagnostics.done_received, false);
                assert.equal(body.error.diagnostics.final_image_count, 1);

                // 已完成的图片挂在错误上：技能调用方可以在失败时落盘，避免已付费结果丢失。
                assert.deepEqual(body.error.diagnostics.partial_image_filenames, ['image.png']);
                assert.equal(body.error.partial_images.length, 1);
                assert.equal(body.error.partial_images[0].filename, 'image.png');
                assert.equal(body.error.partial_images[0].b64_json, 'final-base64');
            }
        );
    });

    it('requires page access hash before calling page SSE when capabilities declare page auth', async () => {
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
                                    auth: {
                                        required: true,
                                        schemes: ['form-password-hash'],
                                        form_field: 'passwordHash'
                                    }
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
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'page_sse_auth_required');
                assert.match(body.error.message, /GPT_IMAGE_APP_PASSWORD_HASH/);
                assert.match(body.error.message, /\.env\.agent\.local/);
                assert.match(body.error.message, /GPT_IMAGE_AGENT_TOKEN/);
                assert.equal(body.summary.ok, false);
                assert.equal(body.summary.billable, false);
                assert.equal(body.summary.request_id, null);
                assert.equal(body.summary.idempotency_key.startsWith('agent-generate-'), true);
                assert.deepEqual(body.summary.artifact_ids, []);
                assert.deepEqual(body.summary.content_urls, []);
                assert.deepEqual(body.summary.absolute_content_urls, []);
                assert.equal(body.summary.route_mode, 'page_sse');
                assert.equal(body.summary.image_backend, null);
                assert.equal(body.summary.stream_mode, null);
                assert.equal(body.summary.streaming_strategy, null);
                assert.equal(body.summary.selected_channel_id, null);
                assert.equal(body.summary.upstream_host, null);
                assert.equal(body.summary.transport_error_kind, null);
                assert.equal(body.summary.retry_after_ms, null);
                assert.equal(body.summary.retry_after_seconds, null);
                assert.equal(body.summary.cooldown_until, null);
                assert.equal(body.summary.cooldown_target, null);
                assert.equal(body.summary.elapsed_source, 'client_script');
                assert.equal(typeof body.summary.elapsed_breakdown.client_script_ms, 'number');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities']
                );
            }
        );
    });

    it('replaces stale retry guidance when Agent diagnostics report a terminal failure', async () => {
        await withServer(
            (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ ok: true }));
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
                    response.end(
                        JSON.stringify({
                            error: { code: 'network_error', message: 'temporary failure', retryable: true }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/diagnostics/requests?idempotency_key=terminal-diag-key') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            found: true,
                            diagnostics: {
                                request: {
                                    request_id: 'req_terminal_diag',
                                    idempotency_key: 'terminal-diag-key',
                                    status: 'failed'
                                },
                                error: {
                                    code: 'upstream_failed',
                                    retryable: false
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
                        'terminal-diag-key',
                        '--size',
                        '1024x1024',
                        'prompt'
                    ],
                    {
                        GPT_IMAGE_AGENT_MAX_ATTEMPTS: '1',
                        GPT_IMAGE_PLAYGROUND_URL: baseUrl
                    }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.summary.request_id, 'req_terminal_diag');
                assert.equal(body.summary.retryable, false);
                assert.equal(body.summary.next_action, 'diagnose_then_new_idempotency_key');
                assert.equal(body.agent_failure_diagnostics.retryable, false);
            }
        );
    });

    it('passes response mode through to page SSE form-data requests', async () => {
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
                            'data: {"type":"done","client_request_id":"page-request-response-mode"}',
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
                    [
                        '--allow-billable',
                        '--page-sse',
                        '--size',
                        '3072x2048',
                        '--quality',
                        'high',
                        '--response-mode',
                        'base64',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                assert.match(pageRequestBody, /name="response_mode"\r?\n\r?\nbase64/);
            }
        );
    });

    it('keeps page SSE base64 in default path-mode output when no path is returned', async () => {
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
                            'data: {"type":"completed","filename":"image.png","b64_json":"indexeddb-base64","output_format":"png"}',
                            '',
                            'data: {"type":"done","client_request_id":"page-request-indexeddb"}',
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
                assert.equal(body.images[0].filename, 'image.png');
                assert.equal(body.images[0].b64_json, 'indexeddb-base64');
                assert.equal('absolute_path' in body.images[0], false);
                assert.equal(body.images[0].clientRequestId, 'page-request-indexeddb');
            }
        );
    });

    it('uses page SSE for billable small generate requests when --page-sse is explicit', async () => {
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
                    response.end(
                        [
                            'data: {"type":"completed","filename":"small-page.png","path":"/api/image/small-page.png","output_format":"png"}',
                            '',
                            'data: {"type":"done","client_request_id":"small-page-request","images":[{"filename":"small-page.png"}]}',
                            '',
                            ''
                        ].join('\n')
                    );
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'unexpected Agent JSON call' }));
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
                const body = JSON.parse(result.stdout);
                assert.equal(body.images[0].filename, 'small-page.png');
                assert.equal(body.images[0].absolute_path, `${baseUrl}/api/image/small-page.png`);
                assert.deepEqual(body.routing, {
                    transport: 'page_sse',
                    endpoint: '/api/images',
                    route_mode: 'page_sse',
                    fallback_endpoint: '/api/agent/image-requests',
                    fallback_mode: 'manual_after_diagnosis',
                    stream_mode: null,
                    streaming_strategy: null
                });
                assert.equal(body.summary.ok, true);
                assert.equal(body.summary.billable, true);
                assert.equal(body.summary.transport, 'page_sse');
                assert.equal(body.summary.endpoint, '/api/images');
                assert.equal(body.summary.route_mode, 'page_sse');
                assert.deepEqual(body.summary.content_urls, ['/api/image/small-page.png']);
                assert.deepEqual(body.summary.absolute_content_urls, [`${baseUrl}/api/image/small-page.png`]);
                assert.equal(typeof body.summary.elapsed_ms, 'number');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/images']
                );
            }
        );
    });

    it('passes generate response controls through explicit Agent and job diagnostic routes', async () => {
        const requests = [];
        let agentRequestBody = '';
        let jobRequestBody = '';
        await withServer(
            async (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities()));
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    agentRequestBody = await readRequestText(request);
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            images: [
                                {
                                    id: 'agent-artifact',
                                    filename: 'agent.webp',
                                    content_url: '/api/agent/artifacts/agent-artifact/content'
                                }
                            ]
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/images/generate') {
                    jobRequestBody = await readRequestText(request);
                    response.writeHead(202, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            job: {
                                id: 'job-diagnostic-1',
                                state: 'running',
                                result_url: '/api/agent/jobs/job-diagnostic-1/result',
                                retry_after_seconds: 1
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-diagnostic-1/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'job-diagnostic-1',
                            idempotency_key: 'job-diagnostic-key',
                            cached: false,
                            images: [
                                {
                                    id: 'job-artifact',
                                    filename: 'job.webp',
                                    content_url: '/api/agent/artifacts/job-artifact/content'
                                }
                            ],
                            execution: {
                                transport: 'agent_job_polling',
                                endpoint: '/api/agent/jobs/images/generate',
                                route_mode: 'job',
                                image_backend: 'responses-image-generation',
                                stream_mode: 'auto',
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
                        '--agent',
                        '--image-backend',
                        'responses',
                        '--responses-model',
                        'gpt-5.4-mini',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const agentBody = JSON.parse(agentRequestBody);
                assert.equal(agentBody.image_backend, 'responses');
                assert.equal(agentBody.responsesModel, 'gpt-5.4-mini');

                const jobResult = await runSkillScriptAsync(
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--job',
                        '--idempotency-key',
                        'job-diagnostic-key',
                        '--image-backend',
                        'responses',
                        '--responses-model',
                        'gpt-5.4-mini',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );
                assert.equal(jobResult.status, 0);
                assert.equal(jobResult.stderr.trim(), '');
                const jobBody = JSON.parse(jobRequestBody);
                assert.equal(jobBody.image_backend, 'responses');
                assert.equal(jobBody.responsesModel, 'gpt-5.4-mini');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/images/generate',
                        'GET /api/agent/capabilities',
                        'POST /api/agent/jobs/images/generate',
                        'GET /api/agent/jobs/job-diagnostic-1/result'
                    ]
                );
            }
        );
    });

    it('keeps dry-run size validation strict even when allow-billable is present', () => {
        const result = runSkillScript(
            'edit-image.mjs',
            ['--dry-run', '--allow-billable', '--size', '2048x2048', '/tmp/source.png', 'prompt'],
            { OPENAI_IMAGE_MODEL: 'gpt-image-1' }
        );

        assert.equal(result.status, 2);
        assert.equal(result.stdout.trim(), '');
        assert.match(result.stderr, /--size 对模型 gpt-image-1 无效/);
    });

    it('checks edit page SSE output dimensions from raw SSE image bytes before formatting', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-dim-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            const finalImageBase64 = fakePngBase64(1024, 1024);
            let imageRouteHits = 0;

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
                                `data: ${JSON.stringify({
                                    type: 'completed',
                                    filename: 'edit.png',
                                    b64_json: finalImageBase64,
                                    path: '/api/image/edit-ok.png'
                                })}`,
                                '',
                                'data: {"type":"done","images":[{"filename":"edit.png","path":"/api/image/edit-ok.png"}]}',
                                '',
                                ''
                            ].join('\n')
                        );
                        return;
                    }
                    if (request.url === '/api/image/edit-ok.png') {
                        imageRouteHits += 1;
                        response.writeHead(401, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'cookie required' }));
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
                            '--dimension-check',
                            '--page-sse',
                            '--size',
                            '1024x1024',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.equal(imageRouteHits, 0);
                    const body = JSON.parse(result.stdout);
                    assert.equal('b64_json' in body.images[0], false);
                    assert.equal(body.images[0].path, '/api/image/edit-ok.png');
                    assert.equal(body.images[0].absolute_path, `${baseUrl}/api/image/edit-ok.png`);
                    assert.deepEqual(body.images[0].dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.summary.actual_dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.summary.image_dimensions, [{ width: 1024, height: 1024 }]);
                    assert.equal(body.summary.transport, 'page_sse');
                    assert.equal(body.summary.endpoint, '/api/images');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('uses Agent edit for explicit high-resolution edit fallback requests', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-agent-fallback-'));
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
                        response.end(
                            JSON.stringify({
                                agent_streaming: {
                                    page_sse: { supported: true, endpoint: '/api/images' }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/images/edit') {
                        editRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ images: [{ id: 'edit-image', filename: 'edit.png' }] }));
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
                        'edit-image.mjs',
                        ['--allow-billable', '--agent', '--size', '3072x2048', imagePath, 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/agent/images/edit']
                    );
                    assert.match(editRequestBody, /name="size"\r?\n\r?\n3072x2048/);
                    assert.match(editRequestBody, /name="image_0"; filename="source\.png"/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('enriches failed Agent edit summaries with Agent state diagnostics', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-diagnostics-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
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
                    if (request.url === '/api/agent/images/edit') {
                        await readRequestText(request);
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                error: { code: 'unexpected_error', message: 'edit failed', retryable: false }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/diagnostics/requests?idempotency_key=diag-edit-key') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                found: true,
                                diagnostics: {
                                    request: {
                                        request_id: 'req_edit_diag',
                                        idempotency_key: 'diag-edit-key',
                                        status: 'failed'
                                    },
                                    error: {
                                        code: 'unexpected_error',
                                        retryable: false,
                                        diagnostics: {
                                            selected_channel_id: 'channel-edit',
                                            upstream_host: 'edit-upstream.example.test',
                                            transport_error_kind: 'socket_closed'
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
                        'edit-image.mjs',
                        [
                            '--allow-billable',
                            '--agent',
                            '--idempotency-key',
                            'diag-edit-key',
                            '--size',
                            '3072x2048',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stdout.trim(), '');
                    const body = JSON.parse(result.stderr);
                    assert.equal(body.summary.request_id, 'req_edit_diag');
                    assert.equal(body.summary.selected_channel_id, 'channel-edit');
                    assert.equal(body.summary.upstream_host, 'edit-upstream.example.test');
                    assert.equal(body.summary.transport_error_kind, 'socket_closed');
                    assert.equal(body.summary.agent_diagnostics_checked, true);
                    assert.equal(body.summary.agent_diagnostics_found, true);
                    assert.equal(body.agent_failure_diagnostics.request_id, 'req_edit_diag');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        [
                            'GET /api/agent/capabilities',
                            'POST /api/agent/images/edit',
                            'GET /api/agent/diagnostics/requests?idempotency_key=diag-edit-key'
                        ]
                    );
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('reports high-resolution edit page validation failures as non-billable', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-reject-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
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
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        response.writeHead(400, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'invalid edit request' }));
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
                        'edit-image.mjs',
                        ['--allow-billable', '--size', '3072x2048', imagePath, 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stdout.trim(), '');
                    const body = JSON.parse(result.stderr);
                    assert.equal(body.billable, false);
                    assert.equal(body.summary.billable, false);
                    assert.equal(body.error.code, 'page_sse_request_rejected');
                    assert.equal(body.error.status, 400);
                    assert.match(body.error.message, /invalid edit request/);
                    assert.equal(body.routing.fallback_endpoint, '/api/agent/images/edit');
                    assert.equal(body.routing.fallback_mode, 'fix_request_before_retry');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/images']
                    );
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('shows skill script help without validating service URL env values', () => {
        const env = { GPT_IMAGE_PLAYGROUND_URL: 'https://user:secret@example.test' };
        const generateHelp = runSkillScript('generate-image.mjs', ['--help'], env);
        const editHelp = runSkillScript('edit-image.mjs', ['--help'], env);

        assert.equal(generateHelp.status, 0);
        assert.match(generateHelp.stderr, /用法：generate-image\.mjs/);
        assert.equal(generateHelp.stdout.trim(), '');
        assert.equal(editHelp.status, 0);
        assert.match(editHelp.stderr, /用法：edit-image\.mjs/);
        assert.equal(editHelp.stdout.trim(), '');
    });

    it('documents backend-specific image output and preview limits in dedicated Agent docs', () => {
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');

        assert.match(skillText, /limits\.partial_images_by_backend\[image_backend\]/);
        assert.match(skillText, /limits\.generate_images_by_backend\[image_backend\]/);
        assert.match(skillText, /limits\.edit_images_by_backend\[image_backend\]/);
        assert.match(skillText, /`responses-image-generation` 当前生成和页面 SSE 编辑都只允许 `n=1`/);
        assert.match(
            skillText,
            /Agent edit 不接受 `image_backend`，其内部上游流式字段按默认 Images API\/profile 范围校验/
        );
        assert.match(skillText, /Responses image_generation 编辑属于页面 SSE 路径/);
        assert.match(
            skillText,
            /Docker compose 本身不设置这两个默认值，未配置 `\.env\.local` 时仍是 `images-api` 和 `auto`/
        );
        assert.match(skillText, /脚本参数仍写作 `--streaming-strategy responses-sse`/);
        assert.match(skillText, /batch JSONL 字段是 `streaming_strategy`/);
        assert.match(skillText, /`image_streaming_strategy` 是页面 form-data 字段名，不是 batch JSONL 字段/);
        assert.match(skillText, /`capabilities` 里声明的 `page_sse_supported=true`/);
        assert.match(skillText, /`selected_channel_id`、`upstream_host` 为空/);
        assert.match(skillText, /支持位置参数 `<image-path> <prompt>`，也支持 `--image <path> <prompt>` 别名/);
        assert.match(skillText, /`--image-backend responses-image-generation` 只用于页面 SSE edit/);
        assert.match(skillText, /不要把 Matsca `limits\.partial_images=0\.\.4` 误套到 `responses-image-generation`/);
        assert.match(apiReference, /limits\.partial_images_by_backend\[image_backend\]/);
        assert.match(apiReference, /limits\.generate_images_by_backend/);
        assert.match(apiReference, /limits\.edit_images_by_backend/);
        assert.match(apiReference, /`responses-image-generation` 当前两种操作都只允许 `n=1`/);
        assert.match(apiReference, /只代表“声明支持”，不代表当前渠道每次实测都能成功/);
        assert.match(apiReference, /如果 `selected_channel_id`、`upstream_host` 为空/);
        assert.match(apiReference, /Agent edit 不接收 `image_backend`、`output_format` 或 `output_compression`/);
        assert.match(
            apiReference,
            /强制 Agent edit 时由服务端固定使用 WebP 输出契约，`partial_images` 按默认 Images API\/profile 范围校验/
        );
        assert.match(
            apiReference,
            /图片路径可以用位置参数 `<image-path> <prompt>`，也可以用 `--image <path> <prompt>`/
        );
        assert.match(
            apiReference,
            /Agent edit 不接受 `image_backend`；需要 Responses backend edit 字段时必须使用页面端 `\/api\/images` form-data SSE 路径/
        );
        assert.match(apiReference, /Responses image_generation edit 必须走页面 SSE/);
        assert.match(apiReference, /JSONL 字段名必须使用 `streaming_strategy`/);
        assert.match(apiReference, /`image_streaming_strategy` 是页面 form-data 字段名，不是 batch JSONL 字段/);
        assert.match(apiReference, /Responses image_generation 后端仅在页面 SSE `\/api\/images` 中支持编辑功能/);
        assert.doesNotMatch(apiReference, /Responses image_generation 后端当前只支持 generate/);
        assert.match(apiReference, /选择 `responses-image-generation` 或兼容别名 `responses` 时必须优先使用该字段/);
    });

    it('runs from a copied standalone skill directory outside the repository', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'visual-journal-image-agent-'));
        const copiedSkillRoot = join(tempRoot, 'visual-journal-image-agent');
        try {
            cpSync(skillRoot, copiedSkillRoot, { recursive: true });
            writeFileSync(
                join(tempRoot, '.env.agent.local'),
                'GPT_IMAGE_PLAYGROUND_URL=https://parent-space.example.test'
            );
            const standaloneRun = spawnSync(
                process.execPath,
                [join(copiedSkillRoot, 'scripts/generate-image.mjs'), 'prompt'],
                {
                    cwd: join(copiedSkillRoot, 'scripts'),
                    encoding: 'utf8',
                    env: {
                        ...buildIsolatedSkillScriptEnv({ loadPrivateAgentEnv: true }),
                        GPT_IMAGE_AGENT_LOAD_ENV_FILE: '1'
                    }
                }
            );
            assert.equal(standaloneRun.status, 0);
            const standaloneBody = JSON.parse(standaloneRun.stdout);
            assert.equal(standaloneBody.verification_scope.service_base_url, 'http://localhost:4783');

            const result = spawnSync(
                process.execPath,
                [join(copiedSkillRoot, 'scripts/generate-image.mjs'), '--help'],
                {
                    cwd: tmpdir(),
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        GPT_IMAGE_PLAYGROUND_URL: 'not a url'
                    }
                }
            );

            assert.equal(result.status, 0);
            assert.match(result.stderr, /用法：generate-image\.mjs/);
            assert.equal(result.stdout.trim(), '');
            assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ERR_MODULE_NOT_FOUND|src\/lib/);

            const convertHelp = spawnSync(
                process.execPath,
                [join(copiedSkillRoot, 'scripts/convert-image-format.mjs'), '--help'],
                {
                    cwd: tmpdir(),
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        NODE_PATH: ''
                    }
                }
            );

            assert.equal(convertHelp.status, 0);
            assert.match(convertHelp.stderr, /用法：convert-image-format\.mjs/);
            assert.equal(convertHelp.stdout.trim(), '');
            assert.doesNotMatch(`${convertHelp.stdout}\n${convertHelp.stderr}`, /ERR_MODULE_NOT_FOUND|sharp/);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects invalid batch concurrency before dry-run output', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-concurrency-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'first', prompt: 'prompt' }));

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath, '--concurrency', '0']);

            assert.equal(result.status, 2);
            assert.match(result.stderr, /--concurrency 必须是正整数/);
            assert.equal(result.stdout.trim(), '');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('normalizes batch output compression before sending Agent JSON', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-compression-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'compressed',
                    prompt: 'prompt',
                    output_format: 'jpeg',
                    output_compression: '80'
                })
            );

            let agentRequestBody = '';
            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        agentRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({ images: [{ id: 'compressed-image', filename: 'compressed.jpg' }] })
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
                    const requestBody = JSON.parse(agentRequestBody);
                    assert.equal(requestBody.output_format, 'jpeg');
                    assert.equal(requestBody.output_compression, 80);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('runs batch tasks with the requested concurrency while preserving result order', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-concurrent-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                [
                    JSON.stringify({ id: 'first', prompt: 'first prompt', idempotency_key: 'first-key' }),
                    JSON.stringify({ id: 'second', prompt: 'second prompt', idempotency_key: 'second-key' }),
                    JSON.stringify({ id: 'third', prompt: 'third prompt', idempotency_key: 'third-key' })
                ].join('\n')
            );

            let activeGenerateRequests = 0;
            let maxActiveGenerateRequests = 0;
            let enteredGenerateRequests = 0;
            const requestKeys = [];
            const twoGenerateRequestsEntered = createDeferred();
            const releaseGenerateResponses = createDeferred();
            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        activeGenerateRequests += 1;
                        enteredGenerateRequests += 1;
                        maxActiveGenerateRequests = Math.max(maxActiveGenerateRequests, activeGenerateRequests);
                        requestKeys.push(request.headers['idempotency-key']);
                        if (enteredGenerateRequests === 2) {
                            twoGenerateRequestsEntered.resolve();
                        }
                        await releaseGenerateResponses.promise;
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
                    const resultPromise = runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--concurrency', '2'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl },
                        { timeoutMs: 10_000 }
                    );
                    let result;
                    try {
                        // 2 秒对「spawn 子进程 + 同时进两个请求」在高负载机器上太紧
                        //（CI 并行、verify 构建同时进行时会偶发超时）；放宽到 8 秒，
                        // 仍在子进程 10 秒预算内，不改变「释放前两个请求要先进来」的语义。
                        await waitWithTimeout(
                            twoGenerateRequestsEntered.promise,
                            8_000,
                            'expected two generate requests to enter before any response was released'
                        );
                        assert.equal(maxActiveGenerateRequests, 2);
                        releaseGenerateResponses.resolve();
                        result = await resultPromise;
                    } finally {
                        releaseGenerateResponses.resolve();
                        await resultPromise;
                    }

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.concurrency, 2);
                    assert.equal(maxActiveGenerateRequests, 2);
                    assert.deepEqual([...requestKeys].sort(), ['first-key', 'second-key', 'third-key']);
                    assert.deepEqual(
                        body.results.map((item) => item.id),
                        ['first', 'second', 'third']
                    );
                    assert.deepEqual(
                        body.results.map((item) => item.response.images[0].filename),
                        ['first-key.png', 'second-key.png', 'third-key.png']
                    );
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('runs default WebP batch edit tasks through page SSE multipart input', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    mode: 'edit',
                    id: 'edit-one',
                    prompt: 'edit prompt',
                    image_path: imagePath,
                    size: '1024x1024'
                })
            );

            const requests = [];
            let editRequestBody = '';
            await withServer(
                async (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                agent_streaming: { page_sse: { supported: true, endpoint: '/api/images' } }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        editRequestBody = await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"edit-one.webp","path":"/generated/edit-one.webp"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"edit-one.webp","path":"/generated/edit-one.webp"}]}',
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
                        ['--allow-billable', '--input', inputPath],
                        {
                            GPT_IMAGE_PLAYGROUND_URL: baseUrl
                        }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].routing.transport, 'page_sse');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/images']
                    );
                    assert.match(editRequestBody, /name="prompt"\r?\n\r?\nedit prompt/);
                    assert.match(editRequestBody, /name="image_0"; filename="source\.png"/);
                    assert.match(editRequestBody, /name="output_format"\r?\n\r?\nwebp/);
                    assert.match(editRequestBody, /name="output_compression"\r?\n\r?\n100/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('keeps completed images in the batch task failure output when page SSE breaks mid-stream', async () => {
        // 批量任务的失败输出直接展开 buildPageSseFailureOutput 的 error：
        // 部分成功后失败时，已付费的图片必须出现在 results[].error.partial_images。
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-partial-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    mode: 'edit',
                    id: 'edit-partial',
                    prompt: 'edit prompt',
                    image_path: imagePath,
                    size: '1024x1024',
                    idempotency_key: 'batch-partial-key'
                })
            );
            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                agent_streaming: { page_sse: { supported: true, endpoint: '/api/images' } }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"edit-partial.webp","b64_json":"partial-base64","path":"/generated/edit-partial.webp","output_format":"webp"}',
                                '',
                                'data: {"type":"error","error":"upstream dropped","status":502,"partial_image_count":1,"images":[{"filename":"edit-partial.webp","path":"/generated/edit-partial.webp","output_format":"webp"}]}',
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
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath],
                        {
                            GPT_IMAGE_PLAYGROUND_URL: baseUrl
                        }
                    );

                    const body = JSON.parse(result.stdout);
                    const failed = body.results[0];
                    assert.equal(failed.status, 'failed');
                    assert.equal(failed.error.code, 'page_sse_failed');
                    assert.equal(failed.error.partial_images.length, 1);
                    assert.equal(failed.error.partial_images[0].filename, 'edit-partial.webp');
                    assert.equal(failed.error.partial_images[0].b64_json, 'partial-base64');
                    assert.equal(failed.error.partial_images[0].output_format, 'webp');

                    // manifest 是追加式审计文件，历史上从不写 base64：失败条目同样只留长度，
                    // 否则部分成功的失败任务会把已付费图片的 base64 永久写进磁盘。
                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines.length, 1);
                    const manifested = manifestLines[0].error.partial_images[0];
                    assert.equal(manifested.filename, 'edit-partial.webp');
                    assert.equal(manifested.b64_json, undefined);
                    assert.equal(manifested.b64_json_length, 'partial-base64'.length);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('uses the remote default before validating an omitted-model batch size', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-remote-default-override-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({ id: 'remote-default-override', prompt: 'prompt', size: '2048x2048' })
            );
            let requestBody;
            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify(agentGenerateCapabilities({ defaults: { model: 'gpt-image-2' } })));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        requestBody = JSON.parse(await readRequestText(request));
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ request_id: 'remote-default-override-request', images: [] }));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl, OPENAI_IMAGE_MODEL: 'gpt-image-1' }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.equal(requestBody.model, 'gpt-image-2');
                    assert.equal(requestBody.size, '2048x2048');
                    assert.equal(JSON.parse(result.stdout).results[0].status, 'succeeded');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('passes GPT2Image-compatible edit options to batch page SSE form-data', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-edit-advanced-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    mode: 'edit',
                    id: 'edit-advanced',
                    prompt: 'edit prompt',
                    image_path: imagePath,
                    size: '1024x1024',
                    output_format: 'jpeg',
                    output_compression: 85,
                    moderation: 'auto',
                    image_backend: 'responses',
                    responsesModel: 'gpt-5.4-mini',
                    thinking: 'medium',
                    promptOptimization: false,
                    force_web: true,
                    idempotency_key: 'batch-edit-advanced-key'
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
                                'data: {"type":"completed","filename":"edit.jpg","path":"/generated/edit.jpg"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"edit.jpg","path":"/generated/edit.jpg"}]}',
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
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/images']
                    );
                    assert.match(pageSseRequestBody, /name="mode"\r?\n\r?\nedit/);
                    assert.match(pageSseRequestBody, /name="output_format"\r?\n\r?\njpeg/);
                    assert.match(pageSseRequestBody, /name="output_compression"\r?\n\r?\n85/);
                    assert.match(pageSseRequestBody, /name="moderation"\r?\n\r?\nauto/);
                    assert.match(pageSseRequestBody, /name="image_backend"\r?\n\r?\nresponses-image-generation/);
                    assert.match(pageSseRequestBody, /name="responsesModel"\r?\n\r?\ngpt-5\.4-mini/);
                    assert.match(pageSseRequestBody, /name="thinking"\r?\n\r?\nmedium/);
                    assert.match(pageSseRequestBody, /name="promptOptimization"\r?\n\r?\nfalse/);
                    assert.match(pageSseRequestBody, /name="force_web"\r?\n\r?\ntrue/);
                    assert.match(pageSseRequestBody, /name="image_0"/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('records structured page SSE failures in batch output and manifest', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-page-sse-fail-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            writeFileSync(
                inputPath,
                JSON.stringify({
                    mode: 'edit',
                    id: 'edit-large-fail',
                    prompt: 'edit prompt',
                    image_path: imagePath,
                    size: '3072x2048',
                    idempotency_key: 'batch-edit-page-sse-fail-key'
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
                                agent_streaming: {
                                    page_sse: { supported: true, endpoint: '/api/images' }
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/images') {
                        response.writeHead(400, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'invalid edit request' }));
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
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.ok, false);
                    assert.equal(body.failed, 1);
                    assert.equal(body.results[0].billable, false);
                    assert.equal(body.results[0].error.code, 'page_sse_request_rejected');
                    assert.equal(body.results[0].error.status, 400);
                    assert.equal(body.results[0].routing.fallback_endpoint, '/api/agent/images/edit');
                    assert.equal(body.results[0].routing.fallback_mode, 'fix_request_before_retry');
                    assert.match(body.results[0].next_step, /请求参数或鉴权/);
                    assert.equal(body.results[0].summary.ok, false);
                    assert.equal(body.results[0].summary.billable, false);
                    assert.equal(body.results[0].summary.transport, 'page_sse');
                    assert.equal(body.results[0].summary.endpoint, '/api/images');

                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines.length, 1);
                    assert.equal(manifestLines[0].status, 'failed');
                    assert.equal(manifestLines[0].billable, false);
                    assert.equal(manifestLines[0].error.code, 'page_sse_request_rejected');
                    assert.equal(manifestLines[0].routing.transport, 'page_sse');
                    assert.equal(manifestLines[0].summary.ok, false);
                    assert.equal(manifestLines[0].summary.billable, false);
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/images']
                    );
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('keeps truncated batch retry idempotency keys distinct when long roots share a prefix', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-retry-collision-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            const sharedPrefix = 'shared-key-'.padEnd(199, 'x');
            const firstKey = `${sharedPrefix}a`;
            const secondKey = `${sharedPrefix}b`;
            writeFileSync(
                inputPath,
                [
                    JSON.stringify({ id: 'first-long-key', prompt: 'first', idempotency_key: firstKey }),
                    JSON.stringify({ id: 'second-long-key', prompt: 'second', idempotency_key: secondKey })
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
                    assert.equal(idempotencyKeys.length, 4);
                    assert.equal(idempotencyKeys[1].length, 200);
                    assert.equal(idempotencyKeys[3].length, 200);
                    assert.equal(idempotencyKeys[1].endsWith('-attempt-2'), true);
                    assert.equal(idempotencyKeys[3].endsWith('-attempt-2'), true);
                    assert.notEqual(idempotencyKeys[1], idempotencyKeys[3]);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('explains high-resolution edit routing in batch dry-runs', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-high-resolution-edit-guidance-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'high-resolution-edit',
                    mode: 'edit',
                    prompt: 'prompt',
                    image_path: 'source.png',
                    size: '3072x2048'
                })
            );

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath]);

            assert.equal(result.status, 0);
            assert.equal(result.stderr.trim(), '');
            const body = JSON.parse(result.stdout);
            assert.equal(body.tasks[0].routing.transport, 'page_sse');
            assert.equal(body.tasks[0].routing.strength, 'default');
            assert.match(body.tasks[0].routing.reason, /High-resolution edit/);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects cross-origin job result URLs before sending auth headers', () => {
        assert.throws(
            () =>
                resolveSameOriginUrl(
                    'https://space.example.test',
                    'https://evil.example.test/result',
                    'job.result_url'
                ),
            /不同 origin/
        );
        assert.equal(
            resolveSameOriginUrl('https://space.example.test', '/api/agent/jobs/abc/result', 'job.result_url'),
            'https://space.example.test/api/agent/jobs/abc/result'
        );
    });

    it('fails single generate dimension-check mismatches with route diagnostics', async () => {
        await withServer(
            (request, response) => {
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
                                id: 'job-dimension-bad',
                                state: 'succeeded',
                                result_url: '/api/agent/jobs/job-dimension-bad/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-dimension-bad/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'request-dimension-bad',
                            idempotency_key: 'dimension-bad-key',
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
                                selected_channel_id: 'single-dimension-channel',
                                upstream_host: 'single-dimension-upstream.example.test'
                            },
                            images: [
                                {
                                    id: 'artifact-dimension-bad',
                                    b64_json: fakePngBase64(1254, 1254)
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
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--dimension-check',
                        '--size',
                        '1024x1024',
                        '--idempotency-key',
                        'dimension-bad-key',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.error.code, 'dimension_check_failed');
                assert.equal(body.validation_failure_kind, 'generated_artifact_failed_dimension_check');
                assert.deepEqual(body.error.expected_dimensions, { width: 1024, height: 1024 });
                assert.deepEqual(body.error.actual_dimensions, { width: 1254, height: 1254 });
                assert.equal(body.response.images[0].b64_json, undefined);
                assert.equal(body.response.images[0].b64_json_length, fakePngBase64(1254, 1254).length);
                assert.deepEqual(body.response.images[0].dimensions, { width: 1254, height: 1254 });
                assert.equal(body.summary.dimension_check_failed, true);
                assert.equal(body.summary.transport, 'agent_job_polling');
                assert.equal(body.summary.endpoint, '/api/agent/image-requests');
                assert.equal(body.summary.route_mode, 'job');
                assert.equal(body.summary.channel_request_mode, 'images-non-stream');
                assert.equal(body.summary.channel_request_mode_fallback_applied, true);
                assert.deepEqual(body.summary.route_decision, {
                    requested_backend: 'images-api',
                    preferred_channel_request_mode: 'images-sse',
                    fallback_channel_request_mode: 'images-non-stream',
                    selected_channel_request_mode: 'images-non-stream'
                });
                assert.equal(body.summary.selected_channel_id, 'single-dimension-channel');
                assert.equal(body.summary.upstream_host, 'single-dimension-upstream.example.test');
                assert.match(body.summary.next_action, /确认当前渠道是否支持请求尺寸/);
            }
        );
    });

    it('keeps share URLs under configured playground subpaths', async () => {
        await withServer(
            async (request, response) => {
                if (request.url === '/playground/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(agentGenerateCapabilities()));
                    return;
                }
                if (request.url === '/playground/api/agent/image-requests' && request.method === 'POST') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            job: {
                                id: 'job-subpath-share',
                                state: 'succeeded',
                                result_url: '/playground/api/agent/jobs/job-subpath-share/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/playground/api/agent/jobs/job-subpath-share/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'request-subpath-share',
                            idempotency_key: 'subpath-share-key',
                            cached: false,
                            images: [
                                {
                                    id: 'artifact-subpath-share',
                                    content_url: '/playground/api/agent/artifacts/artifact-subpath-share/content',
                                    metadata_url: '/playground/api/agent/artifacts/artifact-subpath-share',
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
                    request.url === '/playground/api/agent/artifacts/artifact-subpath-share/share' &&
                    request.method === 'POST'
                ) {
                    response.writeHead(201, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            artifact_id: 'artifact-subpath-share',
                            token: 'abcdefabcdefabcdefabcdef',
                            share_url: '/playground/share/abcdefabcdefabcdefabcdef',
                            direct_content_url: '/playground/api/shares/abcdefabcdefabcdefabcdef/content',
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
                    ['--allow-billable', '--share', '--idempotency-key', 'subpath-share-key', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: `${baseUrl}/playground`, GPT_IMAGE_AGENT_TOKEN: 'share-token' }
                );

                assert.equal(result.status, 0);
                const body = JSON.parse(result.stdout);
                assert.equal(body.summary.share_urls[0], `${baseUrl}/playground/share/abcdefabcdefabcdefabcdef`);
                assert.equal(
                    body.summary.direct_content_urls[0],
                    `${baseUrl}/playground/api/shares/abcdefabcdefabcdefabcdef/content`
                );
            }
        );
    });

    it('diagnoses repeated request ids and batch manifests without duplicate feedback calls', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'diagnose-request-'));
        const manifestPath = join(tempRoot, 'batch.manifest.jsonl');
        const outputPath = join(tempRoot, 'diagnosis.json');
        writeFileSync(
            manifestPath,
            [
                JSON.stringify({ id: 'task-a', idempotency_key: 'web-diag-a', status: 'succeeded' }),
                JSON.stringify({ id: 'task-b', client_request_id: 'web-diag-b', status: 'succeeded' })
            ].join('\n')
        );

        const requests = [];
        try {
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
                                    page_request_feedback_batch: '/api/agent/page-requests/feedback',
                                    page_request_diagnostics_batch: '/api/agent/diagnostics/page-requests',
                                    page_request_diagnostics: '/api/agent/diagnostics/page-requests/{id}'
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/page-requests/feedback' && request.method === 'POST') {
                        assert.deepEqual(JSON.parse(await readRequestText(request)), {
                            ids: ['web-diag-a', 'web-diag-b']
                        });
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                feedback: [
                                    {
                                        target_type: 'page_request',
                                        target_id: 'web-diag-b',
                                        value: 'needs_revision',
                                        source: 'webui',
                                        updated_at: '2026-05-12T00:00:00.000Z'
                                    }
                                ]
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/diagnostics/page-requests' && request.method === 'POST') {
                        assert.deepEqual(JSON.parse(await readRequestText(request)), {
                            ids: ['web-diag-a', 'web-diag-b'],
                            filenames: ['hero.png']
                        });
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                diagnostics: ['web-diag-a', 'web-diag-b'].map((requestId) => ({
                                    client_request_id: requestId,
                                    scope: {
                                        request_ids: [requestId],
                                        filenames: ['hero.png'],
                                        filename_matched_request_ids: [],
                                        copy_text: `requestIds=${requestId}`
                                    },
                                    matched_log_count: 1,
                                    events: [{ id: 1, at: '2026-05-12T00:00:01.000Z', level: 'info', message: 'ok' }]
                                }))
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
                        [
                            '--client-request-id',
                            'web-diag-a',
                            '--manifest',
                            manifestPath,
                            '--filename',
                            'hero.png',
                            '--output',
                            outputPath
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl, GPT_IMAGE_AGENT_TOKEN: 'diag-token' }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.request_count, 2);
                    assert.deepEqual(
                        body.requests.map((item) => item.client_request_id),
                        ['web-diag-a', 'web-diag-b']
                    );
                    assert.equal(body.requests[0].feedback, null);
                    assert.equal(body.requests[1].feedback.value, 'needs_revision');
                    assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8')), body);
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        [
                            'GET /api/agent/capabilities',
                            'POST /api/agent/page-requests/feedback',
                            'POST /api/agent/diagnostics/page-requests'
                        ]
                    );
                    assert.equal(requests[1].authorization, 'Bearer diag-token');
                    assert.equal(requests[2].authorization, 'Bearer diag-token');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('fails diagnostics when the feedback batch response violates the contract', async () => {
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
                    response.end(JSON.stringify({ targets: [{ type: 'page_request', id: 'web-diag' }] }));
                    return;
                }
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ diagnostics: [] }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('diagnose-request.mjs', ['--client-request-id', 'web-diag'], {
                    GPT_IMAGE_PLAYGROUND_URL: baseUrl
                });

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                assert.match(result.stderr, /批量反馈响应缺少 feedback 数组/);
            }
        );
    });

    it('reads the process-local channel health snapshot through the declared Agent capability', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({
                    method: request.method,
                    url: request.url,
                    authorization: request.headers.authorization
                });
                if (request.url === '/playground/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            endpoints: {
                                channel_health_diagnostics: '/api/agent/diagnostics/channel-health'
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
                if (request.url === '/playground/api/agent/diagnostics/channel-health') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            ok: true,
                            billable: false,
                            source: 'in_process_channel_router',
                            state_scope: 'process_local',
                            state_initialized: true,
                            snapshot: {
                                observed_at: 1_000,
                                channels: [
                                    {
                                        channel_id: 'primary',
                                        credential_count: 1,
                                        healthy_credential_count: 1,
                                        unhealthy_credential_count: 0,
                                        state: 'healthy',
                                        probe_required: false,
                                        credentials: [
                                            {
                                                credential_id: 'primary#0',
                                                state: 'healthy',
                                                probe_required: false,
                                                request_modes: [
                                                    {
                                                        mode: 'images-non-stream',
                                                        state: 'healthy',
                                                        probe_required: false
                                                    }
                                                ]
                                            }
                                        ]
                                    }
                                ]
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
                    'diagnose-channel-health.mjs',
                    ['--base-url', `${baseUrl}/playground`],
                    { GPT_IMAGE_AGENT_TOKEN: 'channel-health-token' }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                assert.doesNotMatch(result.stdout, /channel-health-token/);
                const body = JSON.parse(result.stdout);
                assert.equal(body.ok, true);
                assert.equal(body.billable, false);
                assert.equal(body.state_initialized, true);
                assert.equal(body.service_base_url, `${baseUrl}/playground`);
                assert.equal(body.service_base_url_source, 'user_provided');
                assert.equal(body.snapshot.channels[0].channel_id, 'primary');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /playground/api/agent/capabilities', 'GET /playground/api/agent/diagnostics/channel-health']
                );
                assert.equal(requests[0].authorization, 'Bearer channel-health-token');
                assert.equal(requests[1].authorization, 'Bearer channel-health-token');
            }
        );
    });
});
