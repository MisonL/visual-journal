import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER_DIR = path.join(REPO_ROOT, '.next', 'server');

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

function readFileSyncSafe(filePath) {
    try {
        readFileSync(filePath);
        return true;
    } catch {
        return false;
    }
}
