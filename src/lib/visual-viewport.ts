/**
 * 移动端软键盘高度。iOS Safari 打开键盘时window.innerHeight 不变，
 * 只有 visualViewport 缩小，所以固定定位的底部操作条会被键盘盖住。
 * 官方建议（MDN visualViewport）就是拿两者的差值算键盘占位。
 */
export const KEYBOARD_INSET_THRESHOLD_PX = 100;

export interface VisualViewportMetrics {
    layoutHeight: number;
    viewportHeight: number;
    viewportOffsetTop?: number;
}

/**
 * 低于阈值一律当 0：地址栏收起、页面轻微回弹也会让 visualViewport 变高，
 * 不加这道判断，底部操作条会跟着地址栏一起上下抖。
 */
export function computeKeyboardInset(metrics: VisualViewportMetrics, threshold = KEYBOARD_INSET_THRESHOLD_PX): number {
    const raw = metrics.layoutHeight - metrics.viewportHeight - (metrics.viewportOffsetTop ?? 0);
    if (!Number.isFinite(raw) || raw < threshold) return 0;
    return Math.round(raw);
}

/** 写到根元素的自定义属性上，由 CSS 消费，避免每次视口变化都触发 React 重渲染。 */
export const KEYBOARD_INSET_VARIABLE = '--keyboard-inset';

export function applyKeyboardInset(
    root: { style: { setProperty(name: string, value: string): void } },
    inset: number,
    variable = KEYBOARD_INSET_VARIABLE
): void {
    root.style.setProperty(variable, `${inset}px`);
}
