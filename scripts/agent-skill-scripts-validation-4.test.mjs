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

describe('Agent skill script argument validation (4/4)', () => {
    it('preserves a deployment path when listing models', async () => {
        await withServer(
            (request, response) => {
                assert.equal(request.url, '/playground/api/agent/models');
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        ok: true,
                        default_model: 'gpt-image-2',
                        known_models: [],
                        channels: []
                    })
                );
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'list-models.mjs',
                    ['--json', '--base-url', `${baseUrl}/playground`],
                    { GPT_IMAGE_AGENT_TOKEN: 'path-token' }
                );
                assert.equal(result.status, 0);
                assert.equal(result.stderr, '');
            }
        );
    });

    it('prioritizes backend-specific output limits and falls back for older capabilities', () => {
        const capabilities = agentGenerateCapabilities();

        assert.doesNotThrow(() =>
            validateAgentGenerateRequestAgainstCapabilities({ n: 4, image_backend: 'images-api' }, capabilities)
        );
        assert.throws(
            () =>
                validateAgentGenerateRequestAgainstCapabilities(
                    { n: 2, image_backend: 'responses-image-generation' },
                    capabilities
                ),
            /n 必须在当前 capabilities 允许的 1 到 1 之间/
        );
        assert.throws(
            () =>
                validateAgentEditRequestAgainstCapabilities(
                    { n: 2, image_backend: 'responses-image-generation' },
                    capabilities
                ),
            /n 必须在当前 capabilities 允许的 1 到 1 之间/
        );

        const legacyCapabilities = {
            limits: {
                generate_images: { min: 1, max: 4 },
                edit_images: { min: 1, max: 4 }
            }
        };
        assert.doesNotThrow(() =>
            validateAgentGenerateRequestAgainstCapabilities(
                { n: 4, image_backend: 'responses-image-generation' },
                legacyCapabilities
            )
        );
        assert.doesNotThrow(() =>
            validateAgentEditRequestAgainstCapabilities(
                { n: 4, image_backend: 'responses-image-generation' },
                legacyCapabilities
            )
        );
    });

    it('rejects invalid edit timeout before reading the image path', () => {
        const result = runSkillScript('edit-image.mjs', ['--timeout-ms', 'abc', '/tmp/missing.png', 'prompt']);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--timeout-ms 必须是正整数/);
        assert.equal(result.stdout.trim(), '');
    });

    it('rejects invalid upstream probe timeout before network checks', () => {
        const result = runSkillScript('probe-upstream-image.mjs', ['--timeout-ms', 'abc']);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--timeout-ms 必须是正整数/);
        assert.equal(result.stdout.trim(), '');
    });

    it('treats found Agent diagnostics without payload as invalid', async () => {
        const result = await enrichFailureWithAgentDiagnostics({
            baseUrl: 'http://example.test/playground',
            authHeaders: () => ({}),
            idempotencyKey: 'missing-diagnostics-key',
            failureOutput: { ok: false, error: { code: 'network_error' } },
            summary: { ok: false },
            timeoutMs: 420000,
            fetchFn: async () => ({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                text: async () => JSON.stringify({ found: true })
            })
        });

        assert.equal(result.summary.agent_diagnostics_checked, true);
        assert.equal(result.summary.agent_diagnostics_found, false);
        assert.equal(result.summary.agent_diagnostics_unavailable_reason, 'invalid_response');
        assert.equal(result.summary.agent_diagnostics_http_status, 200);
        assert.equal(result.failureOutput.agent_failure_diagnostics.found, false);
        assert.equal(result.failureOutput.agent_failure_diagnostics.unavailable_reason, 'invalid_response');
        assert.equal(result.failureOutput.agent_failure_diagnostics.http_status, 200);
        assert.equal(result.failureOutput.agent_failure_diagnostics.request_id, undefined);
    });

    it('loads private agent env files for CLI scripts without overriding shell env', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'agent-env-load-'));
        try {
            mkdirSync(join(tempRoot, '.git'));
            writeFileSync(
                join(tempRoot, '.env.agent.local'),
                [
                    'GPT_IMAGE_PLAYGROUND_URL=https://file-space.example.test',
                    'GPT_IMAGE_AGENT_MAX_ATTEMPTS=2',
                    'GPT_IMAGE_AGENT_TOKEN=file-token',
                    'GPT_IMAGE_APP_PASSWORD_HASH=file-hash',
                    'GPT_IMAGE_UPSTREAM_BASE_URL=https://upstream.example.test/v1',
                    'GPT_IMAGE_UPSTREAM_API_KEY=upstream-secret'
                ].join('\n')
            );

            const loaded = runSkillScript(
                'generate-image.mjs',
                ['prompt'],
                {},
                { cwd: tempRoot, loadPrivateAgentEnv: true }
            );
            assert.equal(loaded.status, 0);
            const loadedBody = JSON.parse(loaded.stdout);
            assert.equal(loadedBody.verification_scope.service_base_url, 'https://file-space.example.test');
            assert.equal(loadedBody.verification_scope.service_base_url_source, 'GPT_IMAGE_PLAYGROUND_URL');
            assert.equal(loadedBody.verification_scope.interactive_confirmation_required, true);
            assert.doesNotMatch(loaded.stdout, /file-token|file-hash|upstream-secret/);
            assert.equal(loaded.stderr.trim(), '');

            const fromNestedCwd = runSkillScript(
                'generate-image.mjs',
                ['prompt'],
                {},
                { cwd: join(tempRoot, 'nested', 'scripts'), loadPrivateAgentEnv: true, createCwd: true }
            );
            assert.equal(fromNestedCwd.status, 0);
            const nestedBody = JSON.parse(fromNestedCwd.stdout);
            assert.equal(nestedBody.verification_scope.service_base_url, 'https://file-space.example.test');

            const parentRoot = mkdtempSync(join(tmpdir(), 'agent-env-parent-'));
            try {
                writeFileSync(
                    join(parentRoot, '.env.agent.local'),
                    'GPT_IMAGE_PLAYGROUND_URL=https://parent-space.example.test'
                );
                const childRoot = join(parentRoot, 'child-repo');
                mkdirSync(join(childRoot, '.git'), { recursive: true });
                const bounded = runSkillScript(
                    'generate-image.mjs',
                    ['prompt'],
                    {},
                    { cwd: join(childRoot, 'nested'), loadPrivateAgentEnv: true, createCwd: true }
                );
                assert.equal(bounded.status, 0);
                const boundedBody = JSON.parse(bounded.stdout);
                assert.equal(boundedBody.verification_scope.service_base_url, 'http://localhost:4783');

                const projectCopyRoot = join(parentRoot, 'project-copy');
                mkdirSync(join(projectCopyRoot, 'skills/visual-journal-image-agent'), { recursive: true });
                mkdirSync(join(projectCopyRoot, 'nested'), { recursive: true });
                writeFileSync(join(projectCopyRoot, 'package.json'), JSON.stringify({ name: 'visual-journal' }));
                writeFileSync(join(projectCopyRoot, 'skills/visual-journal-image-agent/SKILL.md'), '# skill\n');
                const projectBounded = runSkillScript(
                    'generate-image.mjs',
                    ['prompt'],
                    {},
                    { cwd: join(projectCopyRoot, 'nested'), loadPrivateAgentEnv: true }
                );
                assert.equal(projectBounded.status, 0);
                const projectBoundedBody = JSON.parse(projectBounded.stdout);
                assert.equal(projectBoundedBody.verification_scope.service_base_url, 'http://localhost:4783');

                writeFileSync(
                    join(projectCopyRoot, '.env.agent.local'),
                    'GPT_IMAGE_PLAYGROUND_URL=https://project-copy.example.test'
                );
                const projectLoaded = runSkillScript(
                    'generate-image.mjs',
                    ['prompt'],
                    {},
                    { cwd: join(projectCopyRoot, 'nested'), loadPrivateAgentEnv: true }
                );
                assert.equal(projectLoaded.status, 0);
                const projectLoadedBody = JSON.parse(projectLoaded.stdout);
                assert.equal(
                    projectLoadedBody.verification_scope.service_base_url,
                    'https://project-copy.example.test'
                );

                const projectSkillScriptsLoaded = runSkillScript(
                    'generate-image.mjs',
                    ['prompt'],
                    {},
                    {
                        cwd: join(projectCopyRoot, 'skills/visual-journal-image-agent/scripts'),
                        loadPrivateAgentEnv: true,
                        createCwd: true
                    }
                );
                assert.equal(projectSkillScriptsLoaded.status, 0);
                const projectSkillScriptsLoadedBody = JSON.parse(projectSkillScriptsLoaded.stdout);
                assert.equal(
                    projectSkillScriptsLoadedBody.verification_scope.service_base_url,
                    'https://project-copy.example.test'
                );
            } finally {
                rmSync(parentRoot, { recursive: true, force: true });
            }

            const shellWins = runSkillScript(
                'generate-image.mjs',
                ['prompt'],
                { GPT_IMAGE_PLAYGROUND_URL: 'https://shell-space.example.test' },
                { cwd: tempRoot, loadPrivateAgentEnv: true }
            );
            assert.equal(shellWins.status, 0);
            const shellBody = JSON.parse(shellWins.stdout);
            assert.equal(shellBody.verification_scope.service_base_url, 'https://shell-space.example.test');

            const disabled = runSkillScript(
                'generate-image.mjs',
                ['prompt'],
                { GPT_IMAGE_AGENT_LOAD_ENV_FILE: '0' },
                { cwd: tempRoot }
            );
            assert.equal(disabled.status, 0);
            const disabledBody = JSON.parse(disabled.stdout);
            assert.equal(disabledBody.verification_scope.service_base_url, 'http://localhost:4783');

            const probe = runSkillScript(
                'probe-upstream-image.mjs',
                ['--timeout-ms', '1'],
                {},
                { cwd: tempRoot, loadPrivateAgentEnv: true }
            );
            assert.notEqual(probe.status, 2);
            const probeBody = JSON.parse(probe.stdout);
            assert.equal(probeBody.base_url, 'https://upstream.example.test/v1');
            assert.equal(probeBody.api_key_configured, true);
            assert.doesNotMatch(probe.stdout, /upstream-secret/);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects upstream probe base URLs with embedded credentials before network checks', () => {
        const result = runSkillScript('probe-upstream-image.mjs', [
            '--base-url',
            'https://user:secret@example.test/v1'
        ]);

        assert.equal(result.status, 2);
        assert.match(result.stderr, /base URL/);
        assert.match(result.stderr, /不能包含凭据/);
        assert.doesNotMatch(result.stderr, /secret/);
        assert.equal(result.stdout.trim(), '');
    });

    it('reports configured upstream probe authorization without exposing the key', async () => {
        await withServer(
            (request, response) => {
                assert.equal(request.headers.authorization, 'Bearer probe-secret');
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'probe-upstream-image.mjs',
                    ['--base-url', `${baseUrl}/v1`, '--timeout-ms', localUpstreamProbeTimeoutMs],
                    { GPT_IMAGE_UPSTREAM_API_KEY: 'probe-secret', OPENAI_UPSTREAM_USER_AGENT: 'custom-probe' }
                );

                assert.equal(result.status, 0);
                const body = JSON.parse(result.stdout);
                assert.equal(body.summary.request_headers.user_agent_effective, 'custom-probe');
                assert.equal(body.summary.request_headers.has_extra_headers, true);
                assert.deepEqual(body.summary.request_headers.configured_header_names, ['authorization', 'user-agent']);
                assert.equal(JSON.stringify(body).includes('probe-secret'), false);
            }
        );
    });

    it('does not suggest remote URL-only Responses results as usable request modes', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push(`${request.method} ${request.url}`);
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
                                    url: 'https://cdn.example.test/final.png'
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
                assert.equal(body.request_modes.suggested_channel_config, '');
                assert.equal(mode.ok, false);
                assert.equal(mode.error, 'url_only_result');
                assert.equal(mode.has_url_result, true);
                assert.equal(mode.has_remote_url_result, true);
                assert.equal(mode.has_consumable_image, false);
                assert.deepEqual(requests, ['GET /v1/models', 'POST /v1/responses']);
            }
        );
    });

    it('does not save partial-only upstream SSE previews as final images', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'probe-upstream-partial-only-'));
        const outputPath = join(tempRoot, 'probe.png');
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
                                `data: {"type":"image_generation.partial_image","b64_json":"${FIXTURE_IMAGE_BASE64}"}\n\n`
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
                        `${baseUrl}/v1`,
                        '--allow-billable',
                        '--request-mode',
                        'images-sse',
                        '--save-first-image',
                        outputPath,
                        '--timeout-ms',
                        '1000'
                    ]);

                    assert.equal(result.status, 1);
                    const body = JSON.parse(result.stdout);
                    const mode = body.request_modes.modes['images-sse'];
                    assert.equal(mode.ok, false);
                    assert.equal(mode.error, 'missing_final_image');
                    assert.equal(mode.has_partial_image, true);
                    assert.equal(mode.saved_image, undefined);
                    assert.equal(existsSync(outputPath), false);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('includes explicit upstream streaming options in edit dry-run requests', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--stream-mode',
            'auto',
            '--streaming-strategy',
            'force-sse',
            '--partial-images',
            '2',
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.request.stream_mode, 'auto');
        assert.equal(body.request.streaming_strategy, 'force-sse');
        assert.equal(body.request.partial_images, 2);
        assert.equal(body.verification_scope.mode, 'local_planning_only');
        assert.equal(body.verification_scope.remote_capabilities_verified, false);
        assert.equal(body.verification_scope.runtime_capacity_verified, false);
        assert.equal(body.verification_scope.auth_verified, false);
        assert.equal(result.stderr.trim(), '');
    });

    it('prints server orchestration guidance for remote HTTPS small generate dry-runs', () => {
        const result = runSkillScript('generate-image.mjs', ['--base-url', 'https://space.example.test', 'prompt']);

        assert.equal(result.status, 0);
        const body = JSON.parse(result.stdout);
        assert.equal(body.endpoint, 'https://space.example.test/api/agent/image-requests');
        assert.equal(body.routing_guidance.recommended_endpoint, '/api/agent/image-requests');
        assert.equal(body.routing_guidance.transport, 'server_orchestrated');
        assert.equal(body.routing_guidance.strength, 'recommended');
        assert.match(body.routing_guidance.reason, /只提交生成意图/);
        assert.equal(result.stderr.trim(), '');
    });

    it('checks the server orchestration endpoint during generate contract checks', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify(
                            agentGenerateCapabilities({
                                agent_streaming: {
                                    page_sse: {
                                        supported: true,
                                        endpoint: '/api/images',
                                        client_request_id: { max_length: 128 }
                                    }
                                }
                            })
                        )
                    );
                    return;
                }
                if (
                    request.url === '/api/agent/images/generate' ||
                    request.url === '/api/agent/image-requests' ||
                    request.url === '/api/agent/jobs/images/generate'
                ) {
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
                if (request.url === '/api/images') {
                    response.writeHead(400, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'clientRequestId 长度不能超过 128 个字符。' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync('generate-image.mjs', ['--contract-check', 'contract check'], {
                    GPT_IMAGE_PLAYGROUND_URL: baseUrl
                });

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.deepEqual(
                    body.checks.map((check) => check.endpoint),
                    [
                        '/api/agent/images/generate',
                        '/api/agent/image-requests',
                        '/api/agent/jobs/images/generate',
                        '/api/images'
                    ]
                );
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/images/generate',
                        'POST /api/agent/image-requests',
                        'POST /api/agent/jobs/images/generate',
                        'POST /api/images'
                    ]
                );
            }
        );
    });

    it('reports non-SSE page validation failures as non-billable', async () => {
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
                    response.writeHead(400, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'quality 对 gpt-image-2 无效。' }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--page-sse', '--size', '3072x2048', '--quality', 'invalid-quality', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.billable, false);
                assert.equal(body.error.code, 'page_sse_request_rejected');
                assert.equal(body.error.status, 400);
                assert.match(body.error.message, /quality/);
                assert.equal(body.routing.fallback_mode, 'fix_request_before_retry');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/images']
                );
            }
        );
    });

    it('fails large generate auto routing when page SSE capability is unavailable', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({ agent_streaming: {}, agent_jobs: { supported: true, mode: 'job_polling' } })
                    );
                    return;
                }
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(200, { 'content-type': 'application/json' });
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
                assert.equal(body.error.code, 'page_sse_unavailable');
                assert.equal(body.routing.fallback_mode, 'manual_after_diagnosis');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities']
                );
            }
        );
    });

    it('keeps generate page SSE successful when the optional raw log path is unwritable', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-sse-log-unwritable-'));
        try {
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
                        ['--allow-billable', '--page-sse', '--sse-log', tempRoot, '--size', '1024x1024', 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.match(result.stderr, /SSE log write failed/);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.images.length, 1);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('preserves path prefixes when fetching Agent state diagnostics', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                if (request.url === '/playground/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ ok: true }));
                    return;
                }
                if (request.url === '/playground/api/agent/images/generate') {
                    response.writeHead(500, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            error: { code: 'unexpected_error', message: 'fetch failed', retryable: false }
                        })
                    );
                    return;
                }
                if (request.url === '/playground/api/agent/diagnostics/requests?idempotency_key=path-diag-key') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            found: true,
                            diagnostics: {
                                request: {
                                    request_id: 'req_path_diag',
                                    idempotency_key: 'path-diag-key',
                                    status: 'failed'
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
                        'path-diag-key',
                        '--size',
                        '1024x1024',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: `${baseUrl}/playground` }
                );

                assert.equal(result.status, 1);
                assert.equal(result.stdout.trim(), '');
                const body = JSON.parse(result.stderr);
                assert.equal(body.summary.request_id, 'req_path_diag');
                assert.equal(body.summary.agent_diagnostics_checked, true);
                assert.equal(body.summary.agent_diagnostics_found, true);
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /playground/api/agent/capabilities',
                        'POST /playground/api/agent/images/generate',
                        'GET /playground/api/agent/diagnostics/requests?idempotency_key=path-diag-key'
                    ]
                );
            }
        );
    });

    it('checks default path-mode page SSE generate dimensions from raw SSE image bytes before formatting', async () => {
        const finalImageBase64 = fakePngBase64(3072, 2048);
        let imageRouteHits = 0;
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
                            `data: ${JSON.stringify({
                                type: 'completed',
                                filename: 'image.png',
                                b64_json: finalImageBase64,
                                path: '/api/image/image.png',
                                output_format: 'png'
                            })}`,
                            '',
                            'data: {"type":"done","client_request_id":"page-request-1","images":[{"filename":"image.png"}]}',
                            '',
                            ''
                        ].join('\n')
                    );
                    return;
                }
                if (request.url === '/api/image/image.png') {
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
                    'generate-image.mjs',
                    [
                        '--allow-billable',
                        '--page-sse',
                        '--dimension-check',
                        '--size',
                        '3072x2048',
                        '--quality',
                        'high',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                assert.equal(imageRouteHits, 0);
                const body = JSON.parse(result.stdout);
                assert.equal(body.images[0].filename, 'image.png');
                assert.equal('b64_json' in body.images[0], false);
                assert.equal(body.images[0].path, '/api/image/image.png');
                assert.equal(body.images[0].absolute_path, `${baseUrl}/api/image/image.png`);
                assert.equal(body.images[0].output_format, 'png');
                assert.equal(body.images[0].clientRequestId, 'page-request-1');
                assert.deepEqual(body.images[0].dimensions, { width: 3072, height: 2048 });
                assert.deepEqual(body.summary.actual_dimensions, { width: 3072, height: 2048 });
            }
        );
    });

    it('passes page access hash through to page SSE form-data requests when configured', async () => {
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
                    pageRequestBody = await readRequestText(request);
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.end(
                        [
                            'data: {"type":"completed","filename":"image.png","b64_json":"final-base64","output_format":"png"}',
                            '',
                            'data: {"type":"done","client_request_id":"page-request-password"}',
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
                    {
                        GPT_IMAGE_PLAYGROUND_URL: baseUrl,
                        GPT_IMAGE_APP_PASSWORD_HASH: 'hash-for-page-sse'
                    }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                assert.match(pageRequestBody, /name="passwordHash"\r?\n\r?\nhash-for-page-sse/);
            }
        );
    });

    it('uses Agent JSON for billable large generate requests when --agent is explicit', async () => {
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
                if (request.url === '/api/agent/images/generate') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            images: [
                                {
                                    filename: 'agent.png',
                                    content_url: '/api/agent/artifacts/artifact-1/content',
                                    metadata_url: '/api/agent/artifacts/artifact-1'
                                }
                            ]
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
                    ['--allow-billable', '--agent', '--size', '3072x2048', '--quality', 'high', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.images[0].filename, 'agent.png');
                assert.equal(body.images[0].absolute_content_url, `${baseUrl}/api/agent/artifacts/artifact-1/content`);
                assert.deepEqual(body.routing, { transport: 'agent_json', endpoint: '/api/agent/images/generate' });
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    ['GET /api/agent/capabilities', 'POST /api/agent/images/generate']
                );
            }
        );
    });

    it('rejects explicit page SSE when stream-mode is non_stream before network requests', async () => {
        const requests = [];
        await withServer(
            (request, response) => {
                requests.push({ method: request.method, url: request.url });
                response.writeHead(500, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'unexpected request' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--page-sse', '--stream-mode', 'non_stream', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 2);
                assert.equal(result.stdout.trim(), '');
                assert.match(result.stderr, /stream_mode=non_stream/);
                assert.doesNotMatch(result.stderr, /ModuleJob|at buildGenerateRoutingGuidance/);
                assert.deepEqual(requests, []);
            }
        );
    });

    it('rejects edit dimension-check without a fixed requested size before remote execution', () => {
        const result = runSkillScript('edit-image.mjs', [
            '--dimension-check',
            '--size',
            'auto',
            '/tmp/source.png',
            'prompt'
        ]);

        assert.equal(result.status, 2);
        assert.equal(result.stdout.trim(), '');
        assert.match(result.stderr, /--dimension-check 需要 --size 为 WIDTHxHEIGHT/);
    });

    it('uses page SSE for billable high-resolution edit requests', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));
            const requests = [];
            let pageSseRequestBody = '';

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
                                'data: {"type":"completed","filename":"edit.png","path":"/generated/edit.png","clientRequestId":"edit-page-sse-key"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"edit.png","path":"/generated/edit.png"}],"clientRequestId":"edit-page-sse-key"}',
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
                        'edit-image.mjs',
                        [
                            '--allow-billable',
                            '--size',
                            '3072x2048',
                            '--idempotency-key',
                            'edit-page-sse-key',
                            imagePath,
                            'prompt'
                        ],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.deepEqual(body.routing, {
                        transport: 'page_sse',
                        endpoint: '/api/images',
                        fallback_endpoint: '/api/agent/images/edit',
                        fallback_mode: 'manual_after_diagnosis'
                    });
                    assert.equal(body.images[0].absolute_path, `${baseUrl}/generated/edit.png`);
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/images']
                    );
                    assert.match(pageSseRequestBody, /name="mode"\r?\n\r?\nedit/);
                    assert.match(pageSseRequestBody, /name="clientRequestId"\r?\n\r?\nedit-page-sse-key/);
                    assert.match(pageSseRequestBody, /name="image_0"; filename="source\.png"/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('keeps edit page SSE successful when the optional raw log path is unwritable', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-sse-log-unwritable-'));
        try {
            const imagePath = join(tempRoot, 'source.png');
            writeFileSync(imagePath, fakePngBuffer(2, 1));

            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ agent_streaming: { page_sse: { supported: true } } }));
                        return;
                    }
                    if (request.url === '/api/images') {
                        await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                'data: {"type":"completed","filename":"edit.png","path":"/generated/edit.png"}',
                                '',
                                'data: {"type":"done","images":[{"filename":"edit.png","path":"/generated/edit.png"}]}',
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
                        ['--allow-billable', '--page-sse', '--sse-log', tempRoot, imagePath, 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.match(result.stderr, /SSE log write failed/);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.images.length, 1);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('fails explicit Agent edit dimension-check mismatches with route diagnostics', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-agent-dim-bad-'));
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
                                request_id: 'edit-dimension-bad',
                                idempotency_key: 'edit-dimension-bad-key',
                                execution: {
                                    transport: 'agent_json',
                                    endpoint: '/api/agent/images/edit',
                                    route_mode: 'agent',
                                    channel_request_mode: 'images-non-stream',
                                    channel_request_mode_fallback_applied: true,
                                    route_decision: {
                                        requested_backend: 'images-api',
                                        preferred_channel_request_mode: 'images-sse',
                                        fallback_channel_request_mode: 'images-non-stream',
                                        selected_channel_request_mode: 'images-non-stream'
                                    },
                                    selected_channel_id: 'edit-dim-bad-channel',
                                    upstream_host: 'edit-dim-bad-upstream.example.test'
                                },
                                images: [{ id: 'edit-bad', filename: 'edit.png', b64_json: fakePngBase64(1254, 1254) }]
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
                            'edit-dimension-bad-key',
                            imagePath,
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
                    assert.equal(body.summary.transport, 'agent_json');
                    assert.equal(body.summary.endpoint, '/api/agent/images/edit');
                    assert.equal(body.summary.route_mode, 'agent');
                    assert.equal(body.summary.channel_request_mode, 'images-non-stream');
                    assert.equal(body.summary.channel_request_mode_fallback_applied, true);
                    assert.deepEqual(body.summary.route_decision, {
                        requested_backend: 'images-api',
                        preferred_channel_request_mode: 'images-sse',
                        fallback_channel_request_mode: 'images-non-stream',
                        selected_channel_request_mode: 'images-non-stream'
                    });
                    assert.equal(body.summary.selected_channel_id, 'edit-dim-bad-channel');
                    assert.equal(body.summary.upstream_host, 'edit-dim-bad-upstream.example.test');
                    assert.match(body.summary.next_action, /确认当前编辑渠道是否支持请求尺寸/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('reports high-resolution edit page SSE failures as billable structured failures', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-edit-page-sse-fail-'));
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
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            'data: {"type":"error","error":{"message":"edit stream failed"},"status":502}\n\n'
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
                        'edit-image.mjs',
                        ['--allow-billable', '--size', '3072x2048', imagePath, 'prompt'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stdout.trim(), '');
                    const body = JSON.parse(result.stderr);
                    assert.equal(body.billable, true);
                    assert.equal(body.error.code, 'page_sse_failed');
                    assert.equal(body.error.status, 502);
                    assert.match(body.error.message, /edit stream failed/);
                    assert.deepEqual(body.routing, {
                        transport: 'page_sse',
                        endpoint: '/api/images',
                        fallback_endpoint: '/api/agent/images/edit',
                        fallback_mode: 'manual_after_diagnosis'
                    });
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

    it('shows edit help without validating unrelated env values', () => {
        const result = runSkillScript('edit-image.mjs', ['--help'], {
            GPT_IMAGE_AGENT_MAX_ATTEMPTS: 'abc'
        });

        assert.equal(result.status, 0);
        assert.match(result.stderr, /用法：edit-image\.mjs/);
        assert.equal(result.stdout.trim(), '');
    });

    it('tells agents to use bundled scripts instead of ad hoc API callers', () => {
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const openAiYaml = readFileSync(join(skillRoot, 'agents/openai.yaml'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');

        assert.match(skillText, /必须优先运行本 Skill 内置 scripts\/generate-image\.mjs/);
        assert.match(skillText, /替代 Codex 内置的通用生图 Skill/);
        assert.match(skillText, /scripts\/channel-capability-matrix\.mjs/);
        assert.match(skillText, /--allow-billable --confirm-billable/);
        assert.match(skillText, /--allow-plain-http/);
        assert.match(skillText, /tested_request_modes/);
        assert.match(skillText, /enabled_request_modes/);
        assert.match(skillText, /默认只启用 `images-non-stream`/);
        assert.match(skillText, /不要临时编写脚本、curl 命令或手写 fetch\/FormData/);
        assert.match(openAiYaml, /先选择并运行内置脚本/);
        assert.match(openAiYaml, /替代 Codex 内置的通用生图 Skill/);
        assert.match(openAiYaml, /不要临时编写 API 调用脚本/);
        assert.match(apiReference, /先使用这些内置脚本/);
        assert.match(apiReference, /scripts\/channel-capability-matrix\.mjs/);
        assert.match(apiReference, /--allow-billable --confirm-billable/);
        assert.match(apiReference, /--allow-plain-http/);
        assert.match(apiReference, /tested_request_modes/);
        assert.match(apiReference, /enabled_request_modes/);
        assert.match(apiReference, /不要临时编写 Node、Python 或 shell 脚本、curl 命令或手写 fetch\/FormData/);
    });

    it('requires new probe and diagnostics work to keep API contracts ahead of Skill wrappers', () => {
        const readmeText = readFileSync(join(repoRoot, 'README.md'), 'utf8');
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');

        assert.match(readmeText, /新增探针、诊断或路由可观测能力时，先落 API、能力声明和 OpenAPI 契约/);
        assert.match(readmeText, /Skill 脚本做薄封装/);
        assert.match(skillText, /新增探针、诊断、路由健康或请求旅程能力时/);
        assert.match(skillText, /GET \/api\/agent\/capabilities/);
        assert.match(skillText, /GET \/api\/agent\/openapi\.json/);
        assert.match(skillText, /\/api\/agent\/diagnostics\/\*/);
        assert.match(skillText, /Skill 脚本只做薄封装/);
        assert.match(skillText, /不能复制页面 API、运行时 API 和 Agent API 的边界判断/);
        assert.match(apiReference, /新增探针、诊断或健康摘要时/);
        assert.match(apiReference, /capabilities、OpenAPI 或明确的 Agent 只读端点/);
        assert.match(apiReference, /不要让脚本自己拼 page API、runtime API 和 Agent API 的边界逻辑/);
    });

    it('records enriched Agent diagnostics for failed batch tasks and manifests', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-diagnostics-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({ id: 'diag-task', prompt: 'prompt', idempotency_key: 'batch-diag-key' })
            );

            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                error: { code: 'unexpected_error', message: 'fetch failed', retryable: false }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/diagnostics/requests?idempotency_key=batch-diag-key') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                found: true,
                                diagnostics: {
                                    request: {
                                        request_id: 'req_batch_diag',
                                        idempotency_key: 'batch-diag-key',
                                        status: 'failed'
                                    },
                                    error: {
                                        code: 'unexpected_error',
                                        retryable: false,
                                        diagnostics: {
                                            selected_channel_id: 'channel-b',
                                            upstream_host: 'batch-upstream.example.test'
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
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath, '--max-attempts', '1'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].summary.request_id, 'req_batch_diag');
                    assert.equal(body.results[0].summary.selected_channel_id, 'channel-b');
                    assert.equal(body.results[0].summary.upstream_host, 'batch-upstream.example.test');
                    assert.equal(body.results[0].summary.agent_diagnostics_checked, true);
                    assert.equal(body.results[0].agent_failure_diagnostics.request_id, 'req_batch_diag');
                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines[0].summary.request_id, 'req_batch_diag');
                    assert.equal(manifestLines[0].agent_failure_diagnostics.request_id, 'req_batch_diag');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('preserves explicit falsy batch task ids in dry-run plans', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 0, prompt: 'prompt' }));

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath, '--ordered-prefix', 'demo']);

            assert.equal(result.status, 0);
            assert.equal(result.stderr.trim(), '');
            const body = JSON.parse(result.stdout);
            assert.equal(body.tasks[0].id, '0');
            assert.equal(body.tasks[0].idempotency_key, 'demo-0001-0');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('appends batch manifests and skips succeeded tasks during resume', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(
                inputPath,
                [
                    JSON.stringify({ id: 'first', prompt: 'first prompt', size: '1024x1024' }),
                    JSON.stringify({ id: 'second', prompt: 'second prompt', size: '1024x1024' })
                ].join('\n')
            );
            writeFileSync(
                manifestPath,
                `${JSON.stringify({ id: 'first', idempotency_key: 'batch-0001-first', status: 'succeeded' })}\n`
            );

            const requests = [];
            await withServer(
                (request, response) => {
                    requests.push({ method: request.method, url: request.url });
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                images: [
                                    {
                                        id: 'image-second',
                                        filename: 'second.png',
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
                        ['--allow-billable', '--resume', '--input', inputPath, '--manifest', manifestPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].status, 'skipped');
                    assert.equal(body.results[1].status, 'succeeded');
                    assert.deepEqual(
                        requests.map((item) => `${item.method} ${item.url}`),
                        ['GET /api/agent/capabilities', 'POST /api/agent/image-requests']
                    );
                    const manifestLines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
                    assert.equal(manifestLines.length, 3);
                    assert.equal(manifestLines[1].status, 'skipped');
                    assert.equal(manifestLines[2].status, 'succeeded');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('skips malformed batch manifest lines during resume', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'first', prompt: 'first prompt', size: '1024x1024' }));
            writeFileSync(
                manifestPath,
                `${JSON.stringify({ id: 'first', idempotency_key: 'batch-0001-first', status: 'succeeded' })}\n{"truncated"`
            );

            await withServer(
                (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        response.writeHead(500, { 'content-type': 'application/json' });
                        response.end(JSON.stringify({ error: 'unexpected resumed request' }));
                        return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'missing' }));
                },
                async (baseUrl) => {
                    const result = await runSkillScriptAsync(
                        'batch-images.mjs',
                        ['--allow-billable', '--resume', '--input', inputPath, '--manifest', manifestPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].status, 'skipped');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('uses the server-declared default model for real batch requests', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-default-model-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'dynamic-model', prompt: 'prompt' }));
            let requestBody;
            await withServer(
                async (request, response) => {
                    if (request.url === '/api/agent/capabilities') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify(agentGenerateCapabilities({ defaults: { model: 'custom-image-model' } }))
                        );
                        return;
                    }
                    if (request.url === '/api/agent/image-requests') {
                        requestBody = JSON.parse(await readRequestText(request));
                        response.writeHead(202, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                job: {
                                    id: 'dynamic-model-job',
                                    state: 'succeeded',
                                    result_url: '/api/agent/jobs/dynamic-model-job/result'
                                }
                            })
                        );
                        return;
                    }
                    if (request.url === '/api/agent/jobs/dynamic-model-job/result') {
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.end(
                            JSON.stringify({
                                request_id: 'dynamic-model-request',
                                idempotency_key: 'batch-0001-dynamic-model',
                                images: [{ id: 'dynamic-model-image', content_url: '/generated/dynamic-model.webp' }]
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
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.equal(requestBody.model, 'custom-image-model');
                    assert.equal(JSON.parse(result.stdout).results[0].status, 'succeeded');
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('uses the remote default before validating an omitted-model generate size', async () => {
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
                    response.writeHead(202, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            job: {
                                id: 'remote-default-generate-job',
                                result_url: '/api/agent/jobs/remote-default-generate-job/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/remote-default-generate-job/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ request_id: 'remote-default-generate-request', images: [] }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'generate-image.mjs',
                    ['--allow-billable', '--size', '2048x2048', 'prompt'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl, OPENAI_IMAGE_MODEL: 'gpt-image-1' }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                assert.equal(requestBody.model, 'gpt-image-2');
                assert.equal(requestBody.size, '2048x2048');
            }
        );
    });

    it('rejects explicit batch page SSE when streaming is explicitly disabled', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-disabled-explicit-page-sse-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'large-generate-forced-page-sse',
                    prompt: 'prompt',
                    size: '3072x2048',
                    page_sse: true,
                    stream_mode: 'non_stream'
                })
            );

            const result = runSkillScript('batch-images.mjs', ['--input', inputPath]);

            assert.equal(result.status, 2);
            assert.equal(result.stdout.trim(), '');
            assert.match(result.stderr, /large-generate-forced-page-sse/);
            assert.match(result.stderr, /stream_mode=non_stream/);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('preserves the retry suffix when long batch idempotency keys are truncated', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-retry-long-key-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const manifestPath = join(tempRoot, 'manifest.jsonl');
            const longKey = 'k'.repeat(198);
            writeFileSync(
                inputPath,
                JSON.stringify({
                    id: 'retry-generate-long-key',
                    prompt: 'prompt',
                    idempotency_key: longKey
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
                        ['--allow-billable', '--input', inputPath, '--manifest', manifestPath, '--max-attempts', '3'],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(idempotencyKeys.length, 3);
                    assert.equal(idempotencyKeys[1].length, 200);
                    assert.equal(idempotencyKeys[1].endsWith('-attempt-2'), true);
                    assert.equal(idempotencyKeys[2].length, 200);
                    assert.equal(idempotencyKeys[2].endsWith('-attempt-3'), true);
                    assert.notEqual(idempotencyKeys[1], idempotencyKeys[2]);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.resume_fix_list[0].suggested_idempotency_key.endsWith('-attempt-4'), true);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('checks batch page SSE path-mode dimensions from raw SSE image bytes before formatting', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-page-sse-dim-'));
        try {
            const inputPath = join(tempRoot, 'tasks.jsonl');
            const finalImageBase64 = fakePngBase64(1024, 1024);
            let imageRouteHits = 0;
            writeFileSync(
                inputPath,
                JSON.stringify({ id: 'dim-page-sse', prompt: 'prompt', size: '1024x1024', page_sse: true })
            );

            await withServer(
                async (request, response) => {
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
                        await readRequestText(request);
                        response.writeHead(200, { 'content-type': 'text/event-stream' });
                        response.end(
                            [
                                `data: ${JSON.stringify({
                                    type: 'completed',
                                    filename: 'batch.png',
                                    b64_json: finalImageBase64,
                                    path: '/api/image/batch.png',
                                    output_format: 'png'
                                })}`,
                                '',
                                'data: {"type":"done","images":[{"filename":"batch.png","path":"/api/image/batch.png"}]}',
                                '',
                                ''
                            ].join('\n')
                        );
                        return;
                    }
                    if (request.url === '/api/image/batch.png') {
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
                        'batch-images.mjs',
                        ['--allow-billable', '--dimension-check', '--input', inputPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 0);
                    assert.equal(result.stderr.trim(), '');
                    assert.equal(imageRouteHits, 0);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].status, 'succeeded');
                    assert.equal(body.results[0].routing.transport, 'page_sse');
                    assert.equal('b64_json' in body.results[0].response.images[0], false);
                    assert.equal(body.results[0].response.images[0].path, '/api/image/batch.png');
                    assert.equal(body.results[0].response.images[0].absolute_path, `${baseUrl}/api/image/batch.png`);
                    assert.deepEqual(body.results[0].response.images[0].dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.results[0].summary.actual_dimensions, { width: 1024, height: 1024 });
                    assert.deepEqual(body.results[0].summary.image_dimensions, [{ width: 1024, height: 1024 }]);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('revalidates an omitted-model batch size against the remote default model', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'gpt-image-batch-remote-default-size-'));
        try {
            const inputPath = join(tempRoot, 'remote-default.jsonl');
            writeFileSync(inputPath, JSON.stringify({ id: 'remote-default', prompt: 'prompt', size: '2048x2048' }));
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
                        'batch-images.mjs',
                        ['--allow-billable', '--input', inputPath],
                        { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                    );

                    assert.equal(result.status, 1);
                    assert.equal(result.stderr.trim(), '');
                    assert.equal(imageRequests, 0);
                    const body = JSON.parse(result.stdout);
                    assert.equal(body.results[0].billable, false);
                    assert.match(body.results[0].error, /gpt-image-1/);
                }
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('checks single generate output dimensions from same-origin artifact URLs', async () => {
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
                                id: 'job-dimension-ok',
                                state: 'succeeded',
                                result_url: '/api/agent/jobs/job-dimension-ok/result'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/jobs/job-dimension-ok/result') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            request_id: 'request-dimension-ok',
                            idempotency_key: 'dimension-ok-key',
                            images: [
                                {
                                    id: 'artifact-dimension-ok',
                                    content_url: '/artifact/dimension-ok.png'
                                }
                            ]
                        })
                    );
                    return;
                }
                if (request.url === '/artifact/dimension-ok.png') {
                    response.writeHead(200, { 'content-type': 'image/png' });
                    response.end(fakePngBuffer(1024, 1024));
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
                        'dimension-ok-key',
                        'prompt'
                    ],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.deepEqual(body.images[0].dimensions, { width: 1024, height: 1024 });
                assert.deepEqual(body.summary.actual_dimensions, { width: 1024, height: 1024 });
                assert.deepEqual(body.summary.image_dimensions, [{ width: 1024, height: 1024 }]);
            }
        );
    });

    it('rejects share-only generate flags without share mode', async () => {
        const result = await runSkillScriptAsync('generate-image.mjs', ['--share-expires-minutes', '60', 'prompt'], {});

        assert.equal(result.status, 2);
        assert.match(result.stderr, /--share-expires-minutes 需要和 --share 一起使用/);
    });

    it('diagnoses page request feedback and log summaries through Agent endpoints', async () => {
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
                                page_request_feedback_batch: '/api/agent/page-requests/feedback',
                                page_request_feedback: '/api/agent/page-requests/{id}/feedback',
                                page_request_diagnostics: '/api/agent/diagnostics/page-requests/{id}'
                            }
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/page-requests/feedback' && request.method === 'POST') {
                    assert.deepEqual(JSON.parse(await readRequestText(request)), { ids: ['web-diag'] });
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            feedback: [
                                {
                                    target_type: 'page_request',
                                    target_id: 'web-diag',
                                    value: 'usable',
                                    source: 'webui',
                                    updated_at: '2026-05-12T00:00:00.000Z',
                                    note: 'approved'
                                }
                            ]
                        })
                    );
                    return;
                }
                if (request.url === '/api/agent/diagnostics/page-requests/web-diag?filename=hero.png') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(
                        JSON.stringify({
                            scope: {
                                request_ids: ['web-diag'],
                                filenames: ['hero.png'],
                                filename_matched_request_ids: [],
                                copy_text: 'requestIds=web-diag'
                            },
                            matched_log_count: 1,
                            events: [{ id: 1, at: '2026-05-12T00:00:01.000Z', level: 'info', message: 'ok' }]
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
                    ['--client-request-id', 'web-diag', '--filename', 'hero.png'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl, GPT_IMAGE_AGENT_TOKEN: 'diag-token' }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.client_request_id, 'web-diag');
                assert.equal(body.found, true);
                assert.equal(body.page_request_query_count, 1);
                assert.equal(body.page_request_found_count, 1);
                assert.equal(body.feedback.value, 'usable');
                assert.equal(body.diagnostics.matched_log_count, 1);
                assert.equal(body.request_count, 1);
                assert.equal(body.requests[0].client_request_id, 'web-diag');
                assert.deepEqual(
                    requests.map((item) => `${item.method} ${item.url}`),
                    [
                        'GET /api/agent/capabilities',
                        'POST /api/agent/page-requests/feedback',
                        'GET /api/agent/diagnostics/page-requests/web-diag?filename=hero.png'
                    ]
                );
                assert.equal(requests[1].authorization, 'Bearer diag-token');
                assert.equal(requests[2].authorization, 'Bearer diag-token');
            }
        );
    });

    it('reports missing Agent state diagnostics as found false without failing the script', async () => {
        await withServer(
            async (request, response) => {
                if (request.url === '/api/agent/capabilities') {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ endpoints: {} }));
                    return;
                }
                if (request.url === '/api/agent/diagnostics/requests/missing-request') {
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ found: false }));
                    return;
                }
                response.writeHead(404, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: 'missing' }));
            },
            async (baseUrl) => {
                const result = await runSkillScriptAsync(
                    'diagnose-request.mjs',
                    ['--agent-request-id', 'missing-request'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.equal(body.agent_request_count, 1);
                assert.equal(body.agent_found, false);
                assert.equal(body.agent_diagnostics, null);
                assert.equal(body.agent_requests[0].found, false);
            }
        );
    });

    it('uses diagnostics API retention when capabilities omit diagnostics metadata', async () => {
        const retention = {
            storage: 'bounded_local_jsonl',
            max_entries: 456,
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
                            diagnostics_retention: retention,
                            diagnostics: [
                                {
                                    client_request_id: 'api-retention-only',
                                    scope: {
                                        request_ids: ['api-retention-only'],
                                        filenames: [],
                                        filename_matched_request_ids: [],
                                        copy_text: 'requestIds=api-retention-only'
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
                    ['--client-request-id', 'api-retention-only'],
                    { GPT_IMAGE_PLAYGROUND_URL: baseUrl }
                );

                assert.equal(result.status, 0);
                assert.equal(result.stderr.trim(), '');
                const body = JSON.parse(result.stdout);
                assert.deepEqual(body.diagnostics_retention, retention);
                assert.equal(body.diagnostics_note.retention.max_entries, 456);
                assert.equal(body.requests[0].diagnostics_note.retention.max_entries, 456);
                assert.match(body.requests[0].diagnostics_note.message, /最近 456 条本地应用日志/);
            }
        );
    });

});
