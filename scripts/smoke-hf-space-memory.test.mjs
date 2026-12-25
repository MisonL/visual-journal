import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const scriptPath = join(repoRoot, 'scripts/smoke-hf-space-memory.mjs');

describe('smoke-hf-space-memory.mjs 的启动参数形状', () => {
    it('docker run 必须同时声明回环发布与 compose 豁免，否则容器闸会打死冒烟', () => {
        // 入口闸（scripts/docker-entrypoint.mjs 的 assertContainerBindPolicy）在没有 APP_PASSWORD
        // 时只认「宿主机发布地址是回环」这一自我声明。这两个参数缺任何一个，容器直接拒绝启动，
        // 而 smoke:hf-space 不在 verify 的门禁表里（要真起 docker build，代价太高），
        // 上一轮就是这么让它在门禁全绿的情况下整条恒红：这里做静态形状守卫兜住同类回归。
        const source = readFileSync(scriptPath, 'utf8');
        assert.match(source, /['\"]-p['\"]/, 'docker run 参数里要有 -p');
        assert.match(
            source,
            /(?:^|[\s,[(])['"`]?-p['"`]?\s*,?\s*[`'"]?127\.0\.0\.1:\$\{hostPort\}:4783/,
            '宿主发布地址必须显式钉在回环（要匹配 docker 参数那一项，不能只看 baseUrl）'
        );
        assert.equal(
            (source.match(/['\"]-p['\"]/g) || []).length,
            1,
            '只允许一处端口发布，追加一个 0.0.0.0 的 -p 会绕过上面那条断言'
        );
        assert.match(source, /VJ_COMPOSE_DEPLOYMENT=true/, '必须声明这是 compose 式回环发布');
        assert.match(source, /VJ_BIND_HOST=127\.0\.0\.1/, '声明的绑址要与发布地址一致');
        // 上面几条都绑字面文本，换成 `--publish=0.0.0.0:...` 就能既满足 -p 计数又不触发回环断言。
        // 这条是语义兜底：任何非回环的端口发布形状都算回归（宿主侧 0.0.0.0 发布是本闸要防的形态）。
        // 端口发布只有 docker 参数里那一处，任何「<非回环>:<端口>:4783」形态都算回归。
        // 不再把 localhost 列进黑名单——它是回环名，而且脚本的 baseUrl 用它也合法，
        // 绑进断言只会造出与「宿主发布」无关的假红。
        assert.doesNotMatch(
            source,
            /[^.\w\d](0\.0\.0\.0|::|[a-z0-9.-]+\.example\.com):[\w$'"{}]*:?4783/,
            '不允许出现非回环的宿主端口发布写法'
        );
    });
});

describe('HF Space memory smoke script validation', () => {
    it('publishes the temporary container only on the IPv4 loopback interface', () => {
        const source = readFileSync(scriptPath, 'utf8');

        assert.match(source, /`127\.0\.0\.1:\$\{hostPort\}:4783`/);
        assert.doesNotMatch(source, /^\s*`\$\{hostPort\}:4783`,?$/m);
    });

    it('rejects invalid ready timeout values before Docker access', () => {
        const result = spawnSync(process.execPath, [scriptPath], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, HF_SPACE_SMOKE_READY_TIMEOUT_MS: '45s' }
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /HF_SPACE_SMOKE_READY_TIMEOUT_MS/);
        assert.match(result.stderr, /positive integer/);
        assert.equal(result.stdout.trim(), '');
    });

    it('rejects out-of-range host ports before Docker access', () => {
        const result = spawnSync(process.execPath, [scriptPath], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, HF_SPACE_SMOKE_PORT: '65536' }
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /HF_SPACE_SMOKE_PORT/);
        assert.match(result.stderr, /65535/);
        assert.equal(result.stdout.trim(), '');
    });

    it('reports the underlying spawn error when Docker is unavailable', () => {
        const result = spawnSync(process.execPath, [scriptPath], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, PATH: '' }
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /docker build/);
        assert.match(result.stderr, /failed to start/);
        assert.match(result.stderr, /ENOENT/);
    });
});
