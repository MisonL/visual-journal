import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
    allowedDevOrigins: ['127.0.0.1'],
    output: 'standalone',
    // 不对外宣告框架版本，少给扫描器一条线索。
    poweredByHeader: false,
    // 注意：Turbopack 构建下这个排除项不生效（实测 16.5.1 仍全量输出），
    // 真正清理产物靠 scripts/patch-standalone-runtime.mjs；这里留着是为了将来换回
    // webpack 构建时仍然排除运行期数据目录。
    outputFileTracingExcludes: {
        '*': ['./generated-images/**/*', './artifacts/**/*', './dist/**/*', './.next/cache/**/*']
    },
    async headers() {
        return [
            {
                source: '/(.*)',
                headers: [
                    { key: 'X-Content-Type-Options', value: 'nosniff' },
                    // 强制后续访问走 HTTPS。浏览器只在 HTTPS 响应上采纳这条，本地 http 调试不受影响。
                    { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
                    // 页面 meta 已经声明 noindex，这里补响应头，覆盖非 HTML 路径。
                    { key: 'X-Robots-Tag', value: 'noindex' },
                    { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
                    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
                    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' }
                ]
            }
        ];
    }
};

export default nextConfig;
