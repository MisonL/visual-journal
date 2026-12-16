export type CreateImageShareClientValues = {
    accessCode: string;
    expiresInMinutes: number | null;
};

type CreateImageShareFromBlobOptions = {
    filename: string;
    blob: Blob;
    values: CreateImageShareClientValues;
    accessRefreshErrorMessage: string;
    createFailedMessage: string;
    /** 429 且服务端给出秒数时的文案（可选，未提供则退回 createFailedMessage）。 */
    rateLimitMessage?: (retryAfterSeconds: number) => string;
    refreshImageAccessCookie: () => Promise<boolean>;
    pageUrl?: string;
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

function resolveShareUrlForPage(url: string, pageUrl: string | undefined, createFailedMessage: string): string {
    if (!pageUrl) return url;
    try {
        const page = new URL(pageUrl);
        const share = new URL(url, page);
        if (share.origin !== page.origin) throw new Error('share URL origin mismatch');
        return share.toString();
    } catch {
        throw new Error(createFailedMessage);
    }
}

export async function createImageShareFromBlob(options: CreateImageShareFromBlobOptions): Promise<{ url: string }> {
    if (!(await options.refreshImageAccessCookie())) {
        throw new Error(options.accessRefreshErrorMessage);
    }

    const form = new FormData();
    form.set('sourceFilename', options.filename);
    form.set('image', new File([options.blob], options.filename, { type: options.blob.type || 'image/png' }));

    const accessCode = options.values.accessCode.trim();
    if (accessCode) {
        form.set('accessCode', accessCode);
    }
    if (typeof options.values.expiresInMinutes === 'number') {
        form.set('expiresInMinutes', String(options.values.expiresInMinutes));
    }

    let response: Response;
    try {
        response = await (options.fetchImpl ?? fetch)('/api/shares', { method: 'POST', body: form });
    } catch {
        throw new Error(options.createFailedMessage);
    }
    const body = (await response.json().catch(() => ({}))) as {
        url?: unknown;
        code?: unknown;
        retry_after_seconds?: unknown;
    };
    if (!response.ok) {
        // 创建限额 429 带秒数：能告诉用户等多久就别只说「创建失败」。
        if (
            body.code === 'rate_limited' &&
            typeof body.retry_after_seconds === 'number' &&
            Number.isFinite(body.retry_after_seconds) &&
            options.rateLimitMessage
        ) {
            throw new Error(options.rateLimitMessage(Math.ceil(body.retry_after_seconds)));
        }
        throw new Error(options.createFailedMessage);
    }
    if (typeof body.url !== 'string' || !body.url) {
        throw new Error(options.createFailedMessage);
    }

    return { url: resolveShareUrlForPage(body.url, options.pageUrl, options.createFailedMessage) };
}
