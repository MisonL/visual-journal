import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// 这些头是部署在 HTTPS 边缘后面的前提：不加载配置就验证，等于没验证。
async function readGlobalHeaders(): Promise<Map<string, string>> {
    const config = (await import('../../next.config')).default;
    const rules = (await config.headers?.()) ?? [];
    const globalRule = rules.find((rule) => rule.source === '/(.*)');
    assert.ok(globalRule, '缺少覆盖全部路径的响应头规则');
    return new Map(globalRule.headers.map((header) => [header.key.toLowerCase(), header.value]));
}

describe('security headers', () => {
    it('sends HSTS so a downgraded first request cannot stick', async () => {
        const headers = await readGlobalHeaders();
        const value = headers.get('strict-transport-security');
        assert.ok(value, '缺少 Strict-Transport-Security');
        assert.match(value, /max-age=\d{7,}/);
        assert.doesNotMatch(value, /includeSubDomains|preload/, '共享域名下不要扩大作用范围');
    });

    it('keeps the response from advertising the framework', async () => {
        const config = (await import('../../next.config')).default;
        assert.equal(config.poweredByHeader, false);
    });

    it('keeps the baseline sniffing and framing guards', async () => {
        const headers = await readGlobalHeaders();
        assert.equal(headers.get('x-content-type-options'), 'nosniff');
        assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');
        assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
        assert.equal(headers.get('x-robots-tag'), 'noindex');
    });
});
