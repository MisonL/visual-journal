/**
 * 蒙版画布的键盘虚拟画笔可视化。
 *
 * 独立成纯函数：jsdom/happy-dom 里 getContext('2d') 拿不到 2d 上下文，
 * 组件 effect 无法被测试覆盖，这里用假 ctx 记录调用序列做断言。
 */
export type MaskCursorPoint = { x: number; y: number };

export function paintMaskKeyboardCursor(
    ctx: CanvasRenderingContext2D,
    cursor: MaskCursorPoint,
    brushSize: number
): void {
    // 双描边圆环：外圈深色衬底，内圈白色，亮暗底都可见。
    const drawRing = (radius: number, color: string) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cursor.x, cursor.y, radius, 0, Math.PI * 2);
        ctx.stroke();
    };
    drawRing(brushSize + 1, 'rgba(0,0,0,0.65)');
    drawRing(brushSize, 'rgba(255,255,255,0.95)');

    const arm = Math.max(6, Math.round(brushSize / 3));
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.beginPath();
    ctx.moveTo(cursor.x - arm, cursor.y);
    ctx.lineTo(cursor.x + arm, cursor.y);
    ctx.moveTo(cursor.x, cursor.y - arm);
    ctx.lineTo(cursor.x, cursor.y + arm);
    ctx.stroke();
}
