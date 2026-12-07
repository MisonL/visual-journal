import { planComposeFailureRecovery, buildDockerComposeArgs } from './deploy-local.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('deploy-local compose failure recovery', () => {
    it('starts the container again when compose left it stopped', () => {
        // 这是我们真实踩到的场景：stop 阶段守护进程没收到退出事件，
        // 容器被杀掉，新容器没起来，服务停机。
        const plan = planComposeFailureRecovery({ containerExists: true, containerRunning: false });
        assert.equal(plan.action, 'start');
        assert.match(plan.hint, /停机/);
    });

    it('leaves a running container alone but tells you to check it', () => {
        const plan = planComposeFailureRecovery({ containerExists: true, containerRunning: true });
        assert.equal(plan.action, 'none');
        assert.match(plan.hint, /仍在运行/);
    });

    it('does not pretend to recover when there is no container at all', () => {
        const plan = planComposeFailureRecovery({ containerExists: false, containerRunning: false });
        assert.equal(plan.action, 'none');
        assert.match(plan.hint, /没有可用容器/);
    });

    it('keeps the wait flag so a healthy deploy still fails fast when the service is not up', () => {
        const args = buildDockerComposeArgs({});
        assert.ok(args.includes('--wait'));
        assert.ok(args.includes('--force-recreate'));
    });
});
