import { redactErrorText } from './redact-text';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('redactErrorText', () => {
    it('redacts the full Bearer token alphabet including base64 characters', () => {
        // RFC 6750 token68 允许 + / = ~：只匹配 [A-Za-z0-9._-] 会把后半段原样漏进日志。
        assert.equal(redactErrorText('Authorization: Bearer abc+/xyz~def='), 'Authorization: Bearer ***');
        assert.equal(redactErrorText('Bearer aGVsbG8td29ybGQ='), 'Bearer ***');
    });

    it('redacts credential values by key name even without a known prefix', () => {
        assert.equal(
            redactErrorText('{"authorization":"SuperSecretValue123","model":"gpt-image-2"}'),
            '{"authorization":"***","model":"gpt-image-2"}'
        );
        assert.equal(redactErrorText('apiKey=SuperSecretValue12 failed'), 'apiKey=*** failed');
        assert.equal(redactErrorText('password: hunter2hunter2'), 'password: ***');
        // 带空格的口令值也要整体抹掉，只截到第一个空格等于没脱敏。
        assert.equal(redactErrorText('password: my secret value here'), 'password: ***');
    });

    it('redacts absolute paths from arbitrary roots but keeps API routes readable', () => {
        assert.equal(redactErrorText('cannot read /workspace/tmp/out.png here'), 'cannot read <path> here');
        assert.equal(redactErrorText('open EACCES C:\\\\Users\\\\me\\\\out.png'), 'open EACCES <path>');
        assert.equal(redactErrorText('POST /api/images returned 429'), 'POST /api/images returned 429');
    });

    it('keeps the known provider key formats redacted', () => {
        assert.equal(redactErrorText('key sk-ABCDEFGHIJKL leaked'), 'key sk-*** leaked');
        assert.equal(redactErrorText('Google AIzaSyA1234567890abcdefghij'), 'Google AIza***');
    });
});
