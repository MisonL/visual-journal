import { buildAgentOpenApiDocument } from '@/lib/agent-openapi';
import { NextResponse } from 'next/server';

// 重建一次约 19ms / 78KB，且是公开端点：按影响输出的环境变量指纹缓存。
// 没有这层缓存，任何未鉴权访客都能用高频请求让进程反复重建文档。
export const OPENAPI_CACHE_CONTROL = 'private, max-age=30';
const CACHE_FINGERPRINT_KEYS = [
    'AGENT_API_TOKEN',
    'APP_PASSWORD',
    'OPENAI_CHANNEL_1_BASE_URL',
    'OPENAI_CHANNEL_1_MODELS',
    'OPENAI_CHANNEL_2_BASE_URL',
    'OPENAI_CHANNEL_2_MODELS',
    'OPENAI_UPSTREAM_PROXY_URL',
    'AGENT_PUBLIC_BASE_URL',
    'ENABLE_RESPONSES_IMAGE_BACKEND',
    'OPENAI_RESPONSES_API_MODEL',
    'IMAGE_GENERATION_BACKEND'
] as const;

let cachedDocument: { fingerprint: string; document: ReturnType<typeof buildAgentOpenApiDocument> } | undefined;

export function resetOpenApiDocumentCacheForTests(): void {
    cachedDocument = undefined;
}

function fingerprintOf(env: Record<string, string | undefined>): string {
    return CACHE_FINGERPRINT_KEYS.map((key) => `${key}=${env[key] ?? ''}`).join('\n');
}

export async function GET() {
    // 保持未鉴权，便于 Agent 在发送凭据前获取机器可读契约。
    const fingerprint = fingerprintOf(process.env);
    if (!cachedDocument || cachedDocument.fingerprint !== fingerprint) {
        cachedDocument = { fingerprint, document: buildAgentOpenApiDocument(process.env) };
    }
    return NextResponse.json(cachedDocument.document, {
        headers: { 'Cache-Control': OPENAPI_CACHE_CONTROL }
    });
}
