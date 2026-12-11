import {
    MAX_SHARE_CREATIONS_PER_WINDOW,
    SHARE_CREATION_WINDOW_MS,
    isShareCreationAllowed,
    recordShareCreation,
    resetShareCreationLimitsForTests,
    resolveShareCreationKey,
    tryConsumeShareCreation
} from './share-creation-limit';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

beforeEach(() => resetShareCreationLimitsForTests());

describe('share creation limit', () => {
    it('allows creations up to the window limit and then refuses', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            assert.equal(isShareCreationAllowed('1.2.3.4', now), true, `第 ${index + 1} 次应放行`);
            recordShareCreation('1.2.3.4', now);
        }

        assert.equal(isShareCreationAllowed('1.2.3.4', now), false);
    });

    it('refills once the window has passed', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            recordShareCreation('1.2.3.4', now);
        }
        assert.equal(isShareCreationAllowed('1.2.3.4', now), false);
        assert.equal(isShareCreationAllowed('1.2.3.4', now + SHARE_CREATION_WINDOW_MS + 1), true);
    });

    it('counts each caller separately', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            recordShareCreation('1.2.3.4', now);
        }
        assert.equal(isShareCreationAllowed('1.2.3.4', now), false);
        assert.equal(isShareCreationAllowed('5.6.7.8', now), true);
    });

    it('takes the trusted hop instead of the client controlled leftmost value', () => {
        // 客户端可以随便写最左边的 XFF：换一个就换一个桶，配额等于没有。
        const spoofed = new Request('http://localhost/api/shares', {
            headers: { 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }
        });
        assert.equal(resolveShareCreationKey(spoofed, { VJ_TRUSTED_PROXY_HOPS: '1' }), '9.9.9.9');
        // 没有转发头时统一归桶，避免靠伪造 header 绕开配额。
        assert.equal(resolveShareCreationKey(new Request('http://localhost/api/shares'), {}), 'unknown');
    });

    it('consumes the slot at check time so a burst cannot slip through one window', () => {
        const now = 1_700_000_000_000;
        for (let index = 0; index < MAX_SHARE_CREATIONS_PER_WINDOW; index += 1) {
            assert.equal(tryConsumeShareCreation('9.9.9.9', now), true, `第 ${index + 1} 次应放行`);
        }
        assert.equal(tryConsumeShareCreation('9.9.9.9', now), false);
    });
});
