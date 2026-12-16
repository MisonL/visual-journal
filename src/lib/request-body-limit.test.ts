import { REQUEST_TOO_LARGE_CODE, rejectOversizedRequestBody } from './request-body-limit';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function requestWithLength(contentLength?: string): Request {
    const headers = new Headers({ 'content-type': 'multipart/form-data; boundary=x' });
    if (contentLength !== undefined) headers.set('content-length', contentLength);
    return new Request('http://localhost/api/test', { method: 'POST', headers });
}

describe('rejectOversizedRequestBody', () => {
    it('passes when the declared length is within the limit', () => {
        assert.equal(rejectOversizedRequestBody(requestWithLength('1024'), 4096), null);
    });

    it('rejects a declared length above the limit with 413', async () => {
        const response = rejectOversizedRequestBody(requestWithLength('100000'), 4096);
        assert.ok(response);
        assert.equal(response.status, 413);
        assert.equal((await response.json()).code, REQUEST_TOO_LARGE_CODE);
    });

    it('leaves chunked requests without a length header to the parser', () => {
        assert.equal(rejectOversizedRequestBody(requestWithLength(), 4096), null);
    });

    it('passes a non-numeric header through to the parser', () => {
        assert.equal(rejectOversizedRequestBody(requestWithLength('not-a-number'), 4096), null);
    });
});
