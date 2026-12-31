import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

test('brace expansion compatibility facade supports legacy CommonJS consumers', () => {
    const braceExpansion = require('brace-expansion');

    assert.equal(typeof braceExpansion, 'function');
    assert.equal(typeof braceExpansion.expand, 'function');
    assert.deepEqual(braceExpansion('image-{a,b}.png'), ['image-a.png', 'image-b.png']);
    assert.deepEqual(braceExpansion.expand('image-{a,b}.png'), ['image-a.png', 'image-b.png']);
});

test('brace expansion compatibility facade supports current ESM consumers', async () => {
    const braceExpansion = await import('brace-expansion');

    assert.equal(typeof braceExpansion.default, 'function');
    assert.equal(typeof braceExpansion.expand, 'function');
    assert.ok(braceExpansion.EXPANSION_MAX > 0);
    assert.deepEqual(braceExpansion.expand('image-{a,b}.png', { max: 1 }), ['image-a.png']);
});

test('brace expansion compatibility facade supports installed minimatch consumer versions', () => {
    const sortImportsRequire = createRequire(require.resolve('@trivago/prettier-plugin-sort-imports/package.json'));
    const typeScriptEstreeRequire = createRequire(require.resolve('@typescript-eslint/typescript-estree/package.json'));
    const eslintRequire = createRequire(require.resolve('eslint/package.json'));

    // minimatch 3 直接把函数当默认导出，10 起改成 { minimatch } 对象。
    // 这里两个形状都接受：断言的是花括号展开对已安装的消费者可用，
    // 而不是锁死某个主版本的导出形状。三份都从各自依赖树里解析：
    // 仓库根有没有被 npm 提升出某一份，取决于安装顺序，不能当成断言前提。
    const matches = (moduleExport) => {
        const matcher = typeof moduleExport === 'function' ? moduleExport : moduleExport.minimatch;
        assert.equal(typeof matcher, 'function');
        return matcher('src/image.ts', 'src/*.{ts,tsx}');
    };

    assert.equal(matches(eslintRequire('minimatch')), true);
    assert.equal(matches(sortImportsRequire('minimatch')), true);
    assert.equal(matches(typeScriptEstreeRequire('minimatch')), true);
});
