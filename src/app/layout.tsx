import './globals.css';
import { EntryAuthProvider } from '@/components/entry-auth-context';
import { ThemeProvider } from '@/components/theme-provider';
import { I18nProvider } from '@/lib/i18n';
import { LOCALE_COOKIE_NAME, resolveLocaleFromCookie, translateForLocale } from '@/lib/i18n-locale';
import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';

/**
 * 标题和描述按请求的语言输出。
 *
 * 原来是静态导出的中文常量：英文用户看到的标签页标题、分享卡片和搜索引擎
 * 摘要全是中文。语言偏好存在 cookie 里，服务端才读得到。
 */
export async function generateMetadata(): Promise<Metadata> {
    const locale = resolveLocaleFromCookie((await cookies()).get(LOCALE_COOKIE_NAME)?.value);
    return {
        title: translateForLocale(locale, 'meta.title'),
        description: translateForLocale(locale, 'meta.description'),
        icons: {
            icon: '/favicon.svg'
        }
    };
}

export { viewport } from './viewport-config';

export default async function RootLayout({
    children
}: Readonly<{
    children: React.ReactNode;
}>) {
    const nonce = (await headers()).get('x-nonce') ?? undefined;
    // 与 /api/auth-status 同源：入口是否需要密码只取决于服务端环境变量。
    // 在这里算出来传给客户端，首屏就不必等水合后再发一次请求才知道答案。
    const passwordRequired = Boolean(process.env.APP_PASSWORD?.trim());
    const initialLocale = resolveLocaleFromCookie((await cookies()).get(LOCALE_COOKIE_NAME)?.value);
    return (
        <html lang={initialLocale} suppressHydrationWarning>
            <body className='antialiased'>
                <ThemeProvider
                    attribute='class'
                    defaultTheme='light'
                    enableSystem={false}
                    disableTransitionOnChange
                    nonce={nonce}>
                    <I18nProvider initialLocale={initialLocale}>
                        <EntryAuthProvider passwordRequired={passwordRequired}>{children}</EntryAuthProvider>
                    </I18nProvider>
                </ThemeProvider>
            </body>
        </html>
    );
}
