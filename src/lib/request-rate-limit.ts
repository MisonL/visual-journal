// 生成类接口的按客户端限流。
//
// 之前只有渠道并发队列（capacityPerCredential / maxSize），它限制的是“同时跑几个”，
// 不限制“单位时间内能提交多少”。访问码是共享的，码一旦扩散，任何人都能无限刷生成请求。
// 这里补一层滑动窗口限流：按来源 IP 计数，可配置额度，超限返回 429 并给出 Retry-After。
import { resetConfigWarningsForTests, shown, warnConfigOnce } from './config-warning';

const DEFAULT_MAX_REQUESTS = 60;
const DEFAULT_WINDOW_MS = 60_000;
export const MAX_TRACKED_CLIENTS = 5_000;
// 配置上界分两档：每窗口请求数取到十万已远超任何真实额度；窗口按「一天」封顶，
// 否则 `VJ_RATE_LIMIT_WINDOW_MS=86400000` 这类合法值会被同一个上限误杀。
const MAX_CONFIG_REQUESTS = 100_000;
// 全局兜底桶的容量上界，与 auth-attempt-limit.ts 的 MAX_GLOBAL_BUCKET_CAPACITY 同一口径：
// 桶里存的是时间戳数组，每次判定都要整表 filter，涨到百万级时限流器自己就成了放大器。
const WRITE_GLOBAL_BUCKET_CAPACITY = 100_000;
// 可信代理跳数的上界：真实部署不会有几十层反代，写更大的数没有意义，还会让运维以为
// 需要几十层信任链。链长小于跳数时本就不会取到不可信的项——resolveClientKey 在那种
// 情况下整条链归共享桶并告警；这里只是给旋钮一个有界的合法区间（0-8）。
const MAX_TRUSTED_PROXY_HOPS = 8;
const MAX_CONFIG_WINDOW_MS = 86_400_000;

export type RequestRateLimitConfig = {
    max: number;
    windowMs: number;
};

export type RequestRateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * 读一个正整数上限。注意 `Number()` 也认 '0x10'→16、'1e3'→1000 这类写法，这里只保证
 * 「非正数与非整数按未配」，没有做十进制字面量白名单；`auth-attempt-limit.ts` 里的同名
 * 函数现在有三份副本（本文件、auth-attempt-limit.ts、images/route.ts 的 readUploadAttemptMax，
 * 连同一套 `Number()` 宽松：`0x10`→16、`1e3`→1000 都当正整数收下），改动时要三处一起看。
 */

function readPositiveInt(
    raw: string | undefined,
    { cap = MAX_CONFIG_REQUESTS, name }: { cap?: number; name?: string } = {}
): number | undefined {
    const value = raw?.trim();
    if (!value) return undefined;
    const parsed = Number(value);
    // 小数必须当没配：`VJ_RATE_LIMIT_MAX=0.5` 被 floor 成 0 之后，判定式是
    // `recent.length >= 0`，恒真——生成与所有写接口（现四条，见 consumeWriteRateLimit）
    // 每一发都 429 且永远不自愈。
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
        // `c21b4f6` 之前这里直接 return undefined：写 `VJ_RATE_LIMIT_MAX=two` 静默回落默认 60，
        // 运维从日志里查不到是这个键写错了。另两份读取器（auth-attempt-limit、
        // images/route 的上传上限）在同样位置都有告警，只有这份没有——CHANGELOG 那句
        // 「七个旋钮统一非法必告警」当时在这一个键上就不成立。
        warnConfigOnce(
            `rate-limit:invalid:${name ?? '未知键'}`,
            `[rate-limit] 配置 ${name ?? '未知键'}=${shown(raw)} 不是正整数，按未配处理`
        );
        return undefined;
    }
    // 夹上界：`VJ_RATE_LIMIT_MAX=1e9` 会把闸变成摆设，`VJ_RATE_LIMIT_WINDOW_MS=1e12` 会让
    // Retry-After 报出「三十一世纪」；这类值一律夹到上界并告警（见下面的夹取分支）。
    if (parsed > cap) {
        // **夹到上界，不是按未配回落**：测试跑手 `scripts/run-tests.mjs:23` 会把
        // `VJ_RATE_LIMIT_MAX` 预置成 1000000（意思是「整套测试不要限流」）。`22c3178` 之前按未配处理
        // 等于把它悄悄收成 60，整轮 npm test 立刻红出三十多条 429（实测 33 条）。
        // 越界一律往「更宽但仍有界」的方向夹，绝不反向把用户/工具要的宽松收紧。
        warnConfigOnce(
            `rate-limit:cap:${name ?? '未知键'}:${cap}`,
            `[rate-limit] 配置 ${name ?? '未知键'}=${shown(raw)} 超出上界 ${cap}，按 ${cap} 处理`
        );
        return cap;
    }
    return parsed;
}

export function readTrustedProxyHops(env: Record<string, string | undefined> = process.env): number {
    const raw = env.VJ_TRUSTED_PROXY_HOPS?.trim();
    if (!raw) return 1;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0 || Object.is(parsed, -0) || parsed > MAX_TRUSTED_PROXY_HOPS) {
        // 这个旋钮直接决定「从 XFF 右端往左数第几个地址当客户端」，写错就等于把限流键
        // 指到错误的来源上。回落 1 是对的，但必须出声——同文件的额度旋钮都已按「非法/越界必告警」
        // 处理，这里原来是全文件唯一一处静默回落。
        warnConfigOnce(
            'rate-limit:hops:invalid',
            `[rate-limit] 配置 VJ_TRUSTED_PROXY_HOPS=${shown(raw)} 不是 0-${MAX_TRUSTED_PROXY_HOPS} 的整数，按 1 跳处理`
        );
        return 1;
    }
    return parsed;
}

export function readRequestRateLimitConfig(
    env: Record<string, string | undefined> = process.env
): RequestRateLimitConfig | null {
    if (env.VJ_RATE_LIMIT_DISABLED?.trim() === '1') return null;
    return {
        max: readPositiveInt(env.VJ_RATE_LIMIT_MAX, { name: 'VJ_RATE_LIMIT_MAX' }) ?? DEFAULT_MAX_REQUESTS,
        windowMs:
            readPositiveInt(env.VJ_RATE_LIMIT_WINDOW_MS, {
                cap: MAX_CONFIG_WINDOW_MS,
                name: 'VJ_RATE_LIMIT_WINDOW_MS'
            }) ?? DEFAULT_WINDOW_MS
    };
}

/** 滑动窗口计数器。同一个 key 在 windowMs 内超过 max 次即拒绝。 */
export class RequestRateWindow {
    private readonly hits = new Map<string, number[]>();

    constructor(
        private readonly config: RequestRateLimitConfig,
        private readonly now: () => number = () => Date.now()
    ) {}

    consume(key: string): RequestRateLimitDecision {
        const now = this.now();
        const cutoff = now - this.config.windowMs;
        if (!this.hits.has(key) && this.hits.size >= MAX_TRACKED_CLIENTS) {
            this.pruneExpired(cutoff);
            // 表满时不淘汰活跃客户端：淘汰会把被打满的桶重置，攻击者塞够新 key 就能洗白额度。
            // 代价是超出容量后的新来源先被挡下（需要真实的大量不同来源才会触发）。
            if (this.hits.size >= MAX_TRACKED_CLIENTS) {
                return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(this.config.windowMs / 1000)) };
            }
        }
        const recent = (this.hits.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
        if (recent.length >= this.config.max) {
            // 拒绝路径也要把过期时间戳写回去（recent 已滤过一遍），否则打满的桶会一直抱着
            // 整窗口的旧时间戳。这里与插入顺序无关：表满时不淘汰任何活跃桶（上面那条分支），
            // 所以不存在「按最旧条目清」的通道，删了再 set 只是为了写入过滤后的数组。
            this.hits.delete(key);
            this.hits.set(key, recent);
            const earliest = recent[0] ?? now;
            const retryAfterMs = Math.max(0, earliest + this.config.windowMs - now);
            return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
        }
        recent.push(now);
        this.hits.delete(key);
        this.hits.set(key, recent);
        this.pruneExpired(cutoff);
        return { allowed: true };
    }

    /**
     * 只读判断：这个客户端现在是否已经超限。给「先检查、失败才计数」的场景用，
     * 避免把本应放行的正确请求也算进额度里。
     */
    wouldExceed(key: string): { blocked: false } | { blocked: true; retryAfterSeconds: number } {
        const now = this.now();
        const cutoff = now - this.config.windowMs;
        const recent = (this.hits.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
        if (recent.length < this.config.max) return { blocked: false };
        const earliest = recent[0] ?? now;
        const retryAfterMs = Math.max(0, earliest + this.config.windowMs - now);
        return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    /**
     * 清掉单个键的计数。调用方（auth-attempt-limit）只拿它清**来源桶**：
     * 全局兜底桶一旦被任何一次成功清零，撞库预算就等于按登录频次重新充满。
     */
    clear(key: string): void {
        this.hits.delete(key);
    }

    /** 清空计数，测试和配置热更新时使用。 */
    reset(): void {
        this.hits.clear();
    }

    trackedClients(): number {
        return this.hits.size;
    }

    private pruneExpired(cutoff: number): void {
        for (const [key, timestamps] of this.hits) {
            if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) this.hits.delete(key);
        }
    }
}

/**
 * 按 RFC7239 拆 `Forwarded` 的元素：逗号是元素分隔符，但引号里的逗号属于参数值本身
 * （`for="[2001:db8::1], 192.0.2.43"` 这种双栈写法），所以不能直接 split(',')；引号内的
 * 反斜杠转义（`for="a\"b, c"`）同样不结束 quoted-string。没有 for= 的元素照样算一跳，
 * 交给调用方决定取不到地址怎么处理。引号到最后都没闭合时 malformed=true：调用方会整条头作废，
 * 否则客户端只要在尾巴挂一个开引号，就能把「被合并的那一跳」当成自己的身份。
 */
/**
 * 把一个 `Forwarded` 元素拆成 `name=value` 参数表：分号分隔、名字小写归一、值可以是 quoted-string
 * （里面的 `;` 与 `,` 都是值的一部分，反斜杠转义不结束引号）。取不到等号的片段按无值参数处理。
 */
function parseForwardedParameters(element: string): Array<{ name: string; value: string }> {
    const parameters: Array<{ name: string; value: string }> = [];
    let rest = element.trim();
    while (rest.length > 0) {
        const eq = rest.indexOf('=');
        const semi = rest.indexOf(';');
        if (eq < 0) {
            // 没有等号：整段（或到下一个分号为止）是个无值 token，名字不能越过 `;`。
            const token = semi < 0 ? rest : rest.slice(0, semi);
            pushParameter(parameters, token);
            rest = semi < 0 ? '' : rest.slice(semi + 1);
            continue;
        }
        if (semi >= 0 && semi < eq) {
            // 第一个等号在分号之后：分号之前那一段是无值参数，先记下来再继续解析。
            pushParameter(parameters, rest.slice(0, semi));
            rest = rest.slice(semi + 1);
            continue;
        }
        const name = rest.slice(0, eq).trim().toLowerCase();
        let cursor = eq + 1;
        let value = '';
        if (rest[cursor] === '"') {
            cursor += 1;
            let escaped = false;
            while (cursor < rest.length) {
                const character = rest[cursor];
                if (escaped) {
                    value += character;
                    escaped = false;
                } else if (character === '\\') {
                    value += character;
                    escaped = true;
                } else if (character === '"') {
                    cursor += 1;
                    break;
                } else {
                    value += character;
                }
                cursor += 1;
            }
            // 引号闭合之后到下一个分号之间是噪声，直接丢掉。
            const nextSemi = rest.indexOf(';', cursor);
            rest = nextSemi < 0 ? '' : rest.slice(nextSemi + 1);
        } else {
            const nextSemi = rest.indexOf(';', cursor);
            const raw = nextSemi < 0 ? rest.slice(cursor) : rest.slice(cursor, nextSemi);
            value = raw.trim();
            rest = nextSemi < 0 ? '' : rest.slice(nextSemi + 1);
        }
        pushParameter(parameters, `${name}=${value}`, name, value);
    }
    return parameters;
}

/**
 * 只丢空名：前导或连续分号切出的空段，以及直接以 `=` 开头的段。名字里出现 `"` 之类非法字符时
 * 不做清洗——调用方按整名匹配 `for`，这类名字只会失配，后面的参数照常解析（元素以 `=` 开头时名字
 * 本身就是空的，`=` 到不了名字里）。
 */
function pushParameter(
    parameters: Array<{ name: string; value: string }>,
    raw: string,
    forcedName?: string,
    forcedValue?: string
): void {
    const name = (forcedName ?? raw).trim().toLowerCase();
    if (name === '') return;
    parameters.push({ name, value: forcedValue ?? '' });
}

/** 空段（`,,`、尾随逗号）不是代理追加的一跳，只是分隔符噪声；收进来会让客户端拿逗号垫段数。 */
function pushElement(elements: string[], raw: string): void {
    if (raw.trim() === '') return;
    elements.push(raw);
}
function splitForwardedElements(header: string): { elements: string[]; malformed: boolean } {
    const elements: string[] = [];
    let current = '';
    let quoted = false;
    let escaped = false;
    for (const character of header) {
        if (escaped) {
            escaped = false;
            current += character;
            continue;
        }
        if (quoted && character === '\\') {
            escaped = true;
            current += character;
            continue;
        }
        if (character === '"') {
            quoted = !quoted;
            current += character;
            continue;
        }
        if (character === ',' && !quoted) {
            pushElement(elements, current);
            current = '';
            continue;
        }
        current += character;
    }
    pushElement(elements, current);
    return { elements, malformed: quoted };
}

/** 从请求头解析客户端标识：按可信代理跳数从右往左取，取不到就归到同一个桶。 */
export function resolveClientKey(headers: Headers, trustedProxyHops = 1): string {
    // 没有任何可信代理时，转发头完全由客户端控制，不能当身份用。
    if (trustedProxyHops <= 0) return 'unknown';

    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
        const parts = forwarded
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean);
        if (parts.length > 0) {
            if (parts.length < trustedProxyHops) {
                // X-Forwarded-For 头存在、拆分后至少有一段、但段数比配置的跳数少：说明右端没有那么多层
                // 可信代理追加，`length - hops` 会变成负数，下标取到 undefined 后静默落穿到 X-Real-IP/Forwarded 回落
                // 分支（那里同样能被请求方自填）。短链说明「追加层数不够」，与「没有可信代理时不能拿转发头当身份」
                // 同一条理由，归共享桶并出声（配置写错时不该静默把所有人并进一个桶还不留痕迹）。
                // 头缺失或拆完是空段（`X-Forwarded-For: ,`）等同「没有这个头」，不算短链，照旧回落到 X-Real-IP/Forwarded。
                warnConfigOnce(
                    'rate-limit:hops:chain',
                    `[rate-limit] 配置的 VJ_TRUSTED_PROXY_HOPS=${trustedProxyHops} 大于 X-Forwarded-For 段数 ` +
                        `${parts.length}，来源键落到共享桶`
                );
                return 'unknown';
            }
            // 反代通常把“它看到的对端地址”追加在右端，从右数第 hops 个才是可信的。
            const index = parts.length - trustedProxyHops;
            // `parts` 已过 filter(Boolean)、index 由上面的短链守卫保证在范围内，这里必然取到非空段。
            return parts[index];
        }
    }
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
    const forwardedHeader = headers.get('forwarded');
    if (forwardedHeader) {
        // 与 X-Forwarded-For 同一口径：`Forwarded` 也是每跳追加，最左的 `for=` 是客户端自己写的。
        // 旧实现用正则取第一个匹配，等于把身份交给请求方挑选（换一个值换一个桶），既绕开额度又能
        // 把来源表灌满；这里改成先拆元素、再从右端数 hops 个，短链同样归共享桶并出声。
        const { elements, malformed } = splitForwardedElements(forwardedHeader);
        if (malformed) {
            warnConfigOnce(
                'rate-limit:forwarded:malformed',
                '[rate-limit] Forwarded 里有未闭合的引号，整条头按不可信处理，改用共享桶计数'
            );
            return 'unknown';
        }
        if (elements.length > 0) {
            if (elements.length < trustedProxyHops) {
                warnConfigOnce(
                    'rate-limit:hops:chain',
                    `[rate-limit] Forwarded 只有 ${elements.length} 段，少于配置的 ${trustedProxyHops} 跳，最左项由客户端控制，该头改用共享桶计数`
                );
                return 'unknown';
            }
            // 元素内参数无序，但必须按 `;` 切开后整名匹配：只写 `^for=` 会漏掉
            // `by=node;for=a`，用正则前缀搜索又会让 `by=1for=2` 冒充成带地址的一跳。
            const chosen = parseForwardedParameters(elements[elements.length - trustedProxyHops]).find(
                (parameter) => parameter.name === 'for'
            );
            const candidate = (chosen?.value ?? '').trim();
            if (!candidate) {
                // 选中那一跳没有可用的 `for=`（只有 by=/proto=，或者值为空）：不猜地址，也不退回取更左的，
                // 归共享桶并单独出声（与短链不同原因，键要分开，否则谁先响谁占位）。
                warnConfigOnce(
                    'rate-limit:forwarded:nofor',
                    '[rate-limit] Forwarded 对应跳没有 for= 地址（缺参数或值为空），该头改用共享桶计数'
                );
                return 'unknown';
            }
            return candidate;
        }
    }
    return 'unknown';
}

let cachedWindow: { signature: string; window: RequestRateWindow } | null = null;

/**
 * 取得当前配置下的限流窗口。配置变化时重建，避免测试或热更新读到旧额度。
 * 返回 null 表示限流被显式关闭。
 */
const writeWindows = new Map<string, { signature: string; window: RequestRateWindow }>();

/**
 * 写接口的请求速率闸。按 scope 各建一个窗口实例：共用同一个实例时，隔离的只是
 * 「每键额度」，而那张 `MAX_TRACKED_CLIENTS` 的来源表仍是共享的——攻击者在鉴权之前
 * 就能用伪造的 X-Forwarded-For 造满表，把反馈、图片删除连同计费生成一起 429。
 * 返回 null 表示放行。
 */
export function consumeWriteRateLimit(
    headers: Headers,
    scope: string,
    env: Record<string, string | undefined> = process.env
): { retryAfterSeconds: number } | null {
    const config = readRequestRateLimitConfig(env);
    if (!config) {
        // 关闭态顺手丢掉缓存窗口：与 auth-attempt-limit 的关闭语义一致——`VJ_RATE_LIMIT_DISABLED=1`
        // 是「先应急放行」的开关，重新打开时不该把关闭前累积的计数一并恢复，否则应急之后照样 429。
        writeWindows.clear();
        writeGlobalWindows.clear();
        return null;
    }
    const signature = `${config.max}:${config.windowMs}`;
    let entry = writeWindows.get(scope);
    if (!entry || entry.signature !== signature) {
        // 注意：配置签名一变就重建实例，已累积的额度随之丢弃。standalone 下改配置要重启，
        // 进程内存本就归零；这条形状由用例当作期望钉住，别当漏洞改。
        entry = { signature, window: new RequestRateWindow(config) };
        writeWindows.set(scope, entry);
    }
    const global = ensureWriteGlobalWindow(scope, config);
    // scope 前缀本身就是不可伪造的边界（外部串顶多让自己的键长这样，跨不到别的 scope），
    // 这里的编码是防御性的：不让外部输入造出与内部键同形的键，将来加新 scope 时也不踩雷。
    const clientKey = encodeURIComponent(resolveClientKey(headers, readTrustedProxyHops(env)));
    // 全局桶先只读预检：已经打满时不该再白扣来源槽（否则受害者恢复后额度被吃空）。
    const globalPrecheck = global.wouldExceed(WRITE_GLOBAL_BUCKET_KEY);
    if (globalPrecheck.blocked) {
        // 两桶都可能挡着时取较长的那个提示：按较短的回来还是 429，等于给了个假的退避时间
        // （与 auth-attempt-limit.ts 同一口径，两边都在 `9fb36f8` 起共用 config-warning）。来源桶这里只读不算，不白扣受害者额度。
        const sourcePrecheck = entry.window.wouldExceed(`${scope}:${clientKey}`);
        return {
            retryAfterSeconds: sourcePrecheck.blocked
                ? Math.max(globalPrecheck.retryAfterSeconds, sourcePrecheck.retryAfterSeconds)
                : globalPrecheck.retryAfterSeconds
        };
    }
    const decision = entry.window.consume(`${scope}:${clientKey}`);
    // 只有放行的一发才占全局槽：被来源桶挡下的请求再扣全局，等于让单个老实循环（或者一个
    // 只会 while 重试的前端脚本）把整个 scope 的其他用户一起锁死——600 次就能做到，比修前
    // 「伪造 5000 个来源灌满表」便宜一个量级。轮换来源的攻击者每一发都是放行分支，
    // 照样会记进全局桶，反伪造的收益不受影响。口径与 generation-rate-limit.ts:85-89、
    // src/app/api/images/route.ts:705-712 一致（被挡即返回，不扣全局）。
    if (!decision.allowed) return { retryAfterSeconds: decision.retryAfterSeconds };
    global.consume(WRITE_GLOBAL_BUCKET_KEY);
    return null;
}

const WRITE_GLOBAL_MULTIPLIER = 10;
const WRITE_GLOBAL_BUCKET_KEY = '__global__';
const writeGlobalWindows = new Map<string, { signature: string; window: RequestRateWindow }>();

export function resolveWriteGlobalBucketMax(max: number): number {
    return Math.min(max * WRITE_GLOBAL_MULTIPLIER, WRITE_GLOBAL_BUCKET_CAPACITY);
}

function ensureWriteGlobalWindow(scope: string, config: RequestRateLimitConfig): RequestRateWindow {
    const globalMax = resolveWriteGlobalBucketMax(config.max);
    const globalSignature = `${globalMax}:${config.windowMs}`;
    let entry = writeGlobalWindows.get(scope);
    if (!entry || entry.signature !== globalSignature) {
        entry = {
            signature: globalSignature,
            window: new RequestRateWindow({
                max: globalMax,
                windowMs: config.windowMs
            })
        };
        writeGlobalWindows.set(scope, entry);
    }
    return entry.window;
}

/** 测试用：丢弃写接口窗口的缓存实例与越界告警去重状态（否则用例会跨用例串状态）。 */
export function resetWriteRateLimitWindowsForTests(): void {
    writeWindows.clear();
    writeGlobalWindows.clear();
    resetConfigWarningsForTests();
}

export function getRequestRateWindow(env: Record<string, string | undefined> = process.env): RequestRateWindow | null {
    const config = readRequestRateLimitConfig(env);
    if (!config) {
        cachedWindow = null;
        return null;
    }
    const signature = `${config.max}:${config.windowMs}`;
    if (cachedWindow?.signature !== signature) {
        cachedWindow = { signature, window: new RequestRateWindow(config) };
    }
    return cachedWindow.window;
}
