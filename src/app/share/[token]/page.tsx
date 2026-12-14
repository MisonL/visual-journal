'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useI18n } from '@/lib/i18n';
import { resolveShareApiErrorMessage } from '@/lib/share-api-error';
import { buildShareApiPath } from '@/lib/share-route-paths';
import { Loader2 } from 'lucide-react';
import Image from 'next/image';
import * as React from 'react';

type ShareMetadata = {
    token: string;
    sourceFilename: string;
    mimeType: string;
    sizeBytes: number;
    createdAt: string;
    expiresAt: string | null;
    accessCodeRequired: boolean;
    expired: boolean;
};

class SharePageUserError extends Error {}

function resolveSharePageUserErrorMessage(error: unknown, fallback: string): string {
    return error instanceof SharePageUserError ? error.message : fallback;
}

export default function SharePage({ params }: { params: Promise<{ token: string }> }) {
    const { t } = useI18n();
    const resolvedParams = React.use(params);
    const token = resolvedParams.token;
    const [metadata, setMetadata] = React.useState<ShareMetadata | null>(null);
    const [accessCode, setAccessCode] = React.useState('');
    const [imageUrl, setImageUrl] = React.useState<string | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [isLoading, setIsLoading] = React.useState(true);
    const [isUnlocking, setIsUnlocking] = React.useState(false);
    const imageUrlRef = React.useRef<string | null>(null);

    React.useEffect(() => {
        let active = true;
        const loadMetadata = async () => {
            setIsLoading(true);
            setError(null);
            try {
                const response = await fetch(buildShareApiPath({ pathname: window.location.pathname, token }));
                const body: unknown = await response.json().catch(() => null);
                if (!response.ok) {
                    throw new SharePageUserError(resolveShareApiErrorMessage(body, t, 'share.loadFailed'));
                }
                if (active) {
                    const nextMetadata = body as ShareMetadata;
                    setMetadata(nextMetadata);
                    if (!nextMetadata.expired && !nextMetadata.accessCodeRequired) {
                        const imageResponse = await fetch(
                            buildShareApiPath({ pathname: window.location.pathname, token, suffix: 'content' }),
                            {
                                method: 'POST',
                                headers: { 'content-type': 'application/json' },
                                body: JSON.stringify({})
                            }
                        );
                        if (!imageResponse.ok) {
                            const imageBody: unknown = await imageResponse.json().catch(() => null);
                            throw new SharePageUserError(
                                resolveShareApiErrorMessage(imageBody, t, 'share.unlockFailed')
                            );
                        }
                        if (!imageResponse.headers.get('content-type')?.startsWith('image/')) {
                            throw new SharePageUserError(t('share.unlockFailed'));
                        }
                        const blob = await imageResponse.blob();
                        const nextUrl = URL.createObjectURL(blob);
                        if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
                        imageUrlRef.current = nextUrl;
                        setImageUrl(nextUrl);
                    }
                }
            } catch (err) {
                if (active) setError(resolveSharePageUserErrorMessage(err, t('share.loadFailed')));
            } finally {
                if (active) setIsLoading(false);
            }
        };

        void loadMetadata();
        return () => {
            active = false;
        };
    }, [token, t]);

    React.useEffect(() => {
        return () => {
            if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
        };
    }, []);

    const loadImage = React.useCallback(async () => {
        setIsUnlocking(true);
        setError(null);
        try {
            const response = await fetch(
                buildShareApiPath({ pathname: window.location.pathname, token, suffix: 'content' }),
                {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(accessCode.trim() ? { accessCode: accessCode.trim() } : {})
                }
            );
            if (!response.ok) {
                const body: unknown = await response.json().catch(() => null);
                throw new SharePageUserError(resolveShareApiErrorMessage(body, t, 'share.unlockFailed'));
            }
            if (!response.headers.get('content-type')?.startsWith('image/')) {
                throw new SharePageUserError(t('share.unlockFailed'));
            }
            const blob = await response.blob();
            const nextUrl = URL.createObjectURL(blob);
            if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
            imageUrlRef.current = nextUrl;
            setImageUrl(nextUrl);
        } catch (err) {
            setError(resolveSharePageUserErrorMessage(err, t('share.unlockFailed')));
        } finally {
            setIsUnlocking(false);
        }
    }, [accessCode, t, token]);

    return (
        <main className='bg-background text-foreground flex min-h-dvh items-center justify-center p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))]'>
            <section className='w-full max-w-3xl space-y-4'>
                <div>
                    <h1 className='text-2xl font-semibold'>{t('share.pageTitle')}</h1>
                    {metadata ? <p className='text-muted-foreground mt-2 text-sm'>{metadata.sourceFilename}</p> : null}
                </div>
                {isLoading ? (
                    <p role='status' aria-live='polite' className='text-muted-foreground'>
                        {t('share.loading')}
                    </p>
                ) : null}
                {error ? (
                    <p role='alert' className='text-destructive text-sm'>
                        {error}
                    </p>
                ) : null}
                {metadata?.expired ? (
                    <p role='alert' className='text-destructive text-sm'>
                        {t('share.expired')}
                    </p>
                ) : null}
                {metadata && metadata.accessCodeRequired && !imageUrl && !metadata.expired ? (
                    <form
                        className='max-w-sm space-y-2'
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (accessCode.trim().length === 0) {
                                return;
                            }
                            void loadImage();
                        }}>
                        <Label htmlFor='share-page-access-code'>{t('share.accessCode')}</Label>
                        <div className='flex flex-col gap-2 sm:flex-row'>
                            <Input
                                id='share-page-access-code'
                                name='accessCode'
                                aria-describedby={
                                    accessCode.trim().length === 0 ? 'share-page-access-code-hint' : undefined
                                }
                                value={accessCode}
                                onChange={(event) => setAccessCode(event.target.value)}
                                placeholder={t('share.accessCodePlaceholder')}
                                type='password'
                                autoComplete='current-password'
                                spellCheck={false}
                            />
                            <Button
                                type='submit'
                                className='min-h-11 sm:min-h-9'
                                disabled={isUnlocking || accessCode.trim().length === 0}>
                                {isUnlocking ? <Loader2 aria-hidden='true' className='h-4 w-4 animate-spin' /> : null}
                                {t('share.unlock')}
                            </Button>
                        </div>
                        {accessCode.trim().length === 0 ? (
                            <p id='share-page-access-code-hint' className='text-muted-foreground text-xs'>
                                {t('share.accessCodeRequiredHint')}
                            </p>
                        ) : null}
                    </form>
                ) : null}
                {imageUrl ? (
                    <div className='border-border bg-muted relative aspect-square w-full overflow-hidden rounded-md border'>
                        <Image
                            src={imageUrl}
                            alt={metadata?.sourceFilename || t('share.imageAlt')}
                            fill
                            className='object-contain'
                            unoptimized
                        />
                    </div>
                ) : null}
            </section>
        </main>
    );
}
