import type { SizePreset } from '@/lib/size-utils';
import { Sparkles, SquareDashed } from 'lucide-react';
import type React from 'react';

/**
 * 比例的图标原先用 lucide 的方框和横竖矩形，缩到 12px、50% 透明度后
 * 和未勾选的复选框几乎一样，读起来像「这里要勾选」。改成按真实比例画的实心色块：
 * 只填色不描边，描边会让 1:1 的那几个重新变回方框的样子。
 */
function RatioGlyph({ ratio }: { ratio: number }) {
    const width = ratio >= 1 ? 12 : Math.max(5, Math.round(12 * ratio));
    const height = ratio >= 1 ? Math.max(5, Math.round(12 / ratio)) : 12;
    return (
        <span aria-hidden='true' className='inline-flex h-3 w-3 shrink-0 items-center justify-center'>
            <span
                className='inline-block rounded-[2px] bg-current/45'
                style={{ width: `${width}px`, height: `${height}px` }}
            />
        </span>
    );
}

function SquareGlyph() {
    return <RatioGlyph ratio={1} />;
}

function LandscapeGlyph() {
    return <RatioGlyph ratio={16 / 9} />;
}

function PortraitGlyph() {
    return <RatioGlyph ratio={9 / 16} />;
}

export function getSizePresetIcon(preset: SizePreset): React.ElementType {
    switch (preset) {
        case 'auto':
            return Sparkles;
        case 'custom':
            return SquareDashed;
        case 'landscape':
        case 'wide-4k':
            return LandscapeGlyph;
        case 'portrait':
        case 'tall-4k':
            return PortraitGlyph;
        default:
            return SquareGlyph;
    }
}
