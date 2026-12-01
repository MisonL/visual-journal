/**
 * 浏览器端到端流程助手（纯函数，供 CLI 与测试共用）。
 *
 * 单独拆出来是因为脚本自身是入口：一被 import 就会跑起整个流程，
 * 而这些判定逻辑需要被测试直接覆盖。
 */

/** 从 ego-browser 的输出里取出结果对象；它的脚本输出写在 stderr。 */
export function extractBrowserPayload({ stdout = '', stderr = '' } = {}) {
    const lines = [stdout, stderr]
        .join('\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

    for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (!lines[index].startsWith('{')) continue;
        try {
            return JSON.parse(lines[index]);
        } catch {
            // 不是结果行，继续往前找。
        }
    }
    return undefined;
}

/**
 * 汇总一次失败的完整原因，而不是报第一个就退出：
 * 出问题时用户需要一次看到全部门槛是哪些没过。
 */
export function describeE2eFailure(input) {
    const problems = [];
    const result = input.result || {};
    if (!input.filled) problems.push('找不到提示词输入框');
    if (!input.clicked) problems.push('找不到生成按钮');
    if (result.failed) problems.push('页面报告生成失败');
    if (!result.imageCard && result.imageCards < 1) problems.push('生成后没有出现图片卡片');
    if (!result.src) {
        problems.push('生成后没有拿到图片地址');
    } else {
        if (!input.writtenToDisk) problems.push('图片没有写入运行目录');
        if (input.servedStatus !== 200) problems.push(`/api/image 返回 ${input.servedStatus ?? '无响应'}`);
    }
    if (!result.historyVisible) problems.push('历史区域不可见');
    return problems;
}

/** 生成注入浏览器的脚本；固定待注入的字符串，方便测试断言。 */
export function buildBrowserFlowScript(input) {
    const { taskSpace: space, appBaseUrl, prompt = '一只红色的小圆点' } = input;
    const { width = 1440, height = 900 } = input.viewport || {};
    return `
const task = await taskSpace(${JSON.stringify(space)});
const page = (await task.pages())[0];
await page.cdp("Emulation.setDeviceMetricsOverride", { width: ${width}, height: ${height}, deviceScaleFactor: 1, mobile: false });
await page.goto(${JSON.stringify(`${appBaseUrl}/`)}, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(18000);
const filled = await page.evaluate(() => {
  const ta = document.querySelector('textarea');
  if (!ta) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, ${JSON.stringify(prompt)});
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
});
const clicked = await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim().startsWith('生成'));
  if (!btn) return false;
  btn.click();
  return true;
});
await page.waitForTimeout(25000);
const result = await page.evaluate(() => {
  const imgs = Array.from(document.querySelectorAll('img')).filter((i) => (i.getAttribute('src') || '').includes('/api/image/'));
  const text = document.body.innerText || '';
  return {
    imageCards: imgs.length,
    src: imgs[0] ? imgs[0].getAttribute('src') : null,
    failed: text.includes('生成失败'),
    historyVisible: text.includes('最近生成')
  };
});
console.log(JSON.stringify({ filled, clicked, result }));
`;
}

export function buildCloseBrowserScript(space) {
    return `try { const t = await taskSpace(${JSON.stringify(space)}); await t.finish({ keep: [] }); } catch {}`;
}
