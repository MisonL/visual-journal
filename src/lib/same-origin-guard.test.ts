import { isCrossSiteRequest } from './same-origin-guard';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function request(headers: Record<string, string>): Request {
    return new Request('http://127.0.0.1:4783/api/images', { method: 'POST', headers });
}

describe('same origin guard', () => {
    it('lets requests without an Origin header through', () => {
        // curl、服务端互调、Agent 调用都不带 Origin，不能因此被拦。
        assert.equal(isCrossSiteRequest(request({ host: '127.0.0.1:4783' })), false);
    });

    it('lets the app call itself', () => {
        assert.equal(isCrossSiteRequest(request({ host: '127.0.0.1:4783', origin: 'http://127.0.0.1:4783' })), false);
    });

    it('rejects another site driving the local port', () => {
        assert.equal(isCrossSiteRequest(request({ host: '127.0.0.1:4783', origin: 'https://evil.example.com' })), true);
    });

    it('rejects opaque origins', () => {
        assert.equal(isCrossSiteRequest(request({ host: '127.0.0.1:4783', origin: 'null' })), true);
    });

    it('honours the forwarded host behind a proxy', () => {
        assert.equal(
            isCrossSiteRequest(
                request({ 'x-forwarded-host': 'journal.example.com', origin: 'https://journal.example.com' })
            ),
            false
        );
        assert.equal(
            isCrossSiteRequest(
                request({ 'x-forwarded-host': 'journal.example.com', origin: 'https://other.example.com' })
            ),
            true
        );
    });
});
