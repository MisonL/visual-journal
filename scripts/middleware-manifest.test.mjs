import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER_DIR = path.join(REPO_ROOT, '.next', 'server');
const ARTIFACT_CHECK_ENV = 'VJ_CHECK_BUILD_ARTIFACTS';

// 产物断言只有在「刚构建完」的前提下才有意义：`.next` 可能是上次被中断的构建留下的半成品，
// 里面没有 CSP 串。所以 `npm test` 默认不查产物，只有 build 之后的那一步显式设
// `VJ_CHECK_BUILD_ARTIFACTS=1`（verify.mjs 的 middleware-manifest 步骤，以及 CI 里 build 之后跑这条的
// 那个步骤）。
export function shouldCheckBuildArtifacts(env = process.env) {
    return env[ARTIFACT_CHECK_ENV] === '1';
}

function collectJavaScriptFiles(root) {
    const files = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) files.push(full);
        }
    };
    walk(root);
    return files;
}

describe('production middleware build', () => {
    it('keeps the CSP middleware inside the app directory', () => {
        // Next 只在 src/ 下按约定查找 proxy/middleware：放在仓库根时构建根本
        // 不会登记它，头发不出去、安全检查静默消失，而策略字符串测试仍然全绿。
        assert.equal(readFileSyncSafe(path.join(REPO_ROOT, 'src', 'proxy.ts')), true);
        assert.equal(readFileSyncSafe(path.join(REPO_ROOT, 'proxy.ts')), false, 'proxy.ts 不能在仓库根');
    });

    it('compiles the policy into the server output instead of dropping it', async (t) => {
        if (!shouldCheckBuildArtifacts()) {
            t.skip(`未设 ${ARTIFACT_CHECK_ENV}=1，跳过产物检查（npm test 不保证 .next 是刚构建的）`);
            return;
        }
        const exists = await stat(SERVER_DIR).then(
            () => true,
            () => false
        );
        if (!exists) {
            t.skip('尚未构建，跳过产物检查');
            return;
        }
        // middleware-manifest.json 在 Turbopack 构建里可能是空的，不能当作
        // 依据；真正要证明的是「策略代码进了服务端产物」。
        const carriers = collectJavaScriptFiles(SERVER_DIR).filter((file) =>
            readFileSync(file, 'utf8').includes('frame-ancestors')
        );
        assert.equal(carriers.length > 0, true, '服务端产物里找不到内容安全策略');
    });
});

describe('产物检查的开关', () => {
    it('npm test 默认不查 .next，只有显式 VJ_CHECK_BUILD_ARTIFACTS=1 才查', () => {
        // 这条断言要求 .next/server 是刚构建出来的：构建被打断时会留下没有 CSP 的半成品，
        // 让 npm test 里的产物用例假红（实测 verify r192：test 步 2428 pass / 1 fail，
        // 失败点 scripts/middleware-manifest.test.mjs:46；随后 build 后同一条通过，
        // 日志 /tmp/vj-r192-verify.log）。所以只有 build 之后的那一步才允许查产物。
        assert.equal(shouldCheckBuildArtifacts({}), false);
        assert.equal(shouldCheckBuildArtifacts({ VJ_CHECK_BUILD_ARTIFACTS: '1' }), true);
        assert.equal(shouldCheckBuildArtifacts({ VJ_CHECK_BUILD_ARTIFACTS: 'true' }), false);
    });

    it('产物用例先看开关，再看 .next 是否存在', () => {
        const self = readFileSync(fileURLToPath(import.meta.url), 'utf8');
        const gate = self.indexOf('if (!shouldCheckBuildArtifacts())');
        const statAt = self.indexOf('await stat(SERVER_DIR)');
        assert.ok(gate !== -1, '产物用例必须有开关判断');
        assert.ok(statAt !== -1 && gate < statAt, '开关判断必须早于产物存在性检查');
    });
});

function readFileSyncSafe(filePath) {
    try {
        readFileSync(filePath);
        return true;
    } catch {
        return false;
    }
}
