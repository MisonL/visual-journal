import { createLogThrottle } from './log-throttle';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('createLogThrottle', () => {
    it('lets one log through per window per key', () => {
        const throttle = createLogThrottle(60_000);
        assert.equal(throttle.shouldLog(), true);
        for (let index = 0; index < 50; index += 1) {
            assert.equal(throttle.shouldLog(), false);
        }
        // 不同 key 互不影响。
        assert.equal(throttle.shouldLog('other'), true);
    });
});
