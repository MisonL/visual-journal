import {
    MAX_SHARE_CREATIONS_PER_WINDOW,
    SHARE_CREATION_WINDOW_MS,
    isShareCreationAllowed,
    recordShareCreation,
    resetShareCreationLimitsForTests,
    resolveShareCreationKey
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

    it('reads the forwarding headers in order and falls back to local', () => {
        const request = new Request('http://localhost/api/shares', {
            headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' }
        });
        assert.equal(resolveShareCreationKey(request), '9.9.9.9');
        assert.equal(resolveShareCreationKey(new Request('http://localhost/api/shares')), 'local');
    });
});
