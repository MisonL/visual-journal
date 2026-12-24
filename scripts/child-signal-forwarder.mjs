#!/usr/bin/env node
import os from 'node:os';

// 只接这三个：SIGKILL / SIGSEGV 之类根本收不到，SIGQUIT、SIGUSR2 之类不接就按默认处置
// 让包装进程先死、把 next-server 过继给 PID 1。定向 kill -QUIT <包装 pid> 不是常规停机路径
// （终端 Ctrl-\ 是整组投递，子进程自己也收得到），这里不为它扩面。
const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * 终止信号编排。
 *
 * 把终止信号转给 next-server：否则包装进程一退，子进程会被过继给 PID 1 继续占着端口
 * （systemd / 容器会以为服务已停，重启时端口冲突或旧代码继续接流量）。
 * 监听在构造时就装好，必须赶在 spawn 之前：Node 在没有 JS 监听时按默认行为立刻终止进程，
 * 先 spawn 再装监听的话，中间那一拍收到的信号会让包装进程直接没了，留下子进程占端口。
 */
export function createSignalForwarder(target = process, options = {}) {
    const {
        graceMs = 10_000,
        schedule = (fn, ms) => setTimeout(fn, ms),
        cancel = (timer) => clearTimeout(timer)
    } = options;
    let child = null;
    let killTimer = null;
    let forwardedOnce = false;
    const handlers = new Map();

    // 按默认语义退出：只摘自己这一个监听（别人挂在同一信号上的留着）。但只要还有任何
    // 监听在，Node 就不会走默认处置，所以那时改成自己把退出状态补上（128 + 信号号，
    // 也就是 shell 约定的 143 / 130 / 129）。
    const exitBySignal = (signal) => {
        const own = handlers.get(signal);
        if (own) target.removeListener(signal, own);
        if (target.listenerCount(signal) > 0) {
            // Windows 的 os.constants.signals 里没有 SIGHUP，查不到号时退化成 1，
            // 让上位进程分不清「被信号停的」和「自己失败的」。内置一份常见号兜底。
            const FALLBACK = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGQUIT: 3 };
            const number = os.constants.signals?.[signal] ?? FALLBACK[signal];
            target.exit(number ? 128 + number : 1);
            return;
        }
        target.kill(target.pid, signal);
    };

    const stopGrace = () => {
        if (killTimer !== null) {
            cancel(killTimer);
            killTimer = null;
        }
    };
    const isChildAlive = () => child && child.exitCode === null && child.signalCode === null;

    const forwardSignal = (signal) => {
        if (!child) {
            // 子进程还没起来，没有要收尾的东西：直接按信号原样退出。
            exitBySignal(signal);
            return;
        }
        if (!isChildAlive()) {
            // 子进程已退出时保持不动是刻意的：既不再对它发信号，也不摘监听、不自行按信号退出
            // ——父进程此刻正在收尾（刷 stdout、等 timer），有监听在才不会被中途变成默认处置
            // 丢掉输出。代价是这一拍收到终止信号后仍要等自己收尾完才退，属已知取舍，
            // 由 start-standalone.test.mjs 的「子进程已经退出时不再转发」钉住。
            return;
        }
        if (forwardedOnce) {
            // 已经催过一次还不退：第二个终止信号不必再等宽限期。
            stopGrace();
            child.kill('SIGKILL');
            return;
        }
        forwardedOnce = true;
        child.kill(signal);
        // 子进程吞掉终止信号（卡在长连接上）时自己升级强杀：本机 npm run start
        // 常常没有 supervisor 兜底，不能一直干等把端口占着。
        // 升级之后不再挂兜底定时器：SIGKILL 也杀不掉（卡在不可中断 IO 里）的情况，
        // 这个进程里没有任何手段能救，只能等内核回收或人工介入。
        killTimer = schedule(() => {
            killTimer = null;
            if (isChildAlive()) child.kill('SIGKILL');
        }, graceMs);
    };

    for (const signal of HANDLED_SIGNALS) {
        const handler = () => forwardSignal(signal);
        handlers.set(signal, handler);
        target.on(signal, handler);
    }
    return {
        track(spawned) {
            if (child) throw new Error('createSignalForwarder 只能接管一个子进程');
            child = spawned;
            spawned.once?.('exit', stopGrace);
            return spawned;
        },
        uninstall() {
            for (const [signal, handler] of handlers) target.removeListener(signal, handler);
        },
        exitBySignal
    };
}
