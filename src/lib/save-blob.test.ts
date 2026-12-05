import { isRestrictedWebView, saveBlob } from './save-blob';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function createLinkSpy() {
    const calls = { clicked: 0, removed: 0, href: '', download: '' };
    const link = {
        get href() {
            return calls.href;
        },
        set href(value: string) {
            calls.href = value;
        },
        get download() {
            return calls.download;
        },
        set download(value: string) {
            calls.download = value;
        },
        click() {
            calls.clicked += 1;
        },
        remove() {
            calls.removed += 1;
        }
    };
    return { link, calls };
}

const blob = new Blob(['x'], { type: 'image/png' });

describe('isRestrictedWebView', () => {
    it('recognises the containers whose download behaviour differs', () => {
        assert.equal(isRestrictedWebView('Mozilla/5.0 MicroMessenger/8.0.49'), true);
        assert.equal(isRestrictedWebView('Mozilla/5.0 wxwork/4.1'), true);
        assert.equal(isRestrictedWebView('Mozilla/5.0 DingTalk/7.6'), true);
        assert.equal(isRestrictedWebView('Mozilla/5.0 Lark/7.20'), true);
        assert.equal(isRestrictedWebView('Mozilla/5.0 Feishu/7.20'), true);
    });

    it('leaves ordinary browsers alone', () => {
        assert.equal(isRestrictedWebView('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1'), false);
        assert.equal(isRestrictedWebView('Mozilla/5.0 (Linux; Android 14) Chrome/120'), false);
    });
});

describe('saveBlob', () => {
    it('prefers the share sheet so restricted WebViews can save at all', async () => {
        const shared: string[] = [];
        const { link, calls } = createLinkSpy();

        const result = await saveBlob(blob, 'image.png', {
            userAgent: 'Mozilla/5.0 MicroMessenger/8.0.49',
            navigator: {
                canShare: () => true,
                share: async (data) => {
                    shared.push(`files=${data.files?.length}`);
                }
            },
            createFile: (data, name) => ({ name, blob: data }) as unknown as File,
            createLink: () => link,
            createObjectUrl: () => 'blob:fake',
            revokeObjectUrl: () => {}
        });

        assert.equal(result, 'shared');
        assert.deepEqual(shared, ['files=1']);
        assert.equal(calls.clicked, 0, '分享成功后不该再触发下载');
    });

    it('keeps the plain download on desktop even though Chrome can share files', async () => {
        const shared: string[] = [];
        const { link, calls } = createLinkSpy();

        const result = await saveBlob(blob, 'image.png', {
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120 Safari/537.36',
            navigator: {
                canShare: () => true,
                share: async () => {
                    shared.push('called');
                }
            },
            createFile: () => ({}) as unknown as File,
            createLink: () => link,
            attachLink: () => {},
            createObjectUrl: () => 'blob:fake',
            revokeObjectUrl: () => {}
        });

        // 桌面点下载就该直接落盘，别弹系统分享面板。
        assert.equal(result, 'downloaded');
        assert.deepEqual(shared, []);
        assert.equal(calls.clicked, 1);
    });

    it('falls back to a download when the browser cannot share files', async () => {
        const { link, calls } = createLinkSpy();

        const result = await saveBlob(blob, 'image.png', {
            userAgent: 'Mozilla/5.0 MicroMessenger/8.0.49',
            navigator: { canShare: () => false, share: async () => {} },
            createFile: () => ({}) as unknown as File,
            createLink: () => link,
            attachLink: () => {},
            createObjectUrl: () => 'blob:fake',
            revokeObjectUrl: () => {}
        });

        assert.equal(result, 'downloaded');
        assert.equal(calls.clicked, 1);
        assert.equal(calls.href, 'blob:fake');
        assert.equal(calls.download, 'image.png');
        assert.equal(calls.removed, 1);
    });

    it('treats a cancelled share as done instead of downloading as well', async () => {
        const { link, calls } = createLinkSpy();

        const result = await saveBlob(blob, 'image.png', {
            userAgent: 'Mozilla/5.0 MicroMessenger/8.0.49',
            navigator: {
                canShare: () => true,
                share: async () => {
                    throw new DOMException('cancelled', 'AbortError');
                }
            },
            createFile: () => ({}) as unknown as File,
            createLink: () => link,
            createObjectUrl: () => 'blob:fake',
            revokeObjectUrl: () => {}
        });

        assert.equal(result, 'shared');
        assert.equal(calls.clicked, 0);
    });

    it('retries through the download path when sharing fails outright', async () => {
        const { link, calls } = createLinkSpy();

        const result = await saveBlob(blob, 'image.png', {
            navigator: {
                canShare: () => true,
                share: async () => {
                    throw new Error('share unavailable');
                }
            },
            createFile: () => ({}) as unknown as File,
            createLink: () => link,
            attachLink: () => {},
            createObjectUrl: () => 'blob:fake',
            revokeObjectUrl: () => {}
        });

        assert.equal(result, 'downloaded');
        assert.equal(calls.clicked, 1);
    });

    it('reports failure so the caller can tell the user instead of doing nothing', async () => {
        const result = await saveBlob(blob, 'image.png', {
            navigator: {},
            createObjectUrl: () => 'blob:fake',
            revokeObjectUrl: () => {},
            createLink: () => {
                throw new Error('blocked');
            }
        });

        assert.equal(result, 'failed');
    });
});
