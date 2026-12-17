import { fetchOpenAIUpstream } from '../openai-image-transport';
import type { ActualCostDetails, ActualCostResolver, ResolveActualCostInput } from './types';

export const NEW_API_QUOTA_PER_UNIT = 500_000;

const LOG_TOKEN_PATH = '/api/log/token';
const LOG_MATCH_WINDOW_BEFORE_MS = 5_000;
const LOG_MATCH_WINDOW_AFTER_MS = 15_000;
// 单次拉取、短超时：扣费日志是「锦上添花」，最坏只是拿不到金额；
// 3 次 × 600ms 轮询在最常见的情况（上游不提供 /api/log/token）下
// 每次生成都要白等 1.2 秒，实测 n=1 从 183ms 拖到 1380ms。
const POLL_ATTEMPTS = 1;
const POLL_DELAY_MS = 0;
const FETCH_TIMEOUT_MS = 800;
/**
 * 查扣费日志是「锦上添花」，却卡在图片返回之前：给它一个总预算，
 * 超了就按「查不到」处理（默认 300ms，可用 VJ_ACTUAL_COST_BUDGET_MS 调整）。
 */
export const COST_RESOLUTION_BUDGET_MS = 2_000;

export function readCostResolutionBudgetMs(): number {
    const raw = process.env.VJ_ACTUAL_COST_BUDGET_MS?.trim();
    if (!raw) return 300;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 300;
}

type NewApiLogEntry = {
    id?: unknown;
    created_at?: unknown;
    type?: unknown;
    model_name?: unknown;
    quota?: unknown;
    request_id?: unknown;
};

type NewApiLogResponse = {
    success?: unknown;
    data?: unknown;
};

function unavailable(reason: string): ActualCostDetails {
    return {
        currency: 'usd-equivalent',
        source: 'unavailable',
        confidence: 'none',
        upstreamProvider: 'new-api',
        reason
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

export function quotaToUsdEquivalent(quota: number): number {
    return Math.round((quota / NEW_API_QUOTA_PER_UNIT) * 1_000_000) / 1_000_000;
}

export function buildNewApiLogTokenUrl(apiBaseUrl: string): URL | undefined {
    try {
        const parsed = new URL(apiBaseUrl);
        // 上游可能挂在子路径下（如 https://example.com/newapi/v1），
        // 日志接口在同一前缀里；只取 origin 会打到 /api/log/token 上，
        // 子路径部署的用户永远查不到扣费。
        const prefix = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
        return new URL(`${prefix}${LOG_TOKEN_PATH}`, `${parsed.protocol}//${parsed.host}`);
    } catch {
        return undefined;
    }
}

function readNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isConsumeLog(entry: NewApiLogEntry): boolean {
    const type = readNumber(entry.type);
    return type === 2;
}

export function matchNewApiCostLog(input: {
    logs: NewApiLogEntry[];
    model: string;
    startedAtMs: number;
    finishedAtMs: number;
}): ActualCostDetails {
    const windowStart = Math.floor((input.startedAtMs - LOG_MATCH_WINDOW_BEFORE_MS) / 1000);
    const windowEnd = Math.ceil((input.finishedAtMs + LOG_MATCH_WINDOW_AFTER_MS) / 1000);
    const matches = input.logs.filter((entry) => {
        const createdAt = readNumber(entry.created_at);
        const quota = readNumber(entry.quota);
        return (
            isConsumeLog(entry) &&
            entry.model_name === input.model &&
            createdAt !== undefined &&
            createdAt >= windowStart &&
            createdAt <= windowEnd &&
            quota !== undefined &&
            quota > 0
        );
    });

    if (matches.length === 0) {
        return unavailable('未匹配到当前请求时间窗口内的 new-api 扣费日志。');
    }
    if (matches.length > 1) {
        return {
            currency: 'usd-equivalent',
            source: 'unavailable',
            confidence: 'low',
            upstreamProvider: 'new-api',
            reason: `匹配到 ${matches.length} 条候选扣费日志，无法唯一确认。`
        };
    }

    const match = matches[0];
    const quota = readNumber(match.quota) as number;

    const id = readNumber(match.id);
    const requestId = typeof match.request_id === 'string' && match.request_id ? match.request_id : undefined;
    return {
        actualAmount: quotaToUsdEquivalent(quota),
        actualQuota: quota,
        currency: 'usd-equivalent',
        source: 'new-api-log-token',
        confidence: 'high',
        upstreamProvider: 'new-api',
        ...(id === undefined ? {} : { matchedLogId: id }),
        ...(requestId ? { matchedRequestId: requestId } : {})
    };
}

async function fetchLogs(
    url: URL,
    apiKey: string,
    upstreamProxyUrl?: string,
    input?: Pick<ResolveActualCostInput, 'apiBaseUrl' | 'allowedPlainHttpBaseUrls'>,
    timeoutMs = FETCH_TIMEOUT_MS
): Promise<NewApiLogEntry[] | undefined> {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), Math.max(1, timeoutMs));
    try {
        const response = await fetchOpenAIUpstream(
            url,
            {
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    Accept: 'application/json'
                },
                signal: abortController.signal
            },
            upstreamProxyUrl,
            undefined,
            {
                baseURL: input?.apiBaseUrl,
                allowedPlainHttpBaseUrls: input?.allowedPlainHttpBaseUrls
            }
        );
        if (!response.ok) return undefined;

        const body = (await response.json()) as NewApiLogResponse;
        if (body.success !== true || !Array.isArray(body.data)) return undefined;
        return body.data as NewApiLogEntry[];
    } finally {
        clearTimeout(timeout);
    }
}

export class NewApiCostResolver implements ActualCostResolver {
    readonly provider = 'new-api' as const;

    async resolve(input: ResolveActualCostInput): Promise<ActualCostDetails> {
        if (!input.apiBaseUrl || !input.apiKey) {
            return unavailable('缺少上游 API URL 或 API key，无法查询 new-api 扣费日志。');
        }

        const url = buildNewApiLogTokenUrl(input.apiBaseUrl);
        if (!url) {
            return unavailable('上游 API URL 无效，无法查询 new-api 扣费日志。');
        }

        const budgetMs = readCostResolutionBudgetMs();
        if (budgetMs <= 0) return unavailable('已关闭实际扣费查询（VJ_ACTUAL_COST_BUDGET_MS=0）。');
        const deadline = Date.now() + budgetMs;
        try {
            for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
                if (attempt > 0 && Date.now() >= deadline) {
                    return unavailable('查询扣费日志超出预算，已跳过。');
                }
                const logs = await fetchLogs(
                    url,
                    input.apiKey,
                    input.upstreamProxyUrl,
                    input,
                    Math.min(FETCH_TIMEOUT_MS, Math.max(1, deadline - Date.now()))
                );
                if (logs) {
                    const result = matchNewApiCostLog({
                        logs,
                        model: input.model,
                        startedAtMs: input.startedAtMs,
                        finishedAtMs: input.finishedAtMs
                    });
                    if (result.source === 'new-api-log-token' || Date.now() >= deadline) {
                        return result;
                    }
                }
                if (attempt < POLL_ATTEMPTS - 1) {
                    const remaining = deadline - Date.now();
                    if (remaining <= 0) return unavailable('查询扣费日志超出预算，已跳过。');
                    await sleep(Math.min(POLL_DELAY_MS, remaining));
                }
            }
            return unavailable('new-api 扣费日志接口没有返回可解析日志。');
        } catch (error) {
            return unavailable(error instanceof Error ? error.message : String(error));
        }
    }
}
