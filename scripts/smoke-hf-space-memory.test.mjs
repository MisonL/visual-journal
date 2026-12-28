import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const scriptPath = join(repoRoot, 'scripts/smoke-hf-space-memory.mjs');

/**
 * 穷举而不是黑名单（白名单在 `1283aed` 写下）：更早只列了 0.0.0.0 / :: / example.com 三条字面，于是 0.0.0.1、
 * 任意公网 IP、任意域名发布全都静默通过。凡是形如 `<宿主>:<宿端口>:4783` 的写法，
 * 宿主一律必须是回环；方括号 IPv6 也要能取出宿主。
 *
 * 单独抽出来是为了能被直接打红：挂在 `assertPublishShape` 里时它永远不会是首个失败点
 * （前面的回环正则与后面的一致性循环已经把它能拦的形状穷尽了），接线与否测不出差别。
 * 所以它只作为独立契约测，不再冒充第二道防线。
 */
function assertPublishHostsLoopback(source) {
    const publishes = [...source.matchAll(/(\[?[\w.:-]+\]?):[^:,\s]*:4783/g)];
    for (const match of publishes) {
        const host = match[1].replace(/^[\[`'"]|[\]`'"]$/g, '');
        assert.ok(
            host === '127.0.0.1' || host === '::1' || host === 'localhost',
            `端口发布宿主必须是回环，实际写的是 ${match[0]}`
        );
    }
}

function assertPublishShape(source) {
    // 这里**不**挂白名单循环，是刻意的：`assertPublishShape` 里既有「-p 元组必须回环」的正则、
    // 又有「绑址与每个发布宿主逐一相等」的循环，二者合起来已经穷尽了白名单能拦的形状——
    // 想构造一个「只有白名单能拦」的片段根本构造不出来（非回环宿主必然先让一致性那条红）。
    // 实测把这一行接回去再拔掉，全文件仍然 6/6 绿，即不可证；留着只会制造「有第二道防线」的错觉。
    // 白名单本身作为独立契约由下面的 direct 夹具直接打红。
    assert.match(source, /['"]-p['"]/, 'docker run 参数里要有 -p');
    assert.match(
        source,
        /(?:^|[\s,[(])['"`]?-p['"`]?\s*,?\s*[`'"]?\[?(?:127\.0\.0\.1|::1|localhost)\]?:\$\{hostPort\}:4783/,
        '宿主发布地址必须显式钉在回环（要匹配 docker 参数那一项，不能只看 baseUrl）'
    );
    assert.match(source, /VJ_COMPOSE_DEPLOYMENT=true/, '必须声明这是 compose 式回环发布');
    // 「绑址与发布地址一致」必须真的两边比：`71852aa` 之前一条硬要求 127.0.0.1、另一条却接受
    // ::1/localhost，两者从不比较，于是 `[::1]` 发布 + `VJ_BIND_HOST=127.0.0.1` 也能全绿
    // ——`71852aa` 新增的 IPv6 正向片段正好就是这个形状，把自己的断言文案证伪了。
    const bindHost = source.match(/VJ_BIND_HOST=(?<host>[^'"\`,\s]+)/)?.groups?.host;
    assert.ok(bindHost !== undefined, '必须声明 VJ_BIND_HOST，否则容器闸会按公网绑址处理');
    for (const match of source.matchAll(/(\[?[\w.:-]+\]?):[^:,\s]*:4783/g)) {
        const host = match[1].replace(/^[\[`'"]|[\]`'"]$/g, '');
        // 别名归一：localhost / 127.0.0.1 / ::1 都是回环，脚本两侧写不同别名不该被判不一致。
        const loopbackAliases = new Set(['127.0.0.1', '::1', 'localhost']);
        const declared = bindHost.replace(/^\[|\]$/g, '');
        if (loopbackAliases.has(declared) && loopbackAliases.has(host)) continue;
        assert.equal(declared, host, `声明的绑址 ${bindHost} 与端口发布宿主 ${match[1]} 不一致`);
    }
    // 这里原来还有一条 `matchAll(…).length >= 1`：它被上面那条 pinned 回环正则完全蕴含（能通过那条，源码里必然
    // 至少有一个 `:…:4783`），永远不可能成为首个失败点，属自我认证，已删。
    const publishFlags = (source.match(/['"`](?:-p|--publish)(?:=|['"`])/g) || []).length;
    assert.equal(publishFlags, 1, '只允许一处端口发布，追加一处就能绕过上面的逐条核对');
}

describe('smoke-hf-space-memory.mjs 的启动参数形状', () => {
    it('docker run 必须同时声明回环发布与 compose 豁免，否则容器闸会打死冒烟', () => {
        // 入口闸（scripts/docker-entrypoint.mjs 的 assertContainerBindPolicy）在没有 APP_PASSWORD
        // 时只认「宿主机发布地址是回环」这一自我声明。这两个参数缺任何一个，容器直接拒绝启动，
        // 而 smoke:hf-space 不在 verify 的门禁表里（要真起 docker build，代价太高），
        // `118f742` 之前它就是靠门禁全绿整条恒红的（守卫自己跑不到）；这里做静态形状守卫兜住同类回归。
        assertPublishShape(readFileSync(scriptPath, 'utf8'));
    });

    it('守卫本身要能被绕过写法打红，否则它只是看起来有保护', () => {
        // 真脚本只有一处回环发布，穷举分支/IPv6 分支/`--publish=` 计数在真实源码上永远测不到——
        // 删掉方括号支持、或把计数退回只认 '-p'，全仓没有一条用例会红。所以拿合成片段自检守卫。
        const HP = '@HP@';
        const render = (value) => value.split(HP).join('$' + '{hostPort}');
        const base = render(
            "['-p', `127.0.0.1:@HP@:4783`, '-e', 'VJ_COMPOSE_DEPLOYMENT=true', '-e', 'VJ_BIND_HOST=127.0.0.1']"
        );
        assert.doesNotThrow(() => assertPublishShape(base), '基线片段本身必须通过');

        const bypasses = [
            // 只换宿主段：base 已经把 @HP@ 渲染成字面 `${hostPort}`，带上它反而匹配不到。
            ['公网 IPv4 发布', base.replace('127.0.0.1:', '203.0.113.9:')],
            ['0.0.0.1 这类旧黑名单漏掉的写法', base.replace('127.0.0.1:', '0.0.0.1:')],
            ['方括号公网 IPv6', base.replace('127.0.0.1:', '[2001:db8::1]:')],
            ['追加一处 --publish 内联公网', base + ", '--publish=0.0.0.0:4783:4783'"],
            ['删掉 compose 声明', base.replace("'VJ_COMPOSE_DEPLOYMENT=true', ", '')],
            ['绑址写成公网', base.replace('VJ_BIND_HOST=127.0.0.1', 'VJ_BIND_HOST=0.0.0.0')],
            // 这三条断言只有合成片段能打红：真脚本只有一处回环发布，永远不会走到它们。
            ['删掉 -p 参数', base.replace("'-p', ", '')],
            ['删掉端口发布元组', base.replace('127.0.0.1:' + '$' + '{hostPort}:4783', 'no-publish')],
            ['追加一处 --publish 独立项', `${base}, '--publish', '0.0.0.0:4784:4784'`],
            // 这一条不走 `assertPublishShape`：那里早有一条「-p 元组必须是回环」的正则，公网夹具
            // 全都会先栽在它上面，穷举白名单永远轮不到（`1283aed` 写的自检就是这样空转的，后由 `cc3da71` 摘线）。
            // 直接调穷举函数，它才是决定性断言。
            [
                '穷举白名单必须独立拦下公网宿主',
                () =>
                    assert.throws(() => assertPublishHostsLoopback(render("['-p', `203.0.113.9:@HP@:4783`]")), {
                        message: /必须是回环/
                    }),
                'direct'
            ]
        ];
        for (const [label, source] of bypasses) {
            if (typeof source === 'function') {
                source();
                continue;
            }
            assert.throws(
                () => assertPublishShape(source),
                { message: /发布|绑址|端口|compose|-p/ },
                `绕过写法没被拦下：${label}`
            );
        }

        // 反向：合法的 IPv6 回环不能被误杀（`8969732` 那版把 localhost 当公网名判红就是这种假红）。
        assert.doesNotThrow(() =>
            assertPublishShape(
                render("['-p', `[::1]:@HP@:4783`, '-e', 'VJ_COMPOSE_DEPLOYMENT=true', '-e', 'VJ_BIND_HOST=[::1]']")
            )
        );
    });
});

describe('冒烟脚本的凭据与超时形状', () => {
    it('Agent token 不进 docker run 的 argv，改为经环境继承', () => {
        const source = readFileSync(scriptPath, 'utf8');
        assert.doesNotMatch(
            source,
            /AGENT_API_TOKEN=\$\{/,
            'token 写成 -e AGENT_API_TOKEN=值 会进失败文案（args.join），也能被 ps 读到'
        );
        assert.match(source, /'-e',\s*'AGENT_API_TOKEN'/, '应以裸 -e AGENT_API_TOKEN 形式从宿主环境继承');
        assert.match(source, /AGENT_API_TOKEN:\s*token/, 'token 要经 run(..., { env }) 传进去');
    });
    it('就绪探针与 JSON 请求都受单次请求超时约束', () => {
        const source = readFileSync(scriptPath, 'utf8');
        assert.match(source, /const REQUEST_TIMEOUT_MS = [\d_]+;/, '要有一个明确的单次请求超时常量');
        // 按 `signal:` 逐处绑定，不数出现次数：次数会把注释里的举例也算进去，
        // 拔掉 fetchJson 的 signal 后仍然「够两处」而用例照样绿。
        assert.match(
            source,
            /signal: AbortSignal\.timeout\(REQUEST_TIMEOUT_MS\),/,
            'fetchJson 的 fetch 要带固定超时的 signal'
        );
        // 就绪探针的单次请求超时不能超过剩余预算，否则最后一次 fetch 会把总等待顶出 readyTimeoutMs。
        assert.match(
            source,
            /signal: AbortSignal\.timeout\(Math\.min\(REQUEST_TIMEOUT_MS, remainingMs\)\),/,
            'waitForReady 的 signal 要按剩余预算封顶'
        );
        // 循环条件与取时是两次独立调用：跨毫秒时 remainingMs 可以是 0 或负数，
        // AbortSignal.timeout(0) 立即超时、负数直接抛；sleep 也不能越过 deadline。
        assert.match(source, /const remainingMs = Math\.max\(1, deadline - Date\.now\(\)\)/, '剩余预算要夹到至少 1ms');
        assert.match(
            source,
            /setTimeout\(resolve, Math\.min\(1000, Math\.max\(0, deadline - Date\.now\(\)\)\)\)/,
            '两次尝试之间的等待要按剩余预算截断'
        );
    });
});

describe('HF Space memory smoke script validation', () => {
    it('publishes the temporary container only on the IPv4 loopback interface', () => {
        const source = readFileSync(scriptPath, 'utf8');

        assert.match(source, /`127\.0\.0\.1:\$\{hostPort\}:4783`/);
        assert.doesNotMatch(source, /^\s*`\$\{hostPort\}:4783`,?$/m);
    });

    it('rejects invalid ready timeout values before Docker access', () => {
        const result = spawnSync(process.execPath, [scriptPath], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, HF_SPACE_SMOKE_READY_TIMEOUT_MS: '45s' }
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /HF_SPACE_SMOKE_READY_TIMEOUT_MS/);
        assert.match(result.stderr, /positive integer/);
        assert.equal(result.stdout.trim(), '');
    });

    it('rejects out-of-range host ports before Docker access', () => {
        const result = spawnSync(process.execPath, [scriptPath], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, HF_SPACE_SMOKE_PORT: '65536' }
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /HF_SPACE_SMOKE_PORT/);
        assert.match(result.stderr, /65535/);
        assert.equal(result.stdout.trim(), '');
    });

    it('reports the underlying spawn error when Docker is unavailable', () => {
        const result = spawnSync(process.execPath, [scriptPath], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, PATH: '' }
        });

        assert.equal(result.status, 1);
        assert.match(result.stderr, /docker build/);
        assert.match(result.stderr, /failed to start/);
        assert.match(result.stderr, /ENOENT/);
    });
});
