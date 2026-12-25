#!/usr/bin/env node

import { isMainModule } from './command-center-utils.mjs';

const IPV4_LOOPBACK_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '::1', '[::1]']);

/**
 * 读取部署开关，优先新名 `VJ_*`，回退旧名 `GIP_*`。
 *
 * 旧名来自更名前的 gpt-image-playground 时期：外部 Compose 覆盖文件、CI 的
 * `--env` 覆盖和用户 shell 里都可能仍写着旧名。镜像改名后这些配置不会自动
 * 跟着变，保留回退才能让老部署继续启动，而不是静默丢掉访问策略。
 */
/** 与 readDeploymentEnv 同一条回退规则，但连实际命中的变量名一起返回（告警要说清是谁声明的）。 */
function readDeploymentEnvName(env, name) {
    const suffixedName = name.replace(/^VJ_/, 'GIP_');
    const current = env[name];
    if (current?.trim()) return { name, value: current };
    return env[suffixedName]?.trim() ? { name: suffixedName, value: env[suffixedName] } : undefined;
}

function readDeploymentEnv(env, name) {
    const suffixedName = name.replace(/^VJ_/, 'GIP_');
    const current = env[name];
    // 空串等价于没设：`VJ_COMPOSE_DEPLOYMENT=` 这种写法（compose 里 `${VAR:-}` 展开成空）
    // 会把整条访问策略静默关掉，而旧名 `GIP_COMPOSE_DEPLOYMENT=true` 可能正好设着。
    return current?.trim() ? current : env[suffixedName];
}

export function isLoopbackBindHost(value) {
    const host = value?.trim().toLowerCase();
    return Boolean(host) && (LOOPBACK_HOSTS.has(host) || IPV4_LOOPBACK_PATTERN.test(host));
}

/**
 * 容器内进程真正监听什么地址，由 `HOSTNAME` 决定（Dockerfile 里 `ENV HOSTNAME=0.0.0.0`），
 * 跟 compose 的 `VJ_BIND_HOST`（宿主机往哪个地址发布）是两回事：`docker run` / k8s 直接跑
 * 这个镜像时压根没有 VJ_BIND_HOST，而进程照样绑在 0.0.0.0 上。所以这层必须无条件判，
 * 不能挂在 compose 开关后面——否则「无口令的公网实例」会照常起服务并报成功。
 * 口径与 `npm run start`（start-standalone.mjs 的 resolveBindHost）保持一致。
 */
export function assertContainerBindPolicy(env = process.env) {
    const bind = env.HOSTNAME?.trim();
    // 空值不等于「不绑」：standalone 的 server.js 在 HOSTNAME 未设/为空时按自身默认绑全网卡
    // （Dockerfile 才特意写了 ENV HOSTNAME=0.0.0.0），把空值当「没有绑址信息」放行等于闸门常开
    // ——`docker run -e HOSTNAME=` 或 .env.local 里一行 `HOSTNAME=` 就能绕过整道检查。
    if (bind && isLoopbackBindHost(bind)) return;
    if (env.APP_PASSWORD?.trim()) return;
    // 容器内进程看到自己绑 0.0.0.0，是分辨不出宿主机把它发布到哪个地址的——`docker-compose.yml`
    // 的 `127.0.0.1:4783:4783` 与 `--network host` 在里面长得一模一样。唯一能表明的只有部署方
    // 自己的声明：compose 部署已经断言过宿主机发布地址是回环（下面那条检查），这里就放行；
    // 什么开关都没有的 `docker run` / k8s 拿不到这个信任，必须给访问码。
    const deployment = readDeploymentEnvName(env, 'VJ_COMPOSE_DEPLOYMENT');
    const bindHost = readDeploymentEnvName(env, 'VJ_BIND_HOST');
    if (deployment?.value?.trim().toLowerCase() === 'true' && isLoopbackBindHost(bindHost?.value)) {
        // 这份豁免完全建立在部署方自我声明上：容器里看不出宿主机到底怎么发的（--network host
        // 或 k8s hostNetwork 下，声明回环却把服务直接绑在宿主网卡上，闸门拿不到任何反证）。
        // 所以放行时必须留一行：出了问题要能看出是「谁声明的」，而不是静默当无事发生。
        // 文案里印实际命中的变量名：靠旧名 GIP_* 拿到豁免的部署，按 VJ_* 去 grep 自己的
        // 环境会查无此键，这条「看得出是谁声明的」就落空了。
        console.warn(
            `[entrypoint] 依据 ${deployment.name} + ${bindHost.name} 的声明放行无口令启动：请确认宿主机确实只发布回环地址（--network host / hostNetwork 不适用这条豁免）。`
        );
        return;
    }

    // 提示里不给「把 HOSTNAME 设成 127.0.0.1」这条路：容器里进程只绑 netns 内的回环，端口发布
    // 会彻底失效，变成「能起但谁都连不上」的假退路。要缩小暴露面改的是宿主机侧发布地址。
    throw new Error(
        `拒绝在无访问码的情况下让服务按 ${bind || '（未设，按默认全网卡）'} 监听：` +
            '请设置 APP_PASSWORD；只想本机访问请把宿主机发布地址保持在 127.0.0.1（compose 的 VJ_BIND_HOST）。'
    );
}

export function assertDockerComposeAccessPolicy(env = process.env) {
    if (readDeploymentEnv(env, 'VJ_COMPOSE_DEPLOYMENT')?.trim().toLowerCase() !== 'true') return;
    if (isLoopbackBindHost(readDeploymentEnv(env, 'VJ_BIND_HOST'))) return;
    if (env.APP_PASSWORD?.trim()) return;

    throw new Error(
        '拒绝以非回环地址发布 Docker 服务：请先在 .env.local 设置 APP_PASSWORD，或将 VJ_BIND_HOST 保持为 127.0.0.1。'
    );
}

async function main() {
    assertContainerBindPolicy();
    assertDockerComposeAccessPolicy();
    await import('../server.js');
}

if (isMainModule(import.meta.url, process.argv[1])) {
    main().catch((error) => {
        console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    });
}
