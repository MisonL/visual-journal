import { assertDeployPreflight, runDeployPreflight } from './deploy-preflight.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const okResult = { ok: true, stdout: '{"ok":true}' };

describe('deploy preflight', () => {
    it('runs every check and reports success', () => {
        const calls = [];
        const result = runDeployPreflight({
            run: (command, args) => {
                calls.push(`${command} ${args.join(' ')}`);
                return okResult;
            }
        });

        assert.equal(result.ok, true);
        assert.deepEqual(calls, [
            'npm run version:check',
            'npm run install-scripts:check',
            'npm run npm-install-policy:check',
            'npm run dependencies:check'
        ]);
    });

    it('stops at the first failing check and names it', () => {
        const calls = [];
        const result = runDeployPreflight({
            run: (command, args) => {
                calls.push(args.join(' '));
                if (args.includes('install-scripts:check')) {
                    return { ok: false, status: 1, stdout: '', stderr: '{"ok":false,"stale":["esbuild@0.28.1"]}' };
                }
                return okResult;
            }
        });

        assert.equal(result.ok, false);
        assert.equal(result.step, 'install-scripts:check');
        assert.match(result.output, /stale/);
        // 失败之后不应该继续跑后面的检查，也不该碰 Docker 或 Space。
        assert.deepEqual(calls, ['run version:check', 'run install-scripts:check']);
    });

    it('throws with the failing step so a deploy cannot continue', () => {
        assert.throws(
            () =>
                assertDeployPreflight({
                    run: () => ({ ok: false, status: 1, stdout: 'boom', stderr: '' })
                }),
            /部署前检查失败（version:check）/
        );
    });
});
