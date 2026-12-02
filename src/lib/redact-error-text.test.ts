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
        const redacted = redactErrorText('Authorization: Bearer abcdefghijklmnop1234 was rejected');
        assert.doesNotMatch(redacted, /abcdefghijklmnop1234/);
        assert.match(redacted, /Bearer \*\*\*/);
    });

    it('leaves ordinary upstream wording alone', () => {
        const message = 'The model gpt-image-2 does not support size 4096x4096.';
        assert.equal(redactErrorText(message), message);
    });
});
