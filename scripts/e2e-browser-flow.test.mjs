import { buildBrowserFlowScript, describeE2eFailure, extractBrowserPayload } from './e2e-browser-flow-utils.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

describe('browser end-to-end flow helpers', () => {
    it('reads the payload from stderr, where ego-browser prints script output', () => {
        const payload = extractBrowserPayload({
            stdout: 'banner line\n',
            stderr: '{"filled":true,"clicked":true}\n'
        });

        assert.deepEqual(payload, { filled: true, clicked: true });
    });

    it('ignores stray banners and keeps the last parsable object', () => {
        const payload = extractBrowserPayload({
            stdout: '',
            stderr: 'ego-browser v2\n{"step":1}\nnoise\n{"step":2}\n'
        });

        assert.deepEqual(payload, { step: 2 });
    });

    it('returns undefined when nothing parsable came back', () => {
        assert.equal(extractBrowserPayload({ stdout: 'nothing', stderr: 'here' }), undefined);
    });

    it('names every problem instead of failing on the first one', () => {
        const problems = describeE2eFailure({
            filled: false,
            clicked: false,
            result: { imageCards: 0, failed: true, historyVisible: false, src: '/api/image/missing.webp' },
            writtenToDisk: false,
            servedStatus: 500
        });

        assert.ok(problems.includes('找不到提示词输入框'));
        assert.ok(problems.includes('找不到生成按钮'));
        assert.ok(problems.includes('页面报告生成失败'));
        assert.ok(problems.includes('生成后没有出现图片卡片'));
        assert.ok(problems.some((problem) => problem.includes('图片没有写入运行目录')));
        assert.ok(problems.some((problem) => problem.includes('500')));
        assert.ok(problems.includes('历史区域不可见'));
        assert.ok(!problems.includes('生成后没有拿到图片地址'), '拿到地址时不该报缺地址');
    });

    it('reports no problems for a healthy run', () => {
        const problems = describeE2eFailure({
            filled: true,
            clicked: true,
            result: { imageCards: 3, failed: false, historyVisible: true, src: '/api/image/x.webp' },
            writtenToDisk: true,
            servedStatus: 200
        });

        assert.deepEqual(problems, []);
    });

    it('builds a script that fills the prompt and clicks generate', () => {
        const script = buildBrowserFlowScript({
            taskSpace: 'test space',
            appBaseUrl: 'http://127.0.0.1:1234',
            viewport: { width: 1440, height: 900 }
        });

        assert.match(script, /taskSpace\("test space"\)/);
        assert.match(script, /textarea/);
        assert.match(script, /生成/);
        assert.match(script, /1440/);
    });
});

describe('e2e 环境隔离', () => {
    it('启动被测服务时跳过 .env.local，避免打到真实上游', async () => {
        // 这个测试原本会继承仓库里的 .env.local：真实渠道配置的优先级高于
        // OPENAI_API_BASE_URL，于是「本地假上游」的端到端验证其实在打真实接口，
        // 既不是它想测的东西，还会真的产生费用。
        const source = await readFile(new URL('./e2e-browser-flow.mjs', import.meta.url), 'utf8');
        assert.match(source, /START_STANDALONE_SKIP_ENV_FILES: '1'/);
    });
});
