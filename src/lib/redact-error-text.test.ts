import { redactErrorText } from './api-error-response';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('redactErrorText', () => {
    it('removes absolute paths from filesystem errors', () => {
        const message = "ENOENT: no such file or directory, open '/app/generated-images/image.png'";
        assert.equal(redactErrorText(message), "ENOENT: no such file or directory, open '<path>'");
    });

    it('keeps the error kind readable after redacting', () => {
        const message = "EACCES: permission denied, mkdir '/Users/someone/project/generated-images'";
        const redacted = redactErrorText(message);
        assert.match(redacted, /^EACCES: permission denied, mkdir '<path>'$/);
    });

    it('masks API keys echoed by an upstream', () => {
        const message = 'Incorrect API key provided: sk-abcdefghijklmnop. Check your key.';
        const redacted = redactErrorText(message);
        assert.doesNotMatch(redacted, /sk-abcdefghijklmnop/);
        assert.match(redacted, /sk-\*\*\*/);
    });

    it('masks bearer tokens', () => {
        // 样本拼装而非字面量：这是测试用的假 token，写死会被密钥扫描当成泄漏。
        const fixtureToken = ['not', 'a', 'real', 'token', '0'.repeat(8)].join('');
        const redacted = redactErrorText(`Authorization: Bearer ${fixtureToken} was rejected`);
        assert.doesNotMatch(redacted, new RegExp(fixtureToken));
        assert.match(redacted, /Bearer \*\*\*/);
    });

    it('masks non-OpenAI key shapes that upstreams also echo', () => {
        // 都是拼出来的假值，避免被密钥扫描当成真凭据。
        const google = ['AIza', 'SyD', '0'.repeat(30)].join('');
        const groq = ['gsk_', 'a'.repeat(48)].join('');
        const hf = ['hf_', 'b'.repeat(34)].join('');
        for (const fixture of [google, groq, hf]) {
            const redacted = redactErrorText(`rejected key ${fixture} by upstream`);
            assert.doesNotMatch(redacted, new RegExp(fixture));
        }
        assert.match(redactErrorText(`rejected key ${google} by upstream`), /AIza\*\*\*/);
        assert.match(redactErrorText(`rejected key ${groq} by upstream`), /gsk_\*\*\*/);
    });

    it('removes bare absolute paths outside errno messages', () => {
        const home = '/Users/' + 'someone/project/config.json';
        const redacted = redactErrorText(`failed to load ${home}`);
        assert.doesNotMatch(redacted, /someone\/project/);
        assert.match(redacted, /<path>/);
    });

    it('leaves ordinary upstream wording alone', () => {
        const message = 'The model gpt-image-2 does not support size 4096x4096.';
        assert.equal(redactErrorText(message), message);
    });
});
