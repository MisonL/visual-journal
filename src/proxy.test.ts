import { config, proxy } from './proxy';
import { NextRequest } from 'next/server';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * 这个文件必须留在 src/ 下：放在仓库根时 Next 根本不会把它登记成
 * middleware，头就发不出去，而策略字符串本身依然是对的。
 */
describe('content security policy middleware', () => {
    it('attaches the nonce-bound policy to the response', () => {
        const response = proxy(new NextRequest('http://localhost/'));

        const header = response.headers.get('Content-Security-Policy');
        assert.ok(header, 'response must carry a content security policy');
        assert.match(header, /default-src 'self'/);
        assert.match(header, /object-src 'none'/);
        assert.match(header, /frame-ancestors 'self'/);
        assert.match(header, /'nonce-[a-f0-9]{32}'/);
        assert.match(header, /'strict-dynamic'/);
    });

    it('uses a fresh nonce per request', () => {
        const first = proxy(new NextRequest('http://localhost/')).headers.get('Content-Security-Policy');
        const second = proxy(new NextRequest('http://localhost/')).headers.get('Content-Security-Policy');

        assert.ok(first && second);
        assert.notEqual(first, second);
    });

    it('covers document routes and skips static assets', () => {
        assert.deepEqual(config.matcher, ['/((?!_next/static|_next/image|favicon.ico).*)']);
        // Next 用 path-to-regexp 匹配整段路径，这里同样把模板锚定后再判定。
        const anchored = new RegExp(`^${String(config.matcher[0])}$`);

        assert.equal(anchored.test('/'), true);
        assert.equal(anchored.test('/api/images'), true);
        assert.equal(anchored.test('/api/image/x.webp'), true);
        assert.equal(anchored.test('/_next/static/chunk.js'), false);
        assert.equal(anchored.test('/_next/image'), false);
        assert.equal(anchored.test('/favicon.ico'), false);
    });
});
