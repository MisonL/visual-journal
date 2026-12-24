import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_MAX_BUFFER = 20 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 5000;

export function isMainModule(moduleUrl, argvPath) {
    if (!argvPath) return false;
    const invoked = resolve(argvPath);
    if (moduleUrl === pathToFileURL(invoked).href) return true;
    // 路径里只要有一截符号链接（macOS 的 /tmp、~/code -> /Volumes/...、外挂卷别名），
    // Node 就会把模块 URL 规范成真实路径，而 argv[1] 不会。只比原始路径的话，入口守卫
    // 判假、脚本什么都不做就以 0 退出——门禁会「通过」，部署/诊断会静默空跑。
    try {
        return moduleUrl === pathToFileURL(realpathSync(invoked)).href;
    } catch {
        return false;
    }
}

export function runCommand(command, args = [], options = {}) {
    const startedAt = Date.now();
    const result = spawnSync(command, args, {
        cwd: options.cwd,
        encoding: options.encoding || 'utf8',
        env: options.env,
        input: options.input,
        maxBuffer: options.maxBuffer || DEFAULT_MAX_BUFFER,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: options.timeoutMs
    });
    const elapsedMs = Date.now() - startedAt;
    if (result.error) {
        return {
            ok: false,
            command,
            args,
            status: result.status,
            stdout: String(result.stdout || ''),
            stderr: String(result.stderr || ''),
            elapsed_ms: elapsedMs,
            error: result.error.message,
            signal: result.signal
        };
    }
    return {
        ok: result.status === 0,
        command,
        args,
        status: result.status,
        stdout: String(result.stdout || ''),
        stderr: String(result.stderr || ''),
        elapsed_ms: elapsedMs,
        signal: result.signal
    };
}

export function runCommandStrict(command, args = [], options = {}) {
    const result = runCommand(command, args, options);
    if (!result.ok) throw new Error(commandFailureMessage(result));
    return result.stdout;
}

export function commandFailureMessage(result) {
    return pickFailureOutput(result) || `${result.command} ${result.args.join(' ')} failed`;
}

export function printJson(payload) {
    console.log(JSON.stringify(payload, null, 2));
}

export function parseJsonPayload(output, label = 'command') {
    const lines = output.split(/\r?\n/);
    let lastError;
    let sawCandidate = false;
    for (let start = 0; start < lines.length; start += 1) {
        const trimmed = lines[start].trimStart();
        if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
        sawCandidate = true;
        for (let end = lines.length; end > start; end -= 1) {
            try {
                return JSON.parse(lines.slice(start, end).join('\n'));
            } catch (error) {
                lastError = error;
            }
        }
    }
    if (!sawCandidate) throw new Error(`${label} did not return JSON output.`);
    throw new Error(
        `${label} returned invalid JSON: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
}

export function redactBaseUrl(value) {
    const parsed = new URL(value);
    const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${path}`;
}

export async function fetchJsonWithTimeout(url, options = {}) {
    const timeoutMs = options.timeoutMs || DEFAULT_FETCH_TIMEOUT_MS;
    const pathname = safeUrlPathname(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { signal: controller.signal });
        const text = await response.text();
        const bodySnippet = formatResponseBodySnippet(text);
        if (!response.ok) throw new Error(`${pathname} failed with HTTP ${response.status}${bodySnippet}`);
        try {
            return JSON.parse(text);
        } catch (error) {
            if (error instanceof SyntaxError) throw new Error(`${pathname} did not return JSON${bodySnippet}`);
            throw error;
        }
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error(`${pathname} timed out after ${timeoutMs}ms.`);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

function formatResponseBodySnippet(text) {
    if (!text || process.env.NODE_ENV === 'production') return '';
    return `: ${text.slice(0, 100)}`;
}

function safeUrlPathname(url) {
    try {
        return new URL(url).pathname;
    } catch {
        return String(url);
    }
}

export function pickFailureOutput(result, maxLength = 4000) {
    const output = [
        result.stdout,
        result.stderr,
        result.status !== undefined && result.status !== null ? `status: ${result.status}` : '',
        result.error ? `error: ${result.error}` : '',
        result.signal ? `signal: ${result.signal}` : ''
    ]
        .filter(Boolean)
        .join('\n')
        .trim();
    if (output.length <= maxLength) return output;
    // 失败结论（✖ 行、`ℹ fail` 汇总、退出状态）总在输出尾部；截头部会把真正要看的部分切掉。
    // 从最近的换行处开始截，避免把首行截成半句。
    const tail = output.slice(-maxLength);
    const firstNewline = tail.indexOf('\n');
    const aligned = firstNewline > 0 && firstNewline < 200 ? tail.slice(firstNewline + 1) : tail;
    return `...(前面 ${output.length - aligned.length} 字符已省略)\n${aligned}`;
}
