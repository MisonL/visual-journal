/**
 * 保存文件的统一出口。
 *
 * 内置 WebView（微信、企业微信、钉钉、飞书）普遍不支持 <a download> 下载 blob，
 * 点了没有任何反应。这些容器一般都实现了 Web Share API，所以优先走分享面板，
 * 拿不到再退回普通下载。
 */
export type SaveBlobResult = 'shared' | 'downloaded' | 'failed';

export interface ShareNavigator {
    canShare?: (data: { files?: File[] }) => boolean;
    share?: (data: { files?: File[]; title?: string }) => Promise<void>;
}

export interface SaveBlobDependencies {
    userAgent?: string;
    navigator?: ShareNavigator;
    createFile?: (blob: Blob, filename: string) => File;
    createLink?: () => {
        href: string;
        download: string;
        click(): void;
        remove(): void;
    };
    attachLink?: (link: { remove(): void }) => void;
    createObjectUrl?: (blob: Blob) => string;
    revokeObjectUrl?: (url: string) => void;
}

const RESTRICTED_WEBVIEW_PATTERN = /MicroMessenger|wxwork|WeCom|DingTalk|Lark|Feishu/i;

/** 微信/企业微信/钉钉/飞书的内置浏览器，下载行为与普通浏览器不同。 */
export function isRestrictedWebView(userAgent: string): boolean {
    return RESTRICTED_WEBVIEW_PATTERN.test(userAgent);
}

export async function saveBlob(
    blob: Blob,
    filename: string,
    dependencies: SaveBlobDependencies = {}
): Promise<SaveBlobResult> {
    const shareNavigator = dependencies.navigator ?? (globalThis.navigator as ShareNavigator | undefined);
    const userAgent = dependencies.userAgent ?? globalThis.navigator?.userAgent ?? '';
    const createFile = dependencies.createFile ?? ((data: Blob, name: string) => new File([data], name));
    const createObjectUrl = dependencies.createObjectUrl ?? ((data: Blob) => URL.createObjectURL(data));
    const revokeObjectUrl = dependencies.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));

    const canShareFiles = Boolean(shareNavigator?.canShare && shareNavigator.share);
    // 只在确定的内置 WebView 里走分享：桌面 Chrome 也实现了 share，
    // 但它会弹出系统分享面板，把「点一下就存到下载目录」的体验改坏。
    const triesShareFirst = canShareFiles && isRestrictedWebView(userAgent);

    if (triesShareFirst) {
        const outcome = await shareFile(blob, filename, shareNavigator!, createFile);
        if (outcome !== 'unavailable') return outcome;
    }

    const url = createObjectUrl(blob);
    try {
        const link = dependencies.createLink
            ? dependencies.createLink()
            : (document.createElement('a') as unknown as {
                  href: string;
                  download: string;
                  click(): void;
                  remove(): void;
              });
        link.href = url;
        link.download = filename;
        if (dependencies.attachLink) {
            dependencies.attachLink(link);
        } else {
            document.body.appendChild(link as unknown as Node);
        }
        link.click();
        link.remove();
        return 'downloaded';
    } catch {
        // 下载通道被容器拦掉时，分享面板是最后一根稻草。
        if (!triesShareFirst && canShareFiles) {
            const outcome = await shareFile(blob, filename, shareNavigator!, createFile);
            if (outcome !== 'unavailable') return outcome;
        }
        return 'failed';
    } finally {
        // 立刻 revoke 会让部分浏览器拿不到内容，留一点时间。
        setTimeout(() => revokeObjectUrl(url), 150);
    }
}

async function shareFile(
    blob: Blob,
    filename: string,
    shareNavigator: ShareNavigator,
    createFile: (blob: Blob, filename: string) => File
): Promise<'shared' | 'unavailable'> {
    const file = createFile(blob, filename);
    try {
        if (!shareNavigator.canShare?.({ files: [file] })) return 'unavailable';
        await shareNavigator.share?.({ files: [file], title: filename });
        return 'shared';
    } catch (error) {
        // 用户主动取消分享不算失败，也不能再弹一次下载。
        if (error instanceof DOMException && error.name === 'AbortError') return 'shared';
        return 'unavailable';
    }
}
