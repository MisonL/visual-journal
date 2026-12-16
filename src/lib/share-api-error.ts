type Translate = (key: string, values?: Record<string, string | number>) => string;

const translationKeyByErrorCode: Record<string, string> = {
    share_not_found: 'share.notFound',
    share_expired: 'share.expired',
    share_access_code_required: 'share.accessCodeRequired',
    share_access_denied: 'share.accessCodeInvalid',
    share_rate_limited: 'share.accessCodeRateLimited',
    rate_limited: 'share.createRateLimited',
    request_too_large: 'share.requestTooLarge'
};

export function resolveShareApiErrorMessage(value: unknown, t: Translate, fallbackKey: string): string {
    if (!isRecord(value) || typeof value.code !== 'string') return t(fallbackKey);
    const key = translationKeyByErrorCode[value.code] ?? fallbackKey;
    if (key === 'share.createRateLimited' && typeof value.retry_after_seconds === 'number') {
        return t('share.createRateLimitedWithWait', { seconds: Math.ceil(value.retry_after_seconds) });
    }
    return t(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
