import { ChannelCapacityQueueError } from './channel-capacity-queue';
import {
    CHANNEL_REQUEST_MODES,
    channelSupportsRequestMode,
    getEffectiveChannelRequestModes,
    orderChannelRequestModesByPriority,
    parseChannelRequestModePriority,
    parseChannelRequestModes,
    type ChannelRequestMode,
    type ChannelRequestModeHealthSummary
} from './channel-request-mode';
import { RequestValidationError, readPlainHttpApiBaseUrlAllowlist, validateApiBaseUrl } from './image-request-utils';
import {
    IMAGE_UPSTREAM_PROFILES,
    buildMatscaAppHeaders,
    isValidImageUpstreamProfileId,
    mergeUpstreamHeaders,
    normalizeConfiguredUpstreamHeaders,
    readImageUpstreamProfile,
    summarizeUpstreamRequestHeaders,
    type ImageUpstreamProfile,
    type ImageUpstreamProfileId,
    type UpstreamRequestHeaders
} from './image-upstream-profile';
import {
    createProviderManifestSummary,
    createProviderManifestProfile,
    parseImageProviderManifest,
    type ImageProviderManifest,
    type ImageProviderManifestSummary
} from './image-upstream-provider-manifest';
import {
    readOpenAIUpstreamProxyUrl,
    summarizeOpenAIUpstreamProxy,
    type UpstreamProxySummary
} from './openai-image-transport';

export type RoutingStrategy = 'sticky' | 'round_robin' | 'random';

export type ChannelCredential = {
    id: string;
    channelId: string;
    apiKey: string;
    baseUrl?: string;
    upstreamProxyUrl?: string;
    upstreamProfile: ImageUpstreamProfileId;
    upstreamHeaders?: UpstreamRequestHeaders;
    providerManifest?: ImageProviderManifestSummary;
    providerProfile?: ImageUpstreamProfile;
    failureCooldownMs?: number;
    requestModes?: ChannelRequestMode[];
    requestModePriority?: ChannelRequestMode[];
    requestModePrioritySource?: 'channel' | 'pool';
    models?: string[];
};

export type ChannelPoolConfig = {
    strategy: RoutingStrategy;
    credentials: ChannelCredential[];
    requestModePriority?: ChannelRequestMode[];
};

export function isModelUnavailableForAllCredentials(credentials: readonly ChannelCredential[], model: string): boolean {
    return (
        credentials.length > 0 &&
        credentials.every(
            (credential) =>
                credential.models !== undefined && credential.models.length > 0 && !credential.models.includes(model)
        )
    );
}

export type ChannelPoolSummary = {
    credentialCount: number;
    channelCount: number;
    strategy: RoutingStrategy;
    requestModePriority?: readonly ChannelRequestMode[];
    channels: Array<{
        id: string;
        baseUrl?: string;
        upstreamProxy: UpstreamProxySummary;
        upstreamProfile: ImageUpstreamProfileId;
        effectiveProfile: ImageUpstreamProfile;
        hasExtraHeaders: boolean;
        requestHeaders: ReturnType<typeof summarizeUpstreamRequestHeaders>;
        providerManifest?: ImageProviderManifestSummary;
        requestModes: readonly ChannelRequestMode[];
        requestModePriority: readonly ChannelRequestMode[];
        credentialCount: number;
    }>;
};

export type ChannelRouter = {
    select(options?: {
        affinityKey?: string;
        requestMode?: ChannelRequestMode;
        isEligible?: (credential: ChannelCredential, requestMode?: ChannelRequestMode) => boolean;
    }): ChannelCredential;
    selectWithRequestModes(options: {
        affinityKey?: string;
        requestModes: readonly ChannelRequestMode[];
        isEligible?: (credential: ChannelCredential, requestMode: ChannelRequestMode) => boolean;
    }): ChannelRequestModeSelection;
    reportFailure(credential: ChannelCredential, options?: ChannelFailureReportOptions): ChannelFailureReport;
    getRecoveryProbeCandidates(): ChannelRecoveryProbeCandidate[];
    reportRecoveryProbeSuccess(candidate: ChannelRecoveryProbeCandidate): boolean;
    reportRecoveryProbeFailure(candidate: ChannelRecoveryProbeCandidate, reason?: ChannelFailureReason): void;
    getHealthSummary(): ChannelPoolHealthSummary;
    getHealthSnapshot(): ChannelHealthSnapshot;
    getRequestModeHealthSummary(): ChannelRequestModeHealthSummary;
};

export function isChannelCredentialRequestModeHealthy(
    router: Pick<ChannelRouter, 'getHealthSnapshot'> | undefined,
    credential: Pick<ChannelCredential, 'channelId' | 'id'>,
    requestMode: ChannelRequestMode
): boolean {
    if (!router) return true;
    const channel = router
        .getHealthSnapshot()
        .channels.find((candidateChannel) => candidateChannel.channelId === credential.channelId);
    const credentialHealth = channel?.credentials.find(
        (candidateCredential) => candidateCredential.credentialId === credential.id
    );
    return (
        credentialHealth?.requestModes.some(
            (candidateRequestMode) =>
                candidateRequestMode.mode === requestMode && candidateRequestMode.state === 'healthy'
        ) === true
    );
}

export type ChannelRequestModeSelection = {
    credential: ChannelCredential;
    requestMode: ChannelRequestMode;
    preferredRequestMode: ChannelRequestMode;
    requestModePriority: readonly ChannelRequestMode[];
};

type RankedRequestModeCandidate = {
    credential: ChannelCredential;
    requestMode: ChannelRequestMode;
    requestModePriority: readonly ChannelRequestMode[];
    modeRank: number;
    sourceRank: number;
};

export type ChannelFailureReportOptions = {
    scope?: 'credential' | 'channel';
    requestMode?: ChannelRequestMode;
    reason?: ChannelFailureReason;
    model?: string;
};

export type ChannelFailureReport = {
    scope: 'credential' | 'channel';
    cooldownApplied: boolean;
    cooldownUntil: number;
    retryAfterMs: number;
    target: {
        channelId: string;
        credentialId?: string;
        requestMode?: ChannelRequestMode;
    };
    reason: ChannelFailureReason;
};

export type ChannelFailureReason = {
    at: number;
    scope: 'credential' | 'channel';
    status?: number;
    code?: string;
    /** 上游通过 Retry-After / retry_after_seconds 给出的等待窗口，冷却取两者较大值。 */
    retryAfterMs?: number;
    requestId?: string;
    requestMode?: ChannelRequestMode;
    message?: string;
    model?: string;
};

export type PublicChannelFailureReason = Omit<ChannelFailureReason, 'message'>;

export type ChannelPoolHealthSummary = {
    credentialCount: number;
    healthyCredentialCount: number;
    unhealthyCredentialCount: number;
    channelCount: number;
    healthyChannelCount: number;
    unhealthyChannelCount: number;
    pendingRecoveryProbeCredentialCount: number;
    pendingRecoveryProbeChannelCount: number;
    lastFailure?: ChannelFailureReason;
};

export type ChannelHealthState = 'healthy' | 'cooldown' | 'probe_pending';

export type ChannelCredentialRequestModeHealthSnapshot = {
    mode: ChannelRequestMode;
    state: ChannelHealthState;
    cooldownUntil?: number;
    probeRequired: boolean;
};

export type ChannelCredentialHealthSnapshot = {
    credentialId: string;
    state: ChannelHealthState;
    cooldownUntil?: number;
    probeRequired: boolean;
    lastFailure?: PublicChannelFailureReason;
    requestModes: ChannelCredentialRequestModeHealthSnapshot[];
};

export type ChannelHealthSnapshot = {
    at: number;
    channels: Array<{
        channelId: string;
        upstreamProxy: UpstreamProxySummary;
        credentialCount: number;
        healthyCredentialCount: number;
        unhealthyCredentialCount: number;
        state: ChannelHealthState;
        probeRequired: boolean;
        credentials: ChannelCredentialHealthSnapshot[];
    }>;
};

export type ChannelRecoveryProbeCandidate = {
    scope: 'credential' | 'channel';
    credential: ChannelCredential;
    unhealthyUntil: number;
    requestMode?: ChannelRequestMode;
};

export type EffectiveCredential = {
    apiKey?: string;
    baseUrl?: string;
    upstreamProxyUrl?: string;
    upstreamProfile: ImageUpstreamProfileId;
    providerProfile?: ImageUpstreamProfile;
    upstreamHeaders?: UpstreamRequestHeaders;
    selectedCredential?: ChannelCredential;
};

type ChannelRouterOptions = ChannelPoolConfig & {
    random?: () => number;
    failureCooldownEnabled?: boolean;
    failureCooldownMs?: number;
    now?: () => number;
    requireProbeForRecovery?: boolean;
};

const DEFAULT_STRATEGY: RoutingStrategy = 'sticky';
const DEFAULT_FAILURE_COOLDOWN_MS = 30_000;
// 探针连续失败到这个次数就放弃「必须探针成功才能恢复」这条闸门。
// 默认探针间隔 60s，5 次约等于给渠道 5 分钟恢复机会，之后交回普通时间冷却。
const MAX_RECOVERY_PROBE_ATTEMPTS = 5;
// 冷却上限：配置里多写两个零（或把秒当毫秒）不该让渠道在人类时间尺度上永久不可用。
// 选 24 小时是因为它远大于任何合理的运维窗口，又远小于「等于永久」。
const MAX_FAILURE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function buildChannelUnavailableDetails(retryAfterSeconds?: number): Record<string, unknown> | undefined {
    return retryAfterSeconds === undefined ? undefined : { retry_after_seconds: retryAfterSeconds };
}

function normalizeFailureCooldownMs(value: number): number {
    if (!Number.isFinite(value)) return DEFAULT_FAILURE_COOLDOWN_MS;
    return Math.min(MAX_FAILURE_COOLDOWN_MS, Math.max(1, Math.floor(value)));
}
const VALID_STRATEGIES = new Set<RoutingStrategy>(['sticky', 'round_robin', 'random']);
const CHANNEL_KEY_PATTERN =
    /^OPENAI_CHANNEL_(\d+)_(ID|BASE_URL|API_KEYS|MODELS|UPSTREAM_PROFILE|PROVIDER_MANIFEST|REQUEST_MODES|REQUEST_MODE_PRIORITY|MATSCA_APP_ID|MATSCA_APP_SECRET|USER_AGENT|UPSTREAM_HEADERS_JSON|FAILURE_COOLDOWN_MS|PROXY_URL)$/;

export function parseChannelPoolConfig(env: Record<string, string | undefined>): ChannelPoolConfig {
    if (env.OPENAI_CHANNELS_JSON?.trim()) {
        throw new RequestValidationError(
            'OPENAI_CHANNELS_JSON 已移除。请改用 OPENAI_ROUTING_STRATEGY 和 OPENAI_CHANNEL_N_* 变量。',
            500
        );
    }

    const globalUpstreamProxyUrl = readOpenAIUpstreamProxyUrl(env);
    const channelIndexes = readConfiguredChannelIndexes(env);
    if (channelIndexes.length === 0) {
        return parseLegacyConfig(env, globalUpstreamProxyUrl);
    }

    const strategy = readStrategy(env.OPENAI_ROUTING_STRATEGY, 'OPENAI_ROUTING_STRATEGY');
    const requestModePriority = parseChannelRequestModePriority(
        env.OPENAI_UPSTREAM_REQUEST_MODE_PRIORITY,
        'OPENAI_UPSTREAM_REQUEST_MODE_PRIORITY'
    );
    const credentials = channelIndexes.flatMap((channelIndex) =>
        parseNumberedChannel(env, channelIndex, requestModePriority, globalUpstreamProxyUrl)
    );

    if (credentials.length === 0) {
        throw new RequestValidationError('至少需要配置一个 OPENAI_CHANNEL_N_API_KEYS 值。', 500);
    }
    return { strategy, credentials, ...(requestModePriority ? { requestModePriority } : {}) };
}

export function createChannelRouter(options: ChannelRouterOptions): ChannelRouter {
    if (options.credentials.length === 0) {
        throw new RequestValidationError('至少需要一个渠道凭证。', 500);
    }

    let nextIndex = 0;
    const random = options.random || Math.random;
    const now = options.now || Date.now;
    const failureCooldownEnabled = options.failureCooldownEnabled ?? true;
    const failureCooldownMs = normalizeFailureCooldownMs(options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS);
    const unhealthyUntilByCredentialId = new Map<string, number>();
    const unhealthyUntilByChannelId = new Map<string, number>();
    const unhealthyUntilByCredentialRequestMode = new Map<string, number>();
    const unhealthyUntilByChannelRequestMode = new Map<string, number>();
    const probeRequiredCredentialIds = new Set<string>();
    const probeRequiredChannelIds = new Set<string>();
    const probeRequiredCredentialRequestModes = new Set<string>();
    const probeRequiredChannelRequestModes = new Set<string>();
    // 探针失败次数：探针一直失败时不能把渠道永久挡在门外，超过上限就退回纯时间冷却。
    const probeFailureCounts = new Map<string, number>();
    const lastFailureByCredentialId = new Map<string, ChannelFailureReason>();
    const lastFailureByChannelId = new Map<string, ChannelFailureReason>();
    const lastFailureByCredentialRequestMode = new Map<string, ChannelFailureReason>();
    const lastFailureByChannelRequestMode = new Map<string, ChannelFailureReason>();
    const channelIds = Array.from(new Set(options.credentials.map((credential) => credential.channelId)));
    let lastFailure: ChannelFailureReason | undefined;

    const isCoolingDownAt = (credential: ChannelCredential, currentTime: number, requestMode?: ChannelRequestMode) => {
        return (
            (unhealthyUntilByCredentialId.get(credential.id) ?? 0) > currentTime ||
            (unhealthyUntilByChannelId.get(credential.channelId) ?? 0) > currentTime ||
            Boolean(
                requestMode &&
                ((unhealthyUntilByCredentialRequestMode.get(credentialRequestModeKey(credential, requestMode)) ?? 0) >
                    currentTime ||
                    (unhealthyUntilByChannelRequestMode.get(channelRequestModeKey(credential, requestMode)) ?? 0) >
                        currentTime)
            )
        );
    };
    const isCoolingDown = (credential: ChannelCredential, requestMode?: ChannelRequestMode) =>
        isCoolingDownAt(credential, now(), requestMode);

    const isWaitingForProbe = (credential: ChannelCredential, requestMode?: ChannelRequestMode) => {
        if (!options.requireProbeForRecovery) return false;
        return (
            probeRequiredCredentialIds.has(credential.id) ||
            probeRequiredChannelIds.has(credential.channelId) ||
            Boolean(
                requestMode &&
                (probeRequiredCredentialRequestModes.has(credentialRequestModeKey(credential, requestMode)) ||
                    probeRequiredChannelRequestModes.has(channelRequestModeKey(credential, requestMode)))
            )
        );
    };

    const isHealthy = (credential: ChannelCredential) => {
        return !isCoolingDown(credential) && !isWaitingForProbe(credential);
    };

    const supportsRequestedMode = (credential: ChannelCredential, mode: ChannelRequestMode | undefined) => {
        return !mode || channelSupportsRequestMode(credential, mode);
    };
    const isHealthyForRequestMode = (credential: ChannelCredential, mode: ChannelRequestMode | undefined) => {
        return (
            supportsRequestedMode(credential, mode) &&
            !isCoolingDown(credential, mode) &&
            !isWaitingForProbe(credential, mode)
        );
    };
    const getLatestCooldownUntil = (values: Array<number | undefined>, currentTime: number) => {
        const activeValues = values.filter(
            (value): value is number => typeof value === 'number' && value > currentTime
        );
        return activeValues.length ? Math.max(...activeValues) : undefined;
    };
    const getCooldownUntil = (credential: ChannelCredential, currentTime: number, requestMode?: ChannelRequestMode) => {
        const values = [
            unhealthyUntilByCredentialId.get(credential.id),
            unhealthyUntilByChannelId.get(credential.channelId),
            ...(requestMode
                ? [
                      unhealthyUntilByCredentialRequestMode.get(credentialRequestModeKey(credential, requestMode)),
                      unhealthyUntilByChannelRequestMode.get(channelRequestModeKey(credential, requestMode))
                  ]
                : [])
        ];
        const activeValues = values.filter(
            (value): value is number => typeof value === 'number' && value > currentTime
        );
        return activeValues.length ? Math.max(...activeValues) : undefined;
    };
    const getHealthState = (credential: ChannelCredential, currentTime: number, requestMode?: ChannelRequestMode) => {
        if (isWaitingForProbe(credential, requestMode)) return 'probe_pending' as const;
        return isCoolingDownAt(credential, currentTime, requestMode) ? ('cooldown' as const) : ('healthy' as const);
    };
    const getCredentialHealthState = (
        credentialState: ChannelHealthState,
        requestModes: readonly ChannelCredentialRequestModeHealthSnapshot[]
    ): ChannelHealthState => {
        if (
            credentialState !== 'healthy' ||
            requestModes.length === 0 ||
            requestModes.some((requestMode) => requestMode.state === 'healthy')
        ) {
            return credentialState;
        }
        return requestModes.some((requestMode) => requestMode.state === 'probe_pending') ? 'probe_pending' : 'cooldown';
    };
    const recordFailure = (
        credential: ChannelCredential,
        scope: 'credential' | 'channel',
        reason: ChannelFailureReason,
        requestMode?: ChannelRequestMode
    ) => {
        if (scope === 'channel') {
            if (requestMode) {
                lastFailureByChannelRequestMode.set(channelRequestModeKey(credential, requestMode), reason);
            } else {
                lastFailureByChannelId.set(credential.channelId, reason);
            }
            return;
        }
        if (requestMode) {
            lastFailureByCredentialRequestMode.set(credentialRequestModeKey(credential, requestMode), reason);
        } else {
            lastFailureByCredentialId.set(credential.id, reason);
        }
    };
    const getLatestFailure = (reasons: Array<ChannelFailureReason | undefined>) =>
        reasons.reduce<ChannelFailureReason | undefined>((latest, reason) => {
            if (!reason || (latest && latest.at >= reason.at)) return latest;
            return reason;
        }, undefined);
    const getCredentialLastFailure = (credential: ChannelCredential) =>
        getLatestFailure([
            lastFailureByCredentialId.get(credential.id),
            lastFailureByChannelId.get(credential.channelId),
            ...getEffectiveChannelRequestModes(credential).flatMap((requestMode) => [
                lastFailureByCredentialRequestMode.get(credentialRequestModeKey(credential, requestMode)),
                lastFailureByChannelRequestMode.get(channelRequestModeKey(credential, requestMode))
            ])
        ]);
    const setCooldown = (
        credential: ChannelCredential,
        scope: 'credential' | 'channel',
        requestMode?: ChannelRequestMode,
        upstreamRetryAfterMs?: number
    ): { cooldownApplied: boolean; cooldownUntil: number; retryAfterMs: number } => {
        if (!failureCooldownEnabled) {
            return { cooldownApplied: false, cooldownUntil: now(), retryAfterMs: 0 };
        }
        // 渠道级配置同样要钳制：抄错一个数量级就等于把这个渠道永久拉黑。
        // 上游给了 Retry-After 就按它来（例如 429 限流窗口），避免冷却结束后立刻再撞一次。
        const baseCooldownMs = credential.failureCooldownMs ?? failureCooldownMs;
        const cooldownMs = normalizeFailureCooldownMs(
            Math.max(baseCooldownMs, Number.isFinite(upstreamRetryAfterMs) ? (upstreamRetryAfterMs as number) : 0)
        );
        const unhealthyUntil = now() + cooldownMs;
        if (scope === 'channel') {
            if (requestMode) {
                unhealthyUntilByChannelRequestMode.set(channelRequestModeKey(credential, requestMode), unhealthyUntil);
                if (options.requireProbeForRecovery) {
                    probeRequiredChannelRequestModes.add(channelRequestModeKey(credential, requestMode));
                }
                return { cooldownApplied: true, cooldownUntil: unhealthyUntil, retryAfterMs: cooldownMs };
            }
            unhealthyUntilByChannelId.set(credential.channelId, unhealthyUntil);
            if (options.requireProbeForRecovery) probeRequiredChannelIds.add(credential.channelId);
            return { cooldownApplied: true, cooldownUntil: unhealthyUntil, retryAfterMs: cooldownMs };
        }
        if (requestMode) {
            unhealthyUntilByCredentialRequestMode.set(
                credentialRequestModeKey(credential, requestMode),
                unhealthyUntil
            );
            if (options.requireProbeForRecovery) {
                probeRequiredCredentialRequestModes.add(credentialRequestModeKey(credential, requestMode));
            }
            return { cooldownApplied: true, cooldownUntil: unhealthyUntil, retryAfterMs: cooldownMs };
        }
        unhealthyUntilByCredentialId.set(credential.id, unhealthyUntil);
        if (options.requireProbeForRecovery) probeRequiredCredentialIds.add(credential.id);
        return { cooldownApplied: true, cooldownUntil: unhealthyUntil, retryAfterMs: cooldownMs };
    };
    const nextCooldownRetryAfterSeconds = (requestMode?: ChannelRequestMode): number | undefined => {
        const currentTime = now();
        let earliest: number | undefined;
        for (const credential of options.credentials) {
            const marks = [
                unhealthyUntilByCredentialId.get(credential.id),
                unhealthyUntilByChannelId.get(credential.channelId),
                ...(requestMode
                    ? [
                          unhealthyUntilByCredentialRequestMode.get(credentialRequestModeKey(credential, requestMode)),
                          unhealthyUntilByChannelRequestMode.get(channelRequestModeKey(credential, requestMode))
                      ]
                    : [])
            ];
            for (const mark of marks) {
                if (typeof mark !== 'number' || mark <= currentTime) continue;
                earliest = earliest === undefined ? mark : Math.min(earliest, mark);
            }
        }
        return earliest === undefined ? undefined : Math.max(1, Math.ceil((earliest - currentTime) / 1000));
    };

    const buildProbeAttemptKey = (candidate: ChannelRecoveryProbeCandidate): string =>
        `${candidate.scope}|${candidate.credential.id}|${candidate.credential.channelId}|${candidate.requestMode ?? ''}`;

    const clearProbeRequirement = (candidate: ChannelRecoveryProbeCandidate) => {
        if (candidate.scope === 'channel') {
            if (candidate.requestMode) {
                probeRequiredChannelRequestModes.delete(
                    channelRequestModeKey(candidate.credential, candidate.requestMode)
                );
                return;
            }
            probeRequiredChannelIds.delete(candidate.credential.channelId);
            return;
        }
        if (candidate.requestMode) {
            probeRequiredCredentialRequestModes.delete(
                credentialRequestModeKey(candidate.credential, candidate.requestMode)
            );
            return;
        }
        probeRequiredCredentialIds.delete(candidate.credential.id);
    };

    const selectCredential = (
        selectOptions: {
            affinityKey?: string;
            requestMode?: ChannelRequestMode;
            isEligible?: (credential: ChannelCredential, requestMode?: ChannelRequestMode) => boolean;
        } = {}
    ) => {
        const requestMode = selectOptions.requestMode;
        const isEligible = selectOptions.isEligible ?? (() => true);
        const candidates = options.credentials.filter(
            (credential) => isEligible(credential, requestMode) && isHealthyForRequestMode(credential, requestMode)
        );
        if (candidates.length === 0) {
            throw new RequestValidationError(
                requestMode
                    ? `当前没有支持 ${requestMode} 的健康渠道凭证。请调整请求策略或 OPENAI_CHANNEL_N_REQUEST_MODES。`
                    : '当前没有可用的健康渠道凭证。',
                503,
                buildChannelUnavailableDetails(nextCooldownRetryAfterSeconds(requestMode)),
                'channel_unavailable'
            );
        }

        if (options.strategy === 'round_robin') {
            const credential = selectRoundRobinHealthy(
                options.credentials,
                nextIndex,
                (candidate) => isEligible(candidate, requestMode) && isHealthyForRequestMode(candidate, requestMode),
                requestMode,
                nextCooldownRetryAfterSeconds(requestMode)
            );
            nextIndex = credential.nextIndex;
            return credential.value;
        }

        if (options.strategy === 'random') {
            const index = Math.min(Math.floor(random() * candidates.length), candidates.length - 1);
            return candidates[index];
        }

        const affinityKey = selectOptions.affinityKey || 'default';
        const startIndex = stableHash(affinityKey) % options.credentials.length;
        for (let offset = 0; offset < options.credentials.length; offset += 1) {
            const credential = options.credentials[(startIndex + offset) % options.credentials.length];
            if (isEligible(credential, requestMode) && isHealthyForRequestMode(credential, requestMode)) {
                return credential;
            }
        }

        throw new RequestValidationError(
            requestMode
                ? `当前没有支持 ${requestMode} 的健康渠道凭证。请调整请求策略或 OPENAI_CHANNEL_N_REQUEST_MODES。`
                : '当前没有可用的健康渠道凭证。',
            503,
            buildChannelUnavailableDetails(nextCooldownRetryAfterSeconds(requestMode)),
            'channel_unavailable'
        );
    };

    const clearCredentialRequestModeCooldownsForChannel = (
        channelId: string,
        requestMode: ChannelRequestMode,
        unhealthyUntil: number
    ) => {
        for (const credential of options.credentials) {
            if (credential.channelId !== channelId) continue;
            const key = credentialRequestModeKey(credential, requestMode);
            if ((unhealthyUntilByCredentialRequestMode.get(key) ?? 0) <= unhealthyUntil) {
                unhealthyUntilByCredentialRequestMode.delete(key);
                probeRequiredCredentialRequestModes.delete(key);
            }
        }
    };

    return {
        select(selectOptions = {}) {
            return selectCredential(selectOptions);
        },
        selectWithRequestModes(selectOptions) {
            const requestModes = Array.from(new Set(selectOptions.requestModes));
            if (requestModes.length === 0) {
                throw new RequestValidationError('至少需要一个候选请求方式。', 500);
            }
            const affinityKey = selectOptions.affinityKey || 'default';
            const isEligible = selectOptions.isEligible ?? (() => true);
            const configuredCandidates = options.credentials.filter((credential) =>
                requestModes.some(
                    (mode) => isEligible(credential, mode) && channelSupportsRequestMode(credential, mode)
                )
            );
            const rankedConfiguredCandidates = getRankedRequestModeCandidates(
                configuredCandidates,
                requestModes,
                options.requestModePriority,
                isEligible
            );
            const preferredRequestMode = rankedConfiguredCandidates[0]?.requestMode;
            const rankedHealthyCandidates = rankedConfiguredCandidates.filter((candidate) =>
                isHealthyForRequestMode(candidate.credential, candidate.requestMode)
            );
            if (!preferredRequestMode || rankedHealthyCandidates.length === 0) {
                throw new RequestValidationError(
                    `当前没有支持 ${requestModes.join(', ')} 的健康渠道凭证。请调整请求策略或 OPENAI_CHANNEL_N_REQUEST_MODES。`,
                    503,
                    undefined,
                    'channel_unavailable'
                );
            }

            const selection = selectRankedRequestModeCandidate(
                options.credentials,
                options.strategy,
                nextIndex,
                affinityKey,
                random,
                rankedHealthyCandidates
            );
            nextIndex = selection.nextIndex;
            return {
                credential: selection.candidate.credential,
                requestMode: selection.candidate.requestMode,
                preferredRequestMode,
                requestModePriority: selection.candidate.requestModePriority
            };
        },
        reportFailure(credential: ChannelCredential, reportOptions = {}) {
            const currentTime = now();
            const scope = reportOptions.scope === 'channel' ? 'channel' : 'credential';
            const requestMode = reportOptions.requestMode;
            lastFailure = {
                ...(reportOptions.reason ?? { at: currentTime, scope }),
                ...(requestMode ? { requestMode } : {})
            };
            recordFailure(credential, scope, lastFailure, requestMode);
            const cooldown = setCooldown(credential, scope, requestMode, lastFailure.retryAfterMs);
            return {
                scope,
                cooldownApplied: cooldown.cooldownApplied,
                cooldownUntil: cooldown.cooldownUntil,
                retryAfterMs: cooldown.retryAfterMs,
                target: {
                    channelId: credential.channelId,
                    ...(scope === 'credential' ? { credentialId: credential.id } : {}),
                    ...(requestMode ? { requestMode } : {})
                },
                reason: lastFailure
            };
        },
        getRecoveryProbeCandidates() {
            if (!options.requireProbeForRecovery) return [];
            const currentTime = now();
            const candidates: ChannelRecoveryProbeCandidate[] = [];
            const queuedChannelIds = new Set<string>();
            const queuedCredentialIds = new Set<string>();
            const dueChannelIds = new Set<string>();
            const dueChannelRequestModeKeys = new Set<string>();
            for (const credential of options.credentials) {
                const channelUnhealthyUntil = unhealthyUntilByChannelId.get(credential.channelId) ?? 0;
                const credentialUnhealthyUntil = unhealthyUntilByCredentialId.get(credential.id) ?? 0;
                const credentialProbeIsNewer =
                    probeRequiredCredentialIds.has(credential.id) && credentialUnhealthyUntil > channelUnhealthyUntil;
                const channelReady =
                    probeRequiredChannelIds.has(credential.channelId) && channelUnhealthyUntil <= currentTime;
                if (channelReady) {
                    dueChannelIds.add(credential.channelId);
                }
                if (channelReady && !credentialProbeIsNewer && !queuedChannelIds.has(credential.channelId)) {
                    candidates.push({
                        scope: 'channel',
                        credential,
                        unhealthyUntil: channelUnhealthyUntil
                    });
                    queuedChannelIds.add(credential.channelId);
                }
            }

            for (const [key, channelUnhealthyUntil] of unhealthyUntilByChannelRequestMode.entries()) {
                const parsed = readChannelRequestModeKey(key);
                if (!parsed || channelUnhealthyUntil > currentTime) continue;
                if (!probeRequiredChannelRequestModes.has(key)) continue;
                dueChannelRequestModeKeys.add(key);
                if (
                    probeRequiredChannelIds.has(parsed.channelId) ||
                    (unhealthyUntilByChannelId.get(parsed.channelId) ?? 0) > currentTime ||
                    queuedChannelIds.has(parsed.channelId) ||
                    queuedChannelIds.has(key)
                ) {
                    continue;
                }
                const credential = findChannelRequestModeProbeCredential(
                    options.credentials,
                    parsed.channelId,
                    parsed.requestMode,
                    unhealthyUntilByCredentialRequestMode,
                    unhealthyUntilByCredentialId,
                    probeRequiredCredentialIds,
                    currentTime
                );
                if (!credential) continue;
                candidates.push({
                    scope: 'channel',
                    credential,
                    unhealthyUntil: channelUnhealthyUntil,
                    requestMode: parsed.requestMode
                });
                queuedChannelIds.add(key);
                queuedCredentialIds.add(credential.id);
            }

            for (const [key, credentialUnhealthyUntil] of unhealthyUntilByCredentialRequestMode.entries()) {
                const parsed = readCredentialRequestModeKey(key);
                if (!parsed || credentialUnhealthyUntil > currentTime) continue;
                if (!probeRequiredCredentialRequestModes.has(key)) continue;
                const channelKey = `${parsed.channelId}${REQUEST_MODE_KEY_SEPARATOR}${parsed.requestMode}`;
                if (
                    probeRequiredChannelIds.has(parsed.channelId) ||
                    (unhealthyUntilByChannelId.get(parsed.channelId) ?? 0) > currentTime ||
                    probeRequiredCredentialIds.has(parsed.credentialId) ||
                    (unhealthyUntilByCredentialId.get(parsed.credentialId) ?? 0) > currentTime ||
                    queuedChannelIds.has(parsed.channelId) ||
                    queuedCredentialIds.has(parsed.credentialId)
                ) {
                    continue;
                }
                if (
                    probeRequiredChannelRequestModes.has(channelKey) &&
                    (!dueChannelRequestModeKeys.has(channelKey) || queuedChannelIds.has(channelKey))
                ) {
                    continue;
                }
                const credential = options.credentials.find((candidate) => candidate.id === parsed.credentialId);
                if (!credential) continue;
                candidates.push({
                    scope: 'credential',
                    credential,
                    unhealthyUntil: credentialUnhealthyUntil,
                    requestMode: parsed.requestMode
                });
                queuedCredentialIds.add(credential.id);
            }

            for (const credential of options.credentials) {
                const credentialUnhealthyUntil = unhealthyUntilByCredentialId.get(credential.id) ?? 0;
                const credentialReady =
                    probeRequiredCredentialIds.has(credential.id) &&
                    credentialUnhealthyUntil <= currentTime &&
                    (!probeRequiredChannelIds.has(credential.channelId) ||
                        (dueChannelIds.has(credential.channelId) && !queuedChannelIds.has(credential.channelId)));
                if (credentialReady && !queuedCredentialIds.has(credential.id)) {
                    candidates.push({
                        scope: 'credential',
                        credential,
                        unhealthyUntil: credentialUnhealthyUntil
                    });
                }
            }
            return candidates;
        },
        reportRecoveryProbeSuccess(candidate: ChannelRecoveryProbeCandidate) {
            if (candidate.requestMode) {
                if (candidate.scope === 'channel') {
                    const key = channelRequestModeKey(candidate.credential, candidate.requestMode);
                    if ((unhealthyUntilByChannelRequestMode.get(key) ?? 0) !== candidate.unhealthyUntil) {
                        return false;
                    }
                    unhealthyUntilByChannelRequestMode.delete(key);
                    probeRequiredChannelRequestModes.delete(key);
                    clearCredentialRequestModeCooldownsForChannel(
                        candidate.credential.channelId,
                        candidate.requestMode,
                        candidate.unhealthyUntil
                    );
                    return true;
                }
                const key = credentialRequestModeKey(candidate.credential, candidate.requestMode);
                if ((unhealthyUntilByCredentialRequestMode.get(key) ?? 0) !== candidate.unhealthyUntil) {
                    return false;
                }
                unhealthyUntilByCredentialRequestMode.delete(key);
                probeRequiredCredentialRequestModes.delete(key);
                return true;
            }
            if (candidate.scope === 'channel') {
                if ((unhealthyUntilByChannelId.get(candidate.credential.channelId) ?? 0) !== candidate.unhealthyUntil) {
                    return false;
                }
                unhealthyUntilByChannelId.delete(candidate.credential.channelId);
                probeRequiredChannelIds.delete(candidate.credential.channelId);
                if ((unhealthyUntilByCredentialId.get(candidate.credential.id) ?? 0) <= candidate.unhealthyUntil) {
                    unhealthyUntilByCredentialId.delete(candidate.credential.id);
                    probeRequiredCredentialIds.delete(candidate.credential.id);
                }
                return true;
            }
            if ((unhealthyUntilByCredentialId.get(candidate.credential.id) ?? 0) !== candidate.unhealthyUntil) {
                return false;
            }
            unhealthyUntilByCredentialId.delete(candidate.credential.id);
            probeRequiredCredentialIds.delete(candidate.credential.id);
            return true;
        },
        reportRecoveryProbeFailure(candidate: ChannelRecoveryProbeCandidate, reason) {
            lastFailure = {
                ...(reason ?? {
                    at: now(),
                    scope: candidate.scope
                }),
                ...(candidate.requestMode ? { requestMode: candidate.requestMode } : {})
            };
            recordFailure(candidate.credential, candidate.scope, lastFailure, candidate.requestMode);
            setCooldown(candidate.credential, candidate.scope, candidate.requestMode, lastFailure.retryAfterMs);

            const attemptKey = buildProbeAttemptKey(candidate);
            const attempts = (probeFailureCounts.get(attemptKey) ?? 0) + 1;
            if (attempts < MAX_RECOVERY_PROBE_ATTEMPTS) {
                probeFailureCounts.set(attemptKey, attempts);
                return;
            }
            // 探针反复失败：解除这道闸门，让渠道在冷却到期后重新接受真实流量。
            // 否则一个探针接口不兼容的上游会被永久排除，只能重启进程才能恢复。
            probeFailureCounts.delete(attemptKey);
            clearProbeRequirement(candidate);
        },
        getHealthSummary() {
            // 凭证级 healthy 只说明凭证和渠道没被冷却；请求方式级别的冷却同样是不可用，
            // 否则面板会显示「健康」，而所有请求都因为模式冷却被拒。
            const isCredentialHealthy = (credential: ChannelCredential) => {
                if (!isHealthy(credential)) return false;
                const modes = getEffectiveChannelRequestModes(credential);
                if (modes.length === 0) return true;
                return modes.some((mode) => !isCoolingDown(credential, mode) && !isWaitingForProbe(credential, mode));
            };
            // 待探针数量按实体去重：同一个凭证的两个请求方式都待探针，只算一个凭证。
            const pendingProbeCredentialIds = new Set<string>();
            const pendingProbeChannelIds = new Set<string>();
            for (const credential of options.credentials) {
                const modes = getEffectiveChannelRequestModes(credential);
                // 两个计数各自只看自己那层：凭证级待探针不算渠道待探针，反之亦然。
                const credentialPending =
                    probeRequiredCredentialIds.has(credential.id) ||
                    modes.some((mode) =>
                        probeRequiredCredentialRequestModes.has(credentialRequestModeKey(credential, mode))
                    );
                if (credentialPending) pendingProbeCredentialIds.add(credential.id);
                const channelPending =
                    probeRequiredChannelIds.has(credential.channelId) ||
                    modes.some((mode) => probeRequiredChannelRequestModes.has(channelRequestModeKey(credential, mode)));
                if (channelPending) pendingProbeChannelIds.add(credential.channelId);
            }
            const healthyCredentialCount = options.credentials.filter(isCredentialHealthy).length;
            const healthyChannelCount = channelIds.filter((channelId) =>
                options.credentials.some(
                    (credential) => credential.channelId === channelId && isCredentialHealthy(credential)
                )
            ).length;
            return {
                credentialCount: options.credentials.length,
                healthyCredentialCount,
                unhealthyCredentialCount: options.credentials.length - healthyCredentialCount,
                channelCount: channelIds.length,
                healthyChannelCount,
                unhealthyChannelCount: channelIds.length - healthyChannelCount,
                pendingRecoveryProbeCredentialCount: pendingProbeCredentialIds.size,
                pendingRecoveryProbeChannelCount: pendingProbeChannelIds.size,
                ...(lastFailure ? { lastFailure } : {})
            };
        },
        getHealthSnapshot() {
            const currentTime = now();
            return {
                at: currentTime,
                channels: channelIds.map((channelId) => {
                    const channelCredentials = options.credentials.filter(
                        (credential) => credential.channelId === channelId
                    );
                    const credentials = channelCredentials.map((credential) => {
                        const requestModes = getEffectiveChannelRequestModes(credential).map((mode) => {
                            const cooldownUntil = getCooldownUntil(credential, currentTime, mode);
                            return {
                                mode,
                                state: getHealthState(credential, currentTime, mode),
                                ...(cooldownUntil === undefined ? {} : { cooldownUntil }),
                                probeRequired: isWaitingForProbe(credential, mode)
                            };
                        });
                        const credentialState = getCredentialHealthState(
                            getHealthState(credential, currentTime),
                            requestModes
                        );
                        const credentialCooldownUntil = getCooldownUntil(credential, currentTime);
                        const cooldownUntil =
                            credentialState === 'healthy'
                                ? credentialCooldownUntil
                                : getLatestCooldownUntil(
                                      [
                                          credentialCooldownUntil,
                                          ...requestModes.map((requestMode) => requestMode.cooldownUntil)
                                      ],
                                      currentTime
                                  );
                        const probeRequired =
                            isWaitingForProbe(credential) || requestModes.some((mode) => mode.probeRequired);
                        const lastCredentialFailure = toPublicChannelFailure(getCredentialLastFailure(credential));
                        return {
                            credentialId: credential.id,
                            state: credentialState,
                            ...(cooldownUntil === undefined ? {} : { cooldownUntil }),
                            probeRequired,
                            ...(lastCredentialFailure ? { lastFailure: lastCredentialFailure } : {}),
                            requestModes
                        };
                    });
                    const healthyCredentialCount = credentials.filter(
                        (credential) => credential.state === 'healthy'
                    ).length;
                    return {
                        channelId,
                        upstreamProxy: summarizeOpenAIUpstreamProxy(channelCredentials[0]?.upstreamProxyUrl),
                        credentialCount: credentials.length,
                        healthyCredentialCount,
                        unhealthyCredentialCount: credentials.length - healthyCredentialCount,
                        state:
                            healthyCredentialCount > 0
                                ? ('healthy' as const)
                                : credentials.some((credential) => credential.state === 'probe_pending')
                                  ? ('probe_pending' as const)
                                  : ('cooldown' as const),
                        probeRequired: credentials.some((credential) => credential.probeRequired),
                        credentials
                    };
                })
            };
        },
        getRequestModeHealthSummary() {
            return {
                configuredRequestModes: summarizeCredentialRequestModes(options.credentials),
                effectiveRequestModes: summarizeHealthyRequestModes(options.credentials, isHealthyForRequestMode),
                defaultRequestModePriority: orderChannelRequestModesByPriority({
                    requestModes: CHANNEL_REQUEST_MODES,
                    requestModePriority: options.requestModePriority
                }),
                modes: summarizeRequestModeCoverage(options.credentials, isHealthyForRequestMode),
                effectiveRequestModesByChannel: summarizeHealthyRequestModesByChannel(
                    options.credentials,
                    isHealthyForRequestMode
                )
            };
        }
    };
}

const REQUEST_MODE_KEY_SEPARATOR = '\u0000';

function channelRequestModeKey(credential: ChannelCredential, requestMode: ChannelRequestMode): string {
    return `${credential.channelId}${REQUEST_MODE_KEY_SEPARATOR}${requestMode}`;
}

function credentialRequestModeKey(credential: ChannelCredential, requestMode: ChannelRequestMode): string {
    return `${credential.channelId}${REQUEST_MODE_KEY_SEPARATOR}${credential.id}${REQUEST_MODE_KEY_SEPARATOR}${requestMode}`;
}

function readChannelRequestModeKey(value: string): { channelId: string; requestMode: ChannelRequestMode } | undefined {
    const [channelId, requestMode] = value.split(REQUEST_MODE_KEY_SEPARATOR);
    if (!channelId || !isChannelRequestMode(requestMode)) return undefined;
    return { channelId, requestMode };
}

function readCredentialRequestModeKey(value: string):
    | {
          channelId: string;
          credentialId: string;
          requestMode: ChannelRequestMode;
      }
    | undefined {
    const [channelId, credentialId, requestMode] = value.split(REQUEST_MODE_KEY_SEPARATOR);
    if (!channelId || !credentialId || !isChannelRequestMode(requestMode)) return undefined;
    return { channelId, credentialId, requestMode };
}

function getRankedRequestModeCandidates(
    credentials: readonly ChannelCredential[],
    requestModes: readonly ChannelRequestMode[],
    poolRequestModePriority?: readonly ChannelRequestMode[],
    isEligible: (credential: ChannelCredential, requestMode: ChannelRequestMode) => boolean = () => true
): RankedRequestModeCandidate[] {
    const configuredRequestModes = credentials.flatMap((credential) => getEffectiveChannelRequestModes(credential));
    const poolPriority = orderChannelRequestModesByPriority({
        requestModes: Array.from(new Set(configuredRequestModes)),
        ...(poolRequestModePriority ? { requestModePriority: poolRequestModePriority } : {})
    }).filter((mode) => requestModes.includes(mode));
    const rankedCandidates = credentials.flatMap((credential, credentialIndex) => {
        const credentialRequestModes = getEffectiveChannelRequestModes(credential).filter((mode) =>
            requestModes.includes(mode)
        );
        const usesCredentialPriority = Boolean(
            credential.requestModePriority && credential.requestModePrioritySource !== 'pool'
        );
        const requestModePriority = orderChannelRequestModesByPriority({
            requestModes: credentialRequestModes,
            ...(usesCredentialPriority && credential.requestModePriority
                ? { requestModePriority: credential.requestModePriority }
                : { requestModePriority: poolPriority })
        });
        const rankPriority = usesCredentialPriority ? requestModePriority : poolPriority;
        const sourceRank = usesCredentialPriority
            ? 0
            : poolRequestModePriority || credential.requestModePriority
              ? 1
              : 2;
        return requestModePriority
            .filter((requestMode) => isEligible(credential, requestMode))
            .map((requestMode) => ({
                credential,
                requestMode,
                requestModePriority: rankPriority,
                modeRank: rankPriority.indexOf(requestMode),
                sourceRank,
                credentialIndex
            }));
    });

    return rankedCandidates
        .sort((left, right) => {
            return (
                left.sourceRank - right.sourceRank ||
                left.modeRank - right.modeRank ||
                left.credentialIndex - right.credentialIndex
            );
        })
        .map(({ credential, requestMode, requestModePriority, modeRank, sourceRank }) => ({
            credential,
            requestMode,
            requestModePriority,
            modeRank,
            sourceRank
        }));
}

function selectRankedRequestModeCandidate(
    credentials: ChannelCredential[],
    strategy: RoutingStrategy,
    nextIndex: number,
    affinityKey: string,
    random: () => number,
    rankedCandidates: readonly RankedRequestModeCandidate[]
): { candidate: RankedRequestModeCandidate; nextIndex: number } {
    const [best] = rankedCandidates;
    if (!best) throw new RequestValidationError('请求方式候选选择失败。', 500);
    const candidateBucket = rankedCandidates.filter(
        (candidate) => candidate.sourceRank === best.sourceRank && candidate.modeRank === best.modeRank
    );
    const candidateByCredentialId = new Map(candidateBucket.map((candidate) => [candidate.credential.id, candidate]));

    if (strategy === 'round_robin') {
        const selected = selectRoundRobinHealthy(
            credentials,
            nextIndex,
            (credential) => candidateByCredentialId.has(credential.id),
            best.requestMode
        );
        const candidate = candidateByCredentialId.get(selected.value.id);
        if (!candidate) throw new RequestValidationError('请求方式候选选择失败。', 500);
        return { candidate, nextIndex: selected.nextIndex };
    }

    if (strategy === 'random') {
        const index = Math.min(Math.floor(random() * candidateBucket.length), candidateBucket.length - 1);
        const candidate = candidateBucket[index];
        if (!candidate) throw new RequestValidationError('请求方式候选选择失败。', 500);
        return { candidate, nextIndex };
    }

    const startIndex = stableHash(affinityKey) % credentials.length;
    for (let offset = 0; offset < credentials.length; offset += 1) {
        const credential = credentials[(startIndex + offset) % credentials.length];
        const candidate = candidateByCredentialId.get(credential.id);
        if (candidate) return { candidate, nextIndex };
    }

    throw new RequestValidationError('请求方式候选选择失败。', 500);
}

function isChannelRequestMode(value: string | undefined): value is ChannelRequestMode {
    return Boolean(value && (CHANNEL_REQUEST_MODES as readonly string[]).includes(value));
}

function findChannelRequestModeProbeCredential(
    credentials: ChannelCredential[],
    channelId: string,
    requestMode: ChannelRequestMode,
    unhealthyUntilByCredentialRequestMode: Map<string, number>,
    unhealthyUntilByCredentialId: Map<string, number>,
    probeRequiredCredentialIds: Set<string>,
    currentTime: number
): ChannelCredential | undefined {
    return credentials.find(
        (credential) =>
            credential.channelId === channelId &&
            channelSupportsRequestMode(credential, requestMode) &&
            !probeRequiredCredentialIds.has(credential.id) &&
            (unhealthyUntilByCredentialId.get(credential.id) ?? 0) <= currentTime &&
            (unhealthyUntilByCredentialRequestMode.get(credentialRequestModeKey(credential, requestMode)) ?? 0) <=
                currentTime
    );
}

function selectRoundRobinHealthy(
    credentials: ChannelCredential[],
    startIndex: number,
    isHealthy: (credential: ChannelCredential) => boolean,
    requestMode?: ChannelRequestMode,
    retryAfterSeconds?: number
): { value: ChannelCredential; nextIndex: number } {
    for (let offset = 0; offset < credentials.length; offset += 1) {
        const index = (startIndex + offset) % credentials.length;
        const credential = credentials[index];
        if (isHealthy(credential)) {
            return {
                value: credential,
                nextIndex: (index + 1) % credentials.length
            };
        }
    }

    throw new RequestValidationError(
        requestMode
            ? `当前没有支持 ${requestMode} 的健康渠道凭证。请调整请求策略或 OPENAI_CHANNEL_N_REQUEST_MODES。`
            : '当前没有可用的健康渠道凭证。',
        503,
        buildChannelUnavailableDetails(retryAfterSeconds),
        'channel_unavailable'
    );
}

export function getChannelPoolSummary(config: ChannelPoolConfig): ChannelPoolSummary {
    const channels = new Map<
        string,
        {
            id: string;
            baseUrl?: string;
            upstreamProxy: UpstreamProxySummary;
            upstreamProfile: ImageUpstreamProfileId;
            effectiveProfile: ImageUpstreamProfile;
            hasExtraHeaders: boolean;
            requestHeaders: ReturnType<typeof summarizeUpstreamRequestHeaders>;
            providerManifest?: ImageProviderManifestSummary;
            requestModes: readonly ChannelRequestMode[];
            requestModePriority: readonly ChannelRequestMode[];
            credentialCount: number;
        }
    >();

    config.credentials.forEach((credential) => {
        const existing = channels.get(credential.channelId);
        if (existing) {
            existing.credentialCount += 1;
            return;
        }
        channels.set(credential.channelId, {
            id: credential.channelId,
            baseUrl: credential.baseUrl,
            upstreamProxy: summarizeOpenAIUpstreamProxy(credential.upstreamProxyUrl),
            upstreamProfile: credential.upstreamProfile,
            effectiveProfile: credential.providerProfile || IMAGE_UPSTREAM_PROFILES[credential.upstreamProfile],
            hasExtraHeaders: Boolean(credential.upstreamHeaders),
            requestHeaders: summarizeUpstreamRequestHeaders(credential.upstreamHeaders),
            ...(credential.providerManifest ? { providerManifest: credential.providerManifest } : {}),
            requestModes: getEffectiveChannelRequestModes(credential),
            requestModePriority: orderChannelRequestModesByPriority({
                requestModes: getEffectiveChannelRequestModes(credential),
                requestModePriority: credential.requestModePriority
            }),
            credentialCount: 1
        });
    });

    return {
        credentialCount: config.credentials.length,
        channelCount: channels.size,
        strategy: config.strategy,
        ...(config.requestModePriority ? { requestModePriority: config.requestModePriority } : {}),
        channels: Array.from(channels.values())
    };
}

function summarizeCredentialRequestModes(credentials: ChannelCredential[]): readonly ChannelRequestMode[] {
    return CHANNEL_REQUEST_MODES.filter((mode) =>
        credentials.some((credential) => getEffectiveChannelRequestModes(credential).includes(mode))
    );
}

function summarizeHealthyRequestModes(
    credentials: ChannelCredential[],
    isHealthyForRequestMode: (credential: ChannelCredential, mode: ChannelRequestMode) => boolean
): readonly ChannelRequestMode[] {
    return CHANNEL_REQUEST_MODES.filter((mode) =>
        credentials.some((credential) => isHealthyForRequestMode(credential, mode))
    );
}

function summarizeHealthyRequestModesByChannel(
    credentials: ChannelCredential[],
    isHealthyForRequestMode: (credential: ChannelCredential, mode: ChannelRequestMode) => boolean
): Array<{
    channelId: string;
    requestModes: readonly ChannelRequestMode[];
    requestModePriority: readonly ChannelRequestMode[];
}> {
    return Array.from(new Set(credentials.map((credential) => credential.channelId))).flatMap((channelId) => {
        const channelCredentials = credentials.filter((credential) => credential.channelId === channelId);
        const requestModes = summarizeHealthyRequestModes(channelCredentials, isHealthyForRequestMode);
        const requestModePriority = orderChannelRequestModesByPriority({
            requestModes,
            requestModePriority: channelCredentials[0]?.requestModePriority
        });
        return requestModes.length ? [{ channelId, requestModes, requestModePriority }] : [];
    });
}

function summarizeRequestModeCoverage(
    credentials: ChannelCredential[],
    isHealthyForRequestMode: (credential: ChannelCredential, mode: ChannelRequestMode) => boolean
): ChannelRequestModeHealthSummary['modes'] {
    return CHANNEL_REQUEST_MODES.map((mode) => {
        const configuredCredentials = credentials.filter((credential) =>
            getEffectiveChannelRequestModes(credential).includes(mode)
        );
        const healthyModeCredentials = credentials.filter((credential) => isHealthyForRequestMode(credential, mode));
        return {
            mode,
            configuredCredentialCount: configuredCredentials.length,
            healthyCredentialCount: healthyModeCredentials.length,
            configuredChannelCount: new Set(configuredCredentials.map((credential) => credential.channelId)).size,
            healthyChannelCount: new Set(healthyModeCredentials.map((credential) => credential.channelId)).size
        };
    });
}

export function resolveEffectiveCredential(options: {
    requestApiKey: string;
    requestApiBaseUrl: string;
    legacyBaseUrl?: string;
    legacyUpstreamProxyUrl?: string;
    selectedCredential?: ChannelCredential;
}): EffectiveCredential {
    if (options.requestApiKey) {
        const requestProfile = readImageUpstreamProfile({
            baseUrl: options.requestApiBaseUrl || options.legacyBaseUrl
        });
        return {
            apiKey: options.requestApiKey,
            baseUrl: options.requestApiBaseUrl || normalizeOptionalString(options.legacyBaseUrl),
            ...(options.legacyUpstreamProxyUrl ? { upstreamProxyUrl: options.legacyUpstreamProxyUrl } : {}),
            upstreamProfile: requestProfile.id
        };
    }

    return {
        apiKey: options.selectedCredential?.apiKey,
        baseUrl: options.selectedCredential?.baseUrl,
        ...(options.selectedCredential?.upstreamProxyUrl
            ? { upstreamProxyUrl: options.selectedCredential.upstreamProxyUrl }
            : {}),
        upstreamProfile: options.selectedCredential?.upstreamProfile || DEFAULT_EFFECTIVE_PROFILE_ID,
        ...(options.selectedCredential?.providerProfile
            ? { providerProfile: options.selectedCredential.providerProfile }
            : {}),
        upstreamHeaders: options.selectedCredential?.upstreamHeaders,
        selectedCredential: options.selectedCredential
    };
}

export function isCredentialFailure(error: unknown): boolean {
    if (error instanceof ChannelCapacityQueueError) {
        return false;
    }
    const status = readErrorNumber(error, 'status') ?? readNestedErrorNumber(error, 'status');
    if (status === 401 || status === 403 || status === 429) {
        return true;
    }

    const code = readErrorString(error, 'code') || readNestedErrorString(error, 'code');
    return (
        code === 'invalid_api_key' ||
        code === 'insufficient_quota' ||
        code === 'rate_limit_exceeded' ||
        code === 'account_deactivated'
    );
}

export function isChannelRequestModeFailure(error: unknown, requestMode?: ChannelRequestMode): boolean {
    if (!requestMode || !requestMode.startsWith('responses-')) {
        return false;
    }
    const status = readErrorStatusCode(error);
    if (status !== 403) {
        return false;
    }
    const message = readErrorMessage(error);
    return /image generation is not enabled for this group/i.test(message);
}

export function isChannelFailure(error: unknown): boolean {
    if (error instanceof ChannelCapacityQueueError) {
        return false;
    }
    if (error instanceof RequestValidationError || isCredentialFailure(error)) {
        return false;
    }
    if (isConnectionFailure(error)) {
        return true;
    }
    const status = readErrorNumber(error, 'status') ?? readNestedErrorNumber(error, 'status');
    return (
        status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        status === 520 ||
        status === 522 ||
        status === 523 ||
        status === 524
    );
}

export function describeChannelFailure(
    error: unknown,
    scope: 'credential' | 'channel',
    at = Date.now()
): ChannelFailureReason {
    const retryAfterMs = readRetryAfterMs(error);
    return {
        at,
        scope,
        ...readStatusField(error),
        ...readErrorStringField(error, 'code'),
        ...readRequestIdField(error),
        ...readErrorStringField(error, 'message'),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
    };
}

function readRetryAfterMs(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const record = error as Record<string, unknown>;
    const directMs = record.retryAfterMs;
    if (typeof directMs === 'number' && Number.isFinite(directMs) && directMs > 0) return directMs;
    const seconds = record.retryAfterSeconds ?? record.retry_after_seconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    const response = record.response;
    if (typeof response === 'object' && response !== null) {
        const headers = (response as { headers?: unknown }).headers;
        const raw =
            typeof headers === 'object' && headers !== null && 'get' in headers
                ? (headers as { get(name: string): string | null }).get('retry-after')
                : undefined;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : undefined;
    }
    return undefined;
}

export function toPublicChannelFailure(
    reason: ChannelFailureReason | undefined
): PublicChannelFailureReason | undefined {
    if (!reason) {
        return undefined;
    }
    return {
        at: reason.at,
        scope: reason.scope,
        ...(reason.status === undefined ? {} : { status: reason.status }),
        ...(reason.code === undefined ? {} : { code: reason.code }),
        ...(reason.requestId === undefined ? {} : { requestId: reason.requestId }),
        ...(reason.requestMode === undefined ? {} : { requestMode: reason.requestMode }),
        ...(reason.model === undefined ? {} : { model: reason.model })
    };
}

function parseLegacyConfig(
    env: Record<string, string | undefined>,
    globalUpstreamProxyUrl: string | undefined
): ChannelPoolConfig {
    const apiKey = env.OPENAI_API_KEY?.trim();
    const baseUrl = normalizeOptionalString(env.OPENAI_API_BASE_URL);

    if (!apiKey) {
        return { strategy: DEFAULT_STRATEGY, credentials: [] };
    }

    if (baseUrl) {
        validateApiBaseUrl(baseUrl, {
            allowedPlainHttpBaseUrls: readPlainHttpApiBaseUrlAllowlist(env.OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS)
        });
    }

    const rawProfile = readOptionalEnv(env, 'OPENAI_UPSTREAM_PROFILE');
    if (rawProfile && !isValidImageUpstreamProfileId(rawProfile)) {
        throw new RequestValidationError('OPENAI_UPSTREAM_PROFILE 必须是 openai-compatible 或 matsca。', 500);
    }
    const requestModes = parseChannelRequestModes(env.OPENAI_UPSTREAM_REQUEST_MODES, 'OPENAI_UPSTREAM_REQUEST_MODES');
    const requestModePriority = parseChannelRequestModePriority(
        env.OPENAI_UPSTREAM_REQUEST_MODE_PRIORITY,
        'OPENAI_UPSTREAM_REQUEST_MODE_PRIORITY'
    );

    return {
        strategy: DEFAULT_STRATEGY,
        ...(requestModePriority ? { requestModePriority } : {}),
        credentials: [
            {
                id: 'default#0',
                channelId: 'default',
                apiKey,
                baseUrl,
                ...(globalUpstreamProxyUrl ? { upstreamProxyUrl: globalUpstreamProxyUrl } : {}),
                upstreamProfile: readImageUpstreamProfile({
                    explicitProfile: rawProfile,
                    channelId: 'default',
                    baseUrl
                }).id,
                ...(requestModes ? { requestModes } : {}),
                ...(requestModePriority ? { requestModePriority, requestModePrioritySource: 'pool' as const } : {})
            }
        ]
    };
}

function parseNumberedChannel(
    env: Record<string, string | undefined>,
    channelIndex: number,
    globalRequestModePriority?: ChannelRequestMode[],
    globalUpstreamProxyUrl?: string
): ChannelCredential[] {
    const channelId = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_ID`) || `channel-${channelIndex}`;
    const rawApiKeys = readRequiredEnv(env, `OPENAI_CHANNEL_${channelIndex}_API_KEYS`);
    const baseUrl = normalizeOptionalString(env[`OPENAI_CHANNEL_${channelIndex}_BASE_URL`]);
    const upstreamProxyUrl =
        readOpenAIUpstreamProxyUrl(env, `OPENAI_CHANNEL_${channelIndex}_PROXY_URL`) ?? globalUpstreamProxyUrl;
    const upstreamProfile = readChannelProfile(env, channelIndex, channelId, baseUrl);
    const upstreamHeaders = readChannelUpstreamHeaders(env, channelIndex, upstreamProfile);
    const providerManifest = readChannelProviderManifest(env, channelIndex, upstreamProfile);
    const providerProfile = providerManifest ? createProviderManifestProfile(providerManifest) : undefined;
    const failureCooldownMs = readOptionalPositiveIntegerEnv(env, `OPENAI_CHANNEL_${channelIndex}_FAILURE_COOLDOWN_MS`);
    const requestModes = parseChannelRequestModes(
        env[`OPENAI_CHANNEL_${channelIndex}_REQUEST_MODES`],
        `OPENAI_CHANNEL_${channelIndex}_REQUEST_MODES`
    );
    const channelRequestModePriority = parseChannelRequestModePriority(
        env[`OPENAI_CHANNEL_${channelIndex}_REQUEST_MODE_PRIORITY`],
        `OPENAI_CHANNEL_${channelIndex}_REQUEST_MODE_PRIORITY`
    );
    validateChannelRequestModePriority({
        channelIndex,
        requestModes: getEffectiveChannelRequestModes({ requestModes }),
        requestModePriority: channelRequestModePriority
    });
    const requestModePriority = channelRequestModePriority ?? globalRequestModePriority;
    const models = normalizeOptionalString(env[`OPENAI_CHANNEL_${channelIndex}_MODELS`])
        ?.split(',')
        .map((model) => model.trim())
        .filter(Boolean);
    if (baseUrl) {
        validateApiBaseUrl(baseUrl, {
            allowedPlainHttpBaseUrls: readPlainHttpApiBaseUrlAllowlist(env.OPENAI_ALLOWED_PLAIN_HTTP_API_BASE_URLS)
        });
    }

    const apiKeys = rawApiKeys
        .split(',')
        .map((apiKey) => apiKey.trim())
        .filter(Boolean);
    if (apiKeys.length === 0) {
        throw new RequestValidationError(`OPENAI_CHANNEL_${channelIndex}_API_KEYS must contain at least one key.`, 500);
    }

    return apiKeys.map((apiKey, keyIndex) => ({
        id: `${channelId}#${keyIndex}`,
        channelId,
        apiKey,
        baseUrl,
        ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
        upstreamProfile,
        ...(upstreamHeaders ? { upstreamHeaders } : {}),
        ...(providerManifest ? { providerManifest: createProviderManifestSummary(providerManifest) } : {}),
        ...(providerProfile ? { providerProfile } : {}),
        ...(failureCooldownMs ? { failureCooldownMs } : {}),
        ...(requestModes ? { requestModes } : {}),
        ...(requestModePriority
            ? {
                  requestModePriority,
                  requestModePrioritySource: channelRequestModePriority ? ('channel' as const) : ('pool' as const)
              }
            : {}),
        ...(models?.length ? { models } : {})
    }));
}

function validateChannelRequestModePriority(options: {
    channelIndex: number;
    requestModes: readonly ChannelRequestMode[];
    requestModePriority?: readonly ChannelRequestMode[];
}): void {
    if (!options.requestModePriority?.length) return;
    const allowed = new Set(options.requestModes);
    const unsupported = options.requestModePriority.filter((mode) => !allowed.has(mode));
    if (unsupported.length === 0) return;
    throw new RequestValidationError(
        `OPENAI_CHANNEL_${options.channelIndex}_REQUEST_MODE_PRIORITY 只能包含 OPENAI_CHANNEL_${options.channelIndex}_REQUEST_MODES 允许的请求方式：${unsupported.join(', ')} 不在白名单内。`,
        500
    );
}

const DEFAULT_EFFECTIVE_PROFILE_ID: ImageUpstreamProfileId = 'openai-compatible';

function readChannelProfile(
    env: Record<string, string | undefined>,
    channelIndex: number,
    channelId: string,
    baseUrl: string | undefined
): ImageUpstreamProfileId {
    const rawProfile = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_PROFILE`);
    if (rawProfile && !isValidImageUpstreamProfileId(rawProfile)) {
        throw new RequestValidationError(
            `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_PROFILE 必须是 openai-compatible 或 matsca。`,
            500
        );
    }
    return readImageUpstreamProfile({ explicitProfile: rawProfile, channelId, baseUrl }).id;
}

function readChannelUpstreamHeaders(
    env: Record<string, string | undefined>,
    channelIndex: number,
    upstreamProfile: ImageUpstreamProfileId
): UpstreamRequestHeaders | undefined {
    const baseHeaders = readChannelConfiguredHeaders(env, channelIndex);
    const appId = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_MATSCA_APP_ID`);
    const appSecret = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_MATSCA_APP_SECRET`);
    if (!appId && !appSecret) return baseHeaders;
    if (upstreamProfile !== 'matsca') {
        throw new RequestValidationError(
            `OPENAI_CHANNEL_${channelIndex}_MATSCA_APP_ID 只能用于 matsca upstream profile。`,
            500
        );
    }
    if (!appId || !appSecret) {
        throw new RequestValidationError(
            `OPENAI_CHANNEL_${channelIndex}_MATSCA_APP_ID 和 OPENAI_CHANNEL_${channelIndex}_MATSCA_APP_SECRET 必须成对配置。`,
            500
        );
    }
    return mergeUpstreamHeaders(baseHeaders, buildMatscaAppHeaders({ appId, appSecret }));
}

function readChannelConfiguredHeaders(
    env: Record<string, string | undefined>,
    channelIndex: number
): UpstreamRequestHeaders | undefined {
    const userAgent = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_USER_AGENT`);
    const jsonHeaders = readChannelJsonHeaders(env, channelIndex);
    return mergeUpstreamHeaders(
        userAgent ? { 'User-Agent': userAgent } : undefined,
        normalizeConfiguredUpstreamHeaders(jsonHeaders, `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_HEADERS_JSON`)
    );
}

function readChannelJsonHeaders(
    env: Record<string, string | undefined>,
    channelIndex: number
): UpstreamRequestHeaders | undefined {
    const rawHeaders = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_HEADERS_JSON`);
    if (!rawHeaders) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawHeaders);
    } catch {
        throw new RequestValidationError(
            `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_HEADERS_JSON 必须是 JSON 对象。`,
            500
        );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new RequestValidationError(
            `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_HEADERS_JSON 必须是 JSON 对象。`,
            500
        );
    }
    const headers: UpstreamRequestHeaders = {};
    for (const [name, value] of Object.entries(parsed)) {
        if (typeof value !== 'string') {
            throw new RequestValidationError(
                `OPENAI_CHANNEL_${channelIndex}_UPSTREAM_HEADERS_JSON 的值必须都是字符串。`,
                500
            );
        }
        headers[name] = value;
    }
    return headers;
}

function readChannelProviderManifest(
    env: Record<string, string | undefined>,
    channelIndex: number,
    upstreamProfile: ImageUpstreamProfileId
): ImageProviderManifest | undefined {
    const rawManifest = readOptionalEnv(env, `OPENAI_CHANNEL_${channelIndex}_PROVIDER_MANIFEST`);
    if (!rawManifest) return undefined;
    const manifest = parseImageProviderManifest(rawManifest);
    if ((manifest.base_profile || DEFAULT_EFFECTIVE_PROFILE_ID) !== upstreamProfile) {
        throw new RequestValidationError(
            `OPENAI_CHANNEL_${channelIndex}_PROVIDER_MANIFEST base_profile 必须和该渠道 upstream profile 一致。`,
            500
        );
    }
    return manifest;
}

function readStrategy(value: unknown, fieldName: string): RoutingStrategy {
    if (value === undefined || value === null || value === '') {
        return DEFAULT_STRATEGY;
    }
    if (typeof value !== 'string' || !VALID_STRATEGIES.has(value as RoutingStrategy)) {
        throw new RequestValidationError(`${fieldName} 必须是 sticky、round_robin 或 random。`, 500);
    }
    return value as RoutingStrategy;
}

function readConfiguredChannelIndexes(env: Record<string, string | undefined>): number[] {
    const indexes = new Set<number>();
    Object.keys(env).forEach((key) => {
        const match = key.match(CHANNEL_KEY_PATTERN);
        if (!match) return;
        indexes.add(Number(match[1]));
    });
    return Array.from(indexes).sort((left, right) => left - right);
}

function readRequiredEnv(env: Record<string, string | undefined>, fieldName: string): string {
    const value = env[fieldName];
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new RequestValidationError(`${fieldName} 必填。`, 500);
    }
    return value.trim();
}

function readOptionalEnv(env: Record<string, string | undefined>, fieldName: string): string | undefined {
    const value = env[fieldName];
    if (typeof value !== 'string') {
        return undefined;
    }
    const normalized = value.trim();
    return normalized || undefined;
}

function readOptionalPositiveIntegerEnv(
    env: Record<string, string | undefined>,
    fieldName: string
): number | undefined {
    const value = readOptionalEnv(env, fieldName);
    if (!value || !/^\d+$/.test(value)) {
        return undefined;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeOptionalString(value: unknown): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== 'string') {
        throw new RequestValidationError('渠道 baseUrl 必须是字符串。', 500);
    }
    const normalized = value.trim();
    return normalized || undefined;
}

function stableHash(value: string): number {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function readErrorNumber(error: unknown, fieldName: string): number | undefined {
    if (typeof error !== 'object' || error === null || !(fieldName in error)) {
        return undefined;
    }
    const value = (error as Record<string, unknown>)[fieldName];
    return typeof value === 'number' ? value : undefined;
}

function readStatusField(error: unknown): { status?: number } {
    const value = readErrorStatusCode(error);
    return value === undefined ? {} : { status: value };
}

function readRequestIdField(error: unknown): { requestId?: string } {
    const value =
        readErrorString(error, 'requestID') ||
        readNestedErrorString(error, 'requestID') ||
        readErrorString(error, 'requestId') ||
        readNestedErrorString(error, 'requestId');
    return value ? { requestId: value } : {};
}

function readErrorStringField(error: unknown, fieldName: 'code' | 'message'): { code?: string; message?: string } {
    const value = readErrorString(error, fieldName) || readNestedErrorString(error, fieldName);
    if (!value) {
        return {};
    }
    return { [fieldName]: value };
}

function readErrorString(error: unknown, fieldName: string): string | undefined {
    if (typeof error !== 'object' || error === null || !(fieldName in error)) {
        return undefined;
    }
    const value = (error as Record<string, unknown>)[fieldName];
    return typeof value === 'string' ? value : undefined;
}

function readNestedErrorString(error: unknown, fieldName: string): string | undefined {
    if (typeof error !== 'object' || error === null || !('error' in error)) {
        return undefined;
    }
    return readErrorString((error as { error?: unknown }).error, fieldName);
}

function readNestedErrorNumber(error: unknown, fieldName: string): number | undefined {
    if (typeof error !== 'object' || error === null || !('error' in error)) {
        return undefined;
    }
    return readErrorNumber((error as { error?: unknown }).error, fieldName);
}

function readErrorStatusCode(error: unknown): number | undefined {
    return (
        readErrorNumber(error, 'status') ??
        readErrorNumber(error, 'statusCode') ??
        readErrorNumber(error, 'status_code') ??
        readNestedErrorNumber(error, 'status') ??
        readNestedErrorNumber(error, 'statusCode') ??
        readNestedErrorNumber(error, 'status_code') ??
        readStatusCodeFromMessage(readErrorMessage(error))
    );
}

function readErrorMessage(error: unknown): string {
    if (typeof error === 'string') return error;
    return [
        readErrorString(error, 'message'),
        readNestedErrorString(error, 'message'),
        readErrorString(error, 'detail'),
        readNestedErrorString(error, 'detail'),
        readErrorString(error, 'raw'),
        readNestedErrorString(error, 'raw')
    ]
        .filter((value): value is string => Boolean(value))
        .join('\n');
}

function readStatusCodeFromMessage(message: string): number | undefined {
    // 上游不只用一种写法：`status=403`、`Error code: 403`、`HTTP 403`、
    // `403 Forbidden` 都见过。只认第一种会把「渠道不支持该请求模式」
    // 这类可恢复错误当成未知失败，白跑一轮重试。
    const patterns = [
        /\bstatus(?:_code)?\s*=\s*(\d{3})\b/i,
        /\berror[ _-]?code\s*[:=]\s*(\d{3})\b/i,
        /\bhttp(?:\/\d(?:\.\d)?)?\s+(\d{3})\b/i,
        /(?:^|\s)([45]\d{2})\s+(?:error|bad request|unauthorized|forbidden|not found|too many|internal|bad gateway|service unavailable|gateway timeout)\b/i
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(message);
        if (!match) continue;
        const status = Number(match[1]);
        if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
    }
    return undefined;
}

function isConnectionFailure(error: unknown): boolean {
    const name = readErrorString(error, 'name') || readConstructorName(error);
    if (name === 'APIConnectionError' || name === 'APIConnectionTimeoutError') {
        return true;
    }

    const code = readErrorString(error, 'code') || readCauseChainString(error, 'code');
    if (
        code === 'ENOTFOUND' ||
        code === 'ECONNRESET' ||
        code === 'ECONNREFUSED' ||
        code === 'ETIMEDOUT' ||
        code === 'EAI_AGAIN'
    ) {
        return true;
    }

    const message = (readErrorString(error, 'message') || '')
        .trim()
        .toLowerCase()
        .replace(/[.!?]+$/, '');
    return (
        message.includes('connection error') ||
        message.includes('request timed out') ||
        message.includes('fetch failed')
    );
}

function readConstructorName(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) {
        return undefined;
    }
    const constructorValue = (error as { constructor?: unknown }).constructor;
    if (typeof constructorValue !== 'function') {
        return undefined;
    }
    return constructorValue.name;
}

function readCauseChainString(error: unknown, fieldName: string, depth = 0): string | undefined {
    if (depth > 4 || typeof error !== 'object' || error === null || !('cause' in error)) {
        return undefined;
    }
    const cause = (error as { cause?: unknown }).cause;
    return readErrorString(cause, fieldName) || readCauseChainString(cause, fieldName, depth + 1);
}
