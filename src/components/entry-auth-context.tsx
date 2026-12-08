'use client';

import * as React from 'react';

/**
 * 入口是否要求密码，由服务端在首屏渲染时就确定。
 *
 * 页面原先只有客户端 `fetch('/api/auth-status')` 一条路径拿到这个值，
 * 在水合完成、请求返回之前它是 `null`，而工作台整棵树又挂在
 * `isPasswordRequiredByBackend !== null` 这个判断上，于是服务端渲染出
 * 一个空 body：首屏要等 JS 下载、水合和一次网络往返才可能出现内容。
 *
 * 判定依据本来就是服务端环境变量（`APP_PASSWORD`），所以直接由根布局
 * 读出来传下去，初值就是布尔值而不是 `null`。客户端那次请求仍然保留，
 * 用于刷新和会话校验。
 */
const EntryAuthContext = React.createContext<boolean | null>(null);

export function EntryAuthProvider({
    passwordRequired,
    children
}: {
    passwordRequired: boolean;
    children: React.ReactNode;
}) {
    return <EntryAuthContext.Provider value={passwordRequired}>{children}</EntryAuthContext.Provider>;
}

/** 服务端首屏算出的入口密码要求；不在 Provider 内时返回 null，由调用方回退到客户端探测。 */
export function useServerPasswordRequired(): boolean | null {
    return React.useContext(EntryAuthContext);
}
