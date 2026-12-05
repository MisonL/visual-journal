#!/usr/bin/env node

import { pickFailureOutput, runCommand } from './command-center-utils.mjs';
import { fileURLToPath } from 'node:url';

// 检查必须对着仓库跑：从别的工作目录调部署脚本时，process.cwd() 下面没有
// package.json，会把「检查失败」误报成依赖问题。
export const DEPLOY_PREFLIGHT_ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * 部署前先跑仓库自己的快速检查。
 *
 * 这些检查读的是 package.json / package-lock.json，几秒就能跑完；而同样的
 * 约束在 Dockerfile 里要到构建镜像时才会遇到。漏跑的结果是等十几分钟、
 * 镜像构建失败，Space 还会先被推上去卡在 BUILD_ERROR。提前失败便宜得多。
 */
export const DEPLOY_PREFLIGHT_PLAN = [
    { name: 'version:check', args: ['run', 'version:check'] },
    { name: 'install-scripts:check', args: ['run', 'install-scripts:check'] },
    { name: 'npm-install-policy:check', args: ['run', 'npm-install-policy:check'] },
    { name: 'dependencies:check', args: ['run', 'dependencies:check'] }
];

export function runDeployPreflight(options = {}) {
    const run = options.run ?? runCommand;
    const plan = options.plan ?? DEPLOY_PREFLIGHT_PLAN;

    for (const step of plan) {
        const result = run('npm', step.args, {
            cwd: options.cwd ?? DEPLOY_PREFLIGHT_ROOT,
            timeoutMs: options.timeoutMs ?? 120000
        });
        if (!result.ok) {
            return {
                ok: false,
                step: step.name,
                output: pickFailureOutput(result)
            };
        }
    }

    return { ok: true, steps: plan.map((step) => step.name) };
}

export function assertDeployPreflight(options = {}) {
    const result = runDeployPreflight(options);
    if (result.ok) return result;

    throw new Error(`部署前检查失败（${result.step}）：\n${result.output}`);
}
