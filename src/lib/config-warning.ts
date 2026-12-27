/**
 * 配置类告警的统一口径。
 *
 * 限流相关的三个模块（写闸、防撞库、上传尝试）各自写过一份「同一个越界值只说一次」的小工具，
 * 三份副本在截断长度、是否带省略号、去重键怎么选、有没有测试重置钩子上都分叉了，逐条记在未发布段
 （`7ae564c`、`1283aed`、`cc3da71`、`4f44c87`、`e9007e7`）。收到一份公共实现，行为口径就只有一处可以漂。
 */

/** 同一个键 + 同一档处理只说一次：键里**不放**用户填的字面量，否则两个前缀相同的不同
 *  越界值会被截断成同一条消息、被去重吃掉（这条取舍在 `e9007e7` 把键改成「旋钮 + 处置类型」之后仍然成立）。
 *
 *  代价必须写明白：键里不含字面量也就意味着**换一个同类错误值不会再报**（倍率那条按档位区分，换档会再报）。运维先写 `two`
 *  再改成 `abc`，日志里只有第一次那一行，且印的是第一次的字面量；改完配置要重启进程
 *  才会重新出声。`.env.example` 里有一段统一的「告警去重」说明，覆盖额度、窗口、跳数、上传尝试四段；
 *  防撞库倍率那条的键还多带当前生效上限与夹取后的倍率档位。
 */

const warned = new Set<string>();

/** 日志里放原文，但要截断：一条超长字面会把 300 条日志环整个占掉。 */
export function shown(value: string | undefined): string {
    const trimmed = (value ?? '').trim();
    return trimmed.length > 24 ? trimmed.slice(0, 24) + '…' : trimmed;
}

export function warnConfigOnce(key: string, message: string): void {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(message);
}

/** 测试用：清空去重状态，否则「只说一次」这件事在用例之间互相依赖声明顺序。 */
export function resetConfigWarningsForTests(): void {
    warned.clear();
}
