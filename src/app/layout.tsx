import './globals.css';
import { EntryAuthProvider } from '@/components/entry-auth-context';
import { ThemeProvider } from '@/components/theme-provider';
import { I18nProvider } from '@/lib/i18n';
import type { Metadata } from 'next';
import { headers } from 'next/headers';

export const metadata: Metadata = {
    title: '图像手记 | AI 图像创作工作台',
    description: '图像手记是用于生成、编辑和管理图像的 AI 图像创作工作台。',
    icons: {
        icon: '/favicon.svg'
    }
};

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
    return (
        <html lang='zh-CN' suppressHydrationWarning>
            <body className='antialiased'>
                <ThemeProvider
                    attribute='class'
                    defaultTheme='light'
                    enableSystem={false}
                    disableTransitionOnChange
                    nonce={nonce}>
                    <I18nProvider>
                        <EntryAuthProvider passwordRequired={passwordRequired}>{children}</EntryAuthProvider>
                    </I18nProvider>
                </ThemeProvider>
            </body>
        </html>
    );
}
