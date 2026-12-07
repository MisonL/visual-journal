import { selectAgentChannelCredential } from './agent-channel-request-mode';
import { AgentApiError } from './api-error-response';
import { createChannelRouter, parseChannelPoolConfig } from './channel-router';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('agent channel selection errors', () => {
    it('reports an all-channels cooldown as retryable with the wait window', () => {
        const config = parseChannelPoolConfig({
            OPENAI_CHANNEL_1_ID: 'cooling',
            OPENAI_CHANNEL_1_API_KEYS: 'configured'
        });
        const credential = config.credentials[0];
        assert.ok(credential);
        let currentTime = 1000;
        const router = createChannelRouter({
            ...config,
            now: () => currentTime,
            failureCooldownEnabled: true,
            failureCooldownMs: 60_000
        });
        router.reportFailure(credential, {
            scope: 'channel',
            reason: { at: currentTime, scope: 'channel', status: 429 }
        });
        currentTime += 1;

        try {
            selectAgentChannelCredential({
                router,
                headers: new Headers(),
                requestModePlan: {
                    imageBackend: 'images-api',
                    preferred: 'images-non-stream',
                    candidates: ['images-non-stream']
                }
            });
            assert.fail('expected a selection error');
        } catch (error) {
            assert.ok(error instanceof AgentApiError);
            assert.equal(error.code, 'channel_unavailable');
            assert.equal(error.retryable, true);
            assert.ok((error.retryAfterSeconds ?? 0) >= 59, `retryAfterSeconds=${error.retryAfterSeconds}`);
        }
    });
});
