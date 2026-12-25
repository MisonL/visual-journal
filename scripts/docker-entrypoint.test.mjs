import {
    assertContainerBindPolicy,
    assertDockerComposeAccessPolicy,
    isLoopbackBindHost
} from './docker-entrypoint.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

it('依自我声明放行无口令启动时必须留一行告警', () => {
    // 豁免只看两个环境变量的自我声明，容器内拿不到宿主机发布方式的任何反证：
    // --network host / hostNetwork 下照样能声明回环并把服务直接绑到宿主网卡。
    // 这条声明本身无法被校验，所以至少要留下「谁开的、开的哪条」的痕迹。
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        assert.doesNotThrow(() =>
            assertContainerBindPolicy({
                HOSTNAME: '0.0.0.0',
                VJ_COMPOSE_DEPLOYMENT: 'true',
                VJ_BIND_HOST: '127.0.0.1'
            })
        );
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1, '自我声明的豁免必须恰好落一条告警');
    assert.match(warnings[0], /VJ_COMPOSE_DEPLOYMENT/);
    assert.match(warnings[0], /network host|hostNetwork|宿主/);
    // 旧名同样能拿到豁免，此时文案必须印真正生效的那个变量名：靠 GIP_* 起的服务如果
    // 日志里只写 VJ_*，运维按提示去 grep 自己的环境会查无此键，「看得出是谁声明的」落空。
    const legacy = [];
    const originalWarn2 = console.warn;
    console.warn = (...args) => legacy.push(args.join(' '));
    try {
        assert.doesNotThrow(() =>
            assertContainerBindPolicy({
                HOSTNAME: '0.0.0.0',
                GIP_COMPOSE_DEPLOYMENT: 'true',
                GIP_BIND_HOST: '127.0.0.1'
            })
        );
    } finally {
        console.warn = originalWarn2;
    }
    assert.equal(legacy.length, 1);
    assert.match(legacy[0], /GIP_COMPOSE_DEPLOYMENT/, '告警要点名实际命中的变量名');
    assert.match(legacy[0], /GIP_BIND_HOST/);
});

describe('Docker Compose access policy', () => {
    it('recognizes only loopback bind hosts as local-only', () => {
        for (const host of ['127.0.0.1', '127.0.12.34', 'localhost', '::1', '[::1]']) {
            assert.equal(isLoopbackBindHost(host), true, host);
        }
        for (const host of ['0.0.0.0', '10.0.90.200', '::', 'localhost.example.test']) {
            assert.equal(isLoopbackBindHost(host), false, host);
        }
    });

    it('allows standalone images and loopback Compose deployments without a page password', () => {
        assert.doesNotThrow(() => assertDockerComposeAccessPolicy({}));
        assert.doesNotThrow(() =>
            assertDockerComposeAccessPolicy({ VJ_COMPOSE_DEPLOYMENT: 'true', VJ_BIND_HOST: '127.0.0.1' })
        );
        // Legacy GIP_* names are still accepted so older Compose overrides and CI jobs keep working.
        assert.doesNotThrow(() =>
            assertDockerComposeAccessPolicy({ GIP_COMPOSE_DEPLOYMENT: 'true', GIP_BIND_HOST: '127.0.0.1' })
        );
    });

    it('prefers VJ_* over legacy GIP_* when both are set', () => {
        // New names win: a VJ_ loopback bind must not be rejected by a stale GIP_ 0.0.0.0.
        assert.doesNotThrow(() =>
            assertDockerComposeAccessPolicy({
                VJ_COMPOSE_DEPLOYMENT: 'true',
                VJ_BIND_HOST: '127.0.0.1',
                GIP_COMPOSE_DEPLOYMENT: 'true',
                GIP_BIND_HOST: '0.0.0.0'
            })
        );
    });

    it('rejects unauthenticated non-loopback Compose deployments', () => {
        assert.throws(
            () => assertDockerComposeAccessPolicy({ VJ_COMPOSE_DEPLOYMENT: 'true', VJ_BIND_HOST: '0.0.0.0' }),
            /APP_PASSWORD/
        );
        assert.throws(
            () => assertDockerComposeAccessPolicy({ VJ_COMPOSE_DEPLOYMENT: ' TRUE ', VJ_BIND_HOST: '0.0.0.0' }),
            /APP_PASSWORD/
        );
        assert.doesNotThrow(() =>
            assertDockerComposeAccessPolicy({
                VJ_COMPOSE_DEPLOYMENT: 'true',
                VJ_BIND_HOST: '10.0.90.200',
                APP_PASSWORD: 'access-code'
            })
        );
        assert.throws(
            () => assertDockerComposeAccessPolicy({ GIP_COMPOSE_DEPLOYMENT: 'true', GIP_BIND_HOST: '0.0.0.0' }),
            /APP_PASSWORD/
        );
    });
});

describe('容器内监听地址的口令闸', () => {
    it('镜像默认 HOSTNAME=0.0.0.0 时无口令必须拒起', () => {
        // Dockerfile:28 就是 ENV HOSTNAME=0.0.0.0，而 docker run / k8s 不会带 compose 那些开关，
        // 挂在 VJ_COMPOSE_DEPLOYMENT 后面的旧策略在这种情况下整条不执行。
        assert.throws(
            () => assertContainerBindPolicy({ HOSTNAME: '0.0.0.0' }),
            /APP_PASSWORD/,
            '绑到全网卡却没有访问码，必须当场拒绝'
        );
    });

    it('HOSTNAME 空值按默认全网卡对待，不能变成闸门常开', () => {
        // server.js 在 HOSTNAME 未设/为空时仍按自身默认绑址，`docker run -e HOSTNAME=`
        // 或 .env.local 里一行 `HOSTNAME=` 不该绕过整道检查。
        assert.throws(() => assertContainerBindPolicy({}), /APP_PASSWORD/, '未设 HOSTNAME 必须按默认绑址判');
        assert.throws(() => assertContainerBindPolicy({ HOSTNAME: '' }), /APP_PASSWORD/);
        assert.throws(() => assertContainerBindPolicy({ HOSTNAME: '   ' }), /APP_PASSWORD/);
        // 但提示不能给「容器里设 127.0.0.1」这条假退路，那会让端口发布静默失效。
        assert.doesNotThrow(() => assertContainerBindPolicy({ HOSTNAME: '', APP_PASSWORD: 'x' }));
    });

    it('回环监听与已设口令都要放行', () => {
        assert.doesNotThrow(() => assertContainerBindPolicy({ HOSTNAME: '127.0.0.1' }));
        assert.doesNotThrow(() => assertContainerBindPolicy({ HOSTNAME: 'localhost' }));
        assert.doesNotThrow(() => assertContainerBindPolicy({ HOSTNAME: '::1' }));
        assert.doesNotThrow(() => assertContainerBindPolicy({ HOSTNAME: '0.0.0.0', APP_PASSWORD: 'x' }));
    });

    it('compose 已声明只发布回环时放行容器内的 0.0.0.0', () => {
        // docker-compose.yml 发布的是 127.0.0.1:4783，容器内进程仍必须绑 0.0.0.0 才收得到。
        assert.doesNotThrow(() =>
            assertContainerBindPolicy({
                HOSTNAME: '0.0.0.0',
                VJ_COMPOSE_DEPLOYMENT: 'true',
                VJ_BIND_HOST: '127.0.0.1'
            })
        );
        // 声明的是公网发布，那就还是得有口令。
        assert.throws(
            () =>
                assertContainerBindPolicy({
                    HOSTNAME: '0.0.0.0',
                    VJ_COMPOSE_DEPLOYMENT: 'true',
                    VJ_BIND_HOST: '0.0.0.0'
                }),
            /APP_PASSWORD/
        );
    });

    it('口令是空串不算已设', () => {
        assert.throws(
            () => assertContainerBindPolicy({ HOSTNAME: '0.0.0.0', APP_PASSWORD: '   ' }),
            /APP_PASSWORD/,
            '空口令等同于没有口令'
        );
    });

    it('开关写成空串时回退旧名，不能把整条策略关掉', () => {
        assert.throws(
            () =>
                assertDockerComposeAccessPolicy({
                    VJ_COMPOSE_DEPLOYMENT: '',
                    GIP_COMPOSE_DEPLOYMENT: 'true',
                    VJ_BIND_HOST: '0.0.0.0'
                }),
            /APP_PASSWORD|VJ_BIND_HOST/,
            '`VAR=` 展开成空串是 compose 常见写法，不该因此静默不判'
        );
    });
});
