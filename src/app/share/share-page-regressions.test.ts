import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

describe('share page regressions', () => {
    it('gives the access-code field a durable accessible label and form semantics', async () => {
        const source = await readFile(new URL('./[token]/page.tsx', import.meta.url), 'utf8');

        assert.match(source, /<Label\s+htmlFor='share-page-access-code'>/);
        assert.match(source, /id='share-page-access-code'/);
        assert.match(source, /name='accessCode'/);
        assert.match(source, /autoComplete='current-password'/);
        assert.match(source, /share\.accessCodeRequiredHint/);
        assert.match(source, /aria-describedby=\{/);
        assert.match(source, /accessCode\.trim\(\)\.length === 0 \? 'share-page-access-code-hint' : undefined/);
        assert.match(source, /id='share-page-access-code-hint'/);
        assert.match(source, /if \(accessCode\.trim\(\)\.length === 0\) \{\s*return;\s*\}/);
    });

    it('maps share API error codes to localized messages instead of rendering API error text', async () => {
        const source = await readFile(new URL('./[token]/page.tsx', import.meta.url), 'utf8');

        assert.match(source, /resolveShareApiErrorMessage/);
        assert.match(source, /resolveShareApiErrorMessage\(body, t, 'share\.loadFailed'\)/);
        assert.match(source, /resolveShareApiErrorMessage\(imageBody, t, 'share\.unlockFailed'\)/);
        assert.doesNotMatch(source, /body\.error/);
        assert.doesNotMatch(source, /imageBody\.error/);
    });
});
