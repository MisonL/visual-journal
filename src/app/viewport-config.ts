import type { Viewport } from 'next';

/**
 * viewportFit: 'cover' 是 env(safe-area-inset-*) 生效的前提。
 * 少了它，刘海屏上那几条底部留白全部算成 0，操作条会被 Home 指示条压住。
 *
 * 单独放在这个模块里，是为了让测试能直接断言这些值，
 * 不用把整棵 layout（依赖 next/headers 和全局样式）拖进来。
 */
export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
    viewportFit: 'cover',
    themeColor: [
        { media: '(prefers-color-scheme: light)', color: '#f7f8fa' },
        { media: '(prefers-color-scheme: dark)', color: '#1e222a' }
    ]
};
