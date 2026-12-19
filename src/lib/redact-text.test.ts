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
        // key=value 允许值里带空格（`password=my secret value`）：宁可把这行后面的
        // 文字一起抹掉，也不能只抹到第一个空格把口令后半段留在日志里。
        assert.equal(redactErrorText('apiKey=SuperSecretValue12 failed'), 'apiKey=***');
        assert.equal(redactErrorText('password: hunter2hunter2'), 'password: ***');
        // 带空格的口令值也要整体抹掉，只截到第一个空格等于没脱敏。
        assert.equal(redactErrorText('password: my secret value here'), 'password: ***');
    });

    it('redacts absolute paths from arbitrary roots but keeps API routes readable', () => {
        assert.equal(redactErrorText('cannot read /workspace/tmp/out.png here'), 'cannot read <path> here');
        assert.equal(redactErrorText('open EACCES C:\\\\Users\\\\me\\\\out.png'), 'open EACCES <path>');
        assert.equal(redactErrorText('POST /api/images returned 429'), 'POST /api/images returned 429');
    });

    it('redacts Basic and short Bearer credentials but keeps API routes readable', () => {
        assert.equal(redactErrorText('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: Basic ***');
        assert.equal(redactErrorText('Bearer abc123'), 'Bearer ***');
        assert.equal(redactErrorText('password=my secret value here'), 'password=***');
        assert.equal(redactErrorText('GET /api/v1/openapi.json returned 200'), 'GET /api/v1/openapi.json returned 200');
        // 标点出现在值开头/中间也不能截断：password=hunter2!backup、!leading。
        assert.equal(redactErrorText('password=hunter2!backup'), 'password=***');
        assert.equal(redactErrorText('password=!leading'), 'password=***');
        // 1~3 个字符的 Bearer token 同样是凭据，不能因为短就放过。
        assert.equal(redactErrorText('Authorization: Bearer x'), 'Authorization: Bearer ***');
        assert.equal(redactErrorText('Authorization: Basic YQ=='), 'Authorization: Basic ***');
        assert.equal(redactErrorText('password: ab'), 'password: ***');
        assert.equal(redactErrorText('password: p@ss,w0rd'), 'password: ***');
        // RFC 7616 Digest 参数列表整体抹掉，不能只换掉 "Digest username="。
        assert.equal(
            redactErrorText('Authorization: Digest username="alice", response="0123456789abcdef0123456789abcdef"'),
            'Authorization: Digest ***'
        );
        // 引号里含转义引号也不能提前收尾把后面的 response 参数漏出来。
        assert.equal(
            redactErrorText('Authorization: Digest username="a\\"b", response="0123456789abcdef0123456789abcdef"'),
            'Authorization: Digest ***'
        );
    });

    it('keeps the known provider key formats redacted', () => {
        assert.equal(redactErrorText('key sk-ABCDEFGHIJKL leaked'), 'key sk-*** leaked');
        assert.equal(redactErrorText('Google AIzaSyA1234567890abcdefghij'), 'Google AIza***');
    });
});
