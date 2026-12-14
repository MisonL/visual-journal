import { paintMaskKeyboardCursor } from './mask-cursor-canvas';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

type RecordedOp = { op: string; args: unknown[] };

function createRecordingContext(): { ctx: CanvasRenderingContext2D; ops: RecordedOp[] } {
    const ops: RecordedOp[] = [];
    const record =
        (op: string) =>
        (...args: unknown[]) => {
            ops.push({ op, args });
        };
    const ctx = {
        beginPath: record('beginPath'),
        arc: record('arc'),
        moveTo: record('moveTo'),
        lineTo: record('lineTo'),
        stroke: record('stroke')
    } as unknown as CanvasRenderingContext2D;
    // strokeStyle/lineWidth 是赋值属性：用 defineProperty 截获
    let lastStyle = '';
    let lastWidth = 0;
    Object.defineProperty(ctx, 'strokeStyle', {
        set(value: string) {
            lastStyle = value;
            ops.push({ op: 'strokeStyle', args: [value] });
        },
        get: () => lastStyle
    });
    Object.defineProperty(ctx, 'lineWidth', {
        set(value: number) {
            lastWidth = value;
            ops.push({ op: 'lineWidth', args: [value] });
        },
        get: () => lastWidth
    });
    return { ctx, ops };
}

describe('paintMaskKeyboardCursor', () => {
    it('draws the double-stroke ring sized to the brush', () => {
        const { ctx, ops } = createRecordingContext();
        paintMaskKeyboardCursor(ctx, { x: 80, y: 64 }, 20);

        const arcs = ops.filter((entry) => entry.op === 'arc') as { args: unknown[] }[];
        assert.equal(arcs.length, 2);
        assert.deepEqual(arcs[0].args, [80, 64, 21, 0, Math.PI * 2]); // 外圈 = 刷子 + 1
        assert.deepEqual(arcs[1].args, [80, 64, 20, 0, Math.PI * 2]); // 内圈 = 刷子
        const styles = ops
            .filter((entry) => entry.op === 'strokeStyle')
            .map((entry) => String(entry.args[0]));
        assert.match(styles[0], /rgba\(0,0,0/);
        assert.match(styles[1], /rgba\(255,255,255/);
    });

    it('scales the crosshair arms with the brush but keeps a minimum', () => {
        for (const [brush, expectedArm] of [
            [6, 6],
            [20, 7],
            [99, 33]
        ] as const) {
            const { ctx, ops } = createRecordingContext();
            paintMaskKeyboardCursor(ctx, { x: 10, y: 10 }, brush);
            // 十字 = 两条线段，每条是一对 moveTo + lineTo。
            const moves = ops.filter((entry) => entry.op === 'moveTo') as { args: unknown[] }[];
            const lines = ops.filter((entry) => entry.op === 'lineTo') as { args: unknown[] }[];
            assert.equal(moves.length, 2);
            assert.equal(lines.length, 2);
            assert.deepEqual(moves[0].args, [10 - expectedArm, 10]);
            assert.deepEqual(lines[0].args, [10 + expectedArm, 10]);
            assert.deepEqual(moves[1].args, [10, 10 - expectedArm]);
            assert.deepEqual(lines[1].args, [10, 10 + expectedArm]);
        }
    });
});
