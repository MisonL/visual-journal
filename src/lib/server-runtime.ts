import { appLogger } from './app-logger';
import type { ValidOutputFormat } from './image-request-utils';
import { CHINESE_POSITIVE_INTEGER_MESSAGES, readPositiveIntegerFromEnv } from './positive-integer-config.mjs';
import crypto from 'crypto';
import path from 'path';

export type FilenameClock = () => number;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const ACCESS_TOKEN_PATTERN = /^v1\.(\d{13})\.([a-f0-9]{64})$/i;
const DEFAULT_OUTPUT_DIR = ['generated', 'images'].join('-');
const SAFE_OUTPUT_DIR_PATTERN = /^[a-zA-Z0-9._/-]+$/;
const ONE_DAY_SECONDS = 24 * 60 * 60;
const ONE_DAY_MS = ONE_DAY_SECONDS * 1000;
const ACCESS_TOKEN_CLOCK_SKEW_MS = 60 * 1000;

export function readOutputDirEnv(
    env: Record<string, string | undefined>,
    fieldName = 'IMAGE_OUTPUT_DIR',
    cwd = process.cwd()
): string {
    const value = env[fieldName]?.trim();
    if (!value) return DEFAULT_OUTPUT_DIR;
    const resolvedCwd = path.resolve(/* turbopackIgnore: true */ cwd);
    const resolvedValue = path.resolve(/* turbopackIgnore: true */ resolvedCwd, value);
    const insideCwd = resolvedValue === resolvedCwd || resolvedValue.startsWith(`${resolvedCwd}${path.sep}`);
    if (
        value.startsWith('/') ||
        value.startsWith('\\') ||
        path.isAbsolute(value) ||
        value.split(/[\\/]+/).includes('..') ||
        !SAFE_OUTPUT_DIR_PATTERN.test(value) ||
        !insideCwd
    ) {
        throw new Error(`${fieldName} 必须是安全的相对路径，且不能包含路径穿越片段。`);
    }
    return value;
}

/**
 * 运行时数据根目录：图片、分享内容、应用日志都挂在它下面。
 * Next 的 standalone server 会把 cwd 切到 .next/standalone，而 prebuild
 * 每次都会整个删掉那个目录，所以这些数据必须钉回项目根，不能跟着 cwd 走。
 */
export function resolveWorkbenchRoot(
    env: Record<string, string | undefined> = process.env,
    cwd = process.cwd()
): string {
    const configuredRoot = env.WORKBENCH_ROOT?.trim();
    return configuredRoot ? path.resolve(/* turbopackIgnore: true */ configuredRoot) : cwd;
}

export function resolveImageOutputDir(
    env: Record<string, string | undefined> = process.env,
    cwd = process.cwd()
): string {
    // Next 的 standalone server 会把进程 cwd 切到 .next/standalone，
    // 而 prebuild 每次都会删掉整个 standalone 目录。用 WORKBENCH_ROOT 把
    // 运行时产物钉回项目根目录，避免重建后图片被整体清空、历史卡片变成 404。
    const baseDir = resolveWorkbenchRoot(env, cwd);
    return path.resolve(/* turbopackIgnore: true */ baseDir, readOutputDirEnv(env, 'IMAGE_OUTPUT_DIR', baseDir));
}

function sha256(data: string): string {
    return crypto.createHash('sha256').update(data).digest('hex');
}

export function verifyPasswordHash(clientPasswordHash: string, serverPassword: string): boolean {
    if (!SHA256_HEX_PATTERN.test(clientPasswordHash)) {
        return false;
    }
    const serverPasswordHash = sha256(serverPassword);
    const clientBuffer = Buffer.from(clientPasswordHash, 'hex');
    const serverBuffer = Buffer.from(serverPasswordHash, 'hex');
    return clientBuffer.length === serverBuffer.length && crypto.timingSafeEqual(clientBuffer, serverBuffer);
}

/**
 * 访问 token 的 HMAC 密钥。
 *
 * 旧实现直接拿 APP_PASSWORD 当 HMAC key：token 可以由任意密码猜测**离线**算出，
 * 攻击者把猜测转成 token 后拿去打只验 cookie 的读接口，就完全绕过登录失败
 * 计数（gptImageAccess 是 HttpOnly 的，跨站 JS 设置不了，但能直连端口的人可以）。
 * 现在默认用进程内随机密钥，密码只参与消息；要跨重启保持会话就显式设置
 * APP_TOKEN_SECRET。
 */
let warnedMissingTokenSecret = false;

function getAccessTokenSecret(): string {
    const explicit = process.env.APP_TOKEN_SECRET?.trim();
    if (explicit) return explicit;
    if (process.env.NODE_ENV === 'production' && !warnedMissingTokenSecret) {
        // 多进程/多副本部署各进程密钥不同，会话会随机失效；单进程只是重启掉登录。
        warnedMissingTokenSecret = true;
        appLogger.warn(
            'APP_TOKEN_SECRET 未设置：访问令牌使用进程内随机密钥，重启后会话失效，多实例部署必须设置同一个值。'
        );
    }
    if (processTokenSecret === undefined) {
        processTokenSecret = crypto.randomBytes(32).toString('hex');
    }
    return processTokenSecret;
}

let processTokenSecret: string | undefined;

function accessTokenMessage(serverPassword: string, issuedAtMs: number): string {
    // 密码哈希进消息：改密码后旧 token 立即失效，行为与旧实现一致。
    return `gpt-image-access:${issuedAtMs}:${sha256(serverPassword)}`;
}

function signAccessToken(serverPassword: string, issuedAtMs: number): string {
    return crypto
        .createHmac('sha256', getAccessTokenSecret())
        .update(accessTokenMessage(serverPassword, issuedAtMs))
        .digest('hex');
}

export function createAccessToken(serverPassword: string, issuedAtMs = Date.now()): string {
    return `v1.${issuedAtMs}.${signAccessToken(serverPassword, issuedAtMs)}`;
}

export function verifyAccessToken(
    clientAccessToken: string | undefined,
    serverPassword: string | undefined,
    nowMs = Date.now()
): boolean {
    if (!serverPassword) {
        return true;
    }
    if (!clientAccessToken) {
        return false;
    }

    const match = ACCESS_TOKEN_PATTERN.exec(clientAccessToken);
    if (!match) return false;
    const issuedAtMs = Number(match[1]);
    if (!Number.isSafeInteger(issuedAtMs)) return false;
    if (issuedAtMs > nowMs + ACCESS_TOKEN_CLOCK_SKEW_MS) return false;
    if (nowMs - issuedAtMs > ONE_DAY_MS) return false;

    const expectedSignature = signAccessToken(serverPassword, issuedAtMs);
    const clientBuffer = Buffer.from(match[2], 'hex');
    const expectedBuffer = Buffer.from(expectedSignature, 'hex');
    return clientBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(clientBuffer, expectedBuffer);
}

export function isHttpsRequest(headers: Headers): boolean {
    const forwardedProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const forwardedSsl = headers.get('x-forwarded-ssl')?.trim().toLowerCase();
    const forwardedScheme = headers.get('x-forwarded-scheme')?.split(',')[0]?.trim().toLowerCase();

    return forwardedProto === 'https' || forwardedScheme === 'https' || forwardedSsl === 'on';
}

export function buildAccessCookieOptions(headers?: Headers) {
    return {
        httpOnly: true,
        sameSite: 'lax' as const,
        secure: headers ? isHttpsRequest(headers) : false,
        path: '/',
        maxAge: ONE_DAY_SECONDS
    };
}

export function buildAccessCookie(serverPassword: string, headers?: Headers) {
    return {
        name: 'gptImageAccess',
        value: createAccessToken(serverPassword),
        options: buildAccessCookieOptions(headers)
    };
}

export function serializeAccessCookie(cookie: ReturnType<typeof buildAccessCookie>): string {
    return [
        `${cookie.name}=${cookie.value}`,
        `Path=${cookie.options.path}`,
        `Max-Age=${cookie.options.maxAge}`,
        'HttpOnly',
        'SameSite=Lax',
        ...(cookie.options.secure ? ['Secure'] : [])
    ].join('; ');
}

export function createBatchId(): string {
    return crypto.randomBytes(8).toString('hex');
}

export function createImageFilename(
    batchId: string,
    index: number,
    extension: ValidOutputFormat,
    clock: FilenameClock = Date.now
): string {
    return `${clock()}-${batchId}-${index}.${extension}`;
}

export function readAffinityKey(headers: Headers): string {
    return (
        headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        headers.get('x-real-ip')?.trim() ||
        headers.get('user-agent')?.trim() ||
        'default'
    );
}

export function readBooleanEnv(env: Record<string, string | undefined>, fieldName: string): boolean {
    const value = env[fieldName]?.trim().toLowerCase();
    return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

export function readPositiveIntegerEnv(
    env: Record<string, string | undefined>,
    fieldName: string,
    fallback: number
): number {
    return readPositiveIntegerFromEnv(env, fieldName, fallback, {
        messages: CHINESE_POSITIVE_INTEGER_MESSAGES
    });
}
