import { readPasswordDialogCopy } from './password-dialog-copy';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const table: Record<string, string> = {
    'password.configure': '配置访问码',
    'password.required': '需要访问码',
    'password.initialDescription': '设置用于访问页面的访问码。',
    'password.retryDescription': '服务器要求访问码，或上一次访问码不正确。请输入访问码后继续。',
    'password.entryDescription': '请输入访问码以使用图像手记服务。'
};
const translate = (key: string) => table[key] ?? key;

describe('password dialog copy', () => {
    it('asks for the existing code on the entry lock instead of offering to configure one', () => {
        const copy = readPasswordDialogCopy('entry', translate);
        assert.equal(copy.title, '需要访问码');
        assert.equal(copy.description, '请输入访问码以使用图像手记服务。');
    });

    it('keeps the configure wording for first-time setup', () => {
        const copy = readPasswordDialogCopy('initial', translate);
        assert.equal(copy.title, '配置访问码');
        assert.equal(copy.description, '设置用于访问页面的访问码。');
    });

    it('explains the retry after a rejected code', () => {
        const copy = readPasswordDialogCopy('retry', translate);
        assert.equal(copy.title, '需要访问码');
        assert.equal(copy.description, '服务器要求访问码，或上一次访问码不正确。请输入访问码后继续。');
    });
});
