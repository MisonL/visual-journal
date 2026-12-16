import { clearAuthAttempts, enforceAuthAttemptLimit, recordAuthFailure } from '@/lib/auth-attempt-limit';
import { readBoundedJsonBody } from '@/lib/bounded-json-body';
import { PAGE_PASSWORD_AUTH_ERROR_CODES } from '@/lib/page-password-auth';
import { buildAccessCookie, verifyPasswordHash } from '@/lib/server-runtime';
import { NextRequest, NextResponse } from 'next/server';

type AuthVerifyRequestBody = {
    passwordHash?: string;
};

export async function POST(request: NextRequest) {
    const appPassword = process.env.APP_PASSWORD?.trim();
    if (!appPassword) {
        return NextResponse.json({ authenticated: true, passwordRequired: false });
    }

    // 共享口令只有一层 SHA-256，没有次数限制就能被字典刷开。
    const rateLimited = enforceAuthAttemptLimit(request);
    if (rateLimited) return rateLimited;

    // 合法 body 只有 {passwordHash: <64 hex>}，约 80 字节；这里是无鉴权端点，
    // 不设上限的话前 10 次尝试的任意大 body 都会真的被解析进内存。
    const parsedBody = await readBoundedJsonBody(request, 4096);
    if (!parsedBody.ok) {
        if (parsedBody.reason === 'too_large') {
            return NextResponse.json({ error: '请求正文过大。' }, { status: 413 });
        }
        return NextResponse.json({ authenticated: false, error: 'Invalid request body.' }, { status: 400 });
    }
    const requestBody = parsedBody.value as AuthVerifyRequestBody;
    if (requestBody === null || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
        return NextResponse.json({ authenticated: false, error: 'Invalid request body.' }, { status: 400 });
    }

    const clientPasswordHash = requestBody.passwordHash;
    if (typeof clientPasswordHash !== 'string' || !clientPasswordHash) {
        // 缺哈希不算失败尝试：否则空 body 连发就能把全局桶打满、锁死所有登录者。
        return NextResponse.json(
            {
                authenticated: false,
                error: 'Unauthorized: Invalid access code.',
                code: PAGE_PASSWORD_AUTH_ERROR_CODES.missing
            },
            { status: 401 }
        );
    }
    if (!verifyPasswordHash(clientPasswordHash, appPassword)) {
        recordAuthFailure(request);
        return NextResponse.json(
            {
                authenticated: false,
                error: 'Unauthorized: Invalid access code.',
                code: PAGE_PASSWORD_AUTH_ERROR_CODES.invalid
            },
            { status: 401 }
        );
    }

    clearAuthAttempts(request);
    const response = NextResponse.json({ authenticated: true, passwordRequired: true });
    const accessCookie = buildAccessCookie(appPassword, request.headers);
    response.cookies.set(accessCookie.name, accessCookie.value, accessCookie.options);
    return response;
}
