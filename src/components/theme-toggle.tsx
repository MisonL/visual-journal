'use client';

import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useSyncExternalStore } from 'react';

type ThemeToggleProps = {
    className?: string;
};

/**
 * 深色令牌一直都在（globals.css 的 .dark 块），但界面上没有入口，
 * 也不跟随系统偏好，等于对用户不可用。这里补一个显式开关。
 */
export function ThemeToggle({ className }: ThemeToggleProps) {
    const { t } = useI18n();
    const { resolvedTheme, setTheme } = useTheme();
    // 服务端没有主题信息，首帧必须按「未挂载」渲染，否则水合会错位。
    // useSyncExternalStore 表达这件事比在 effect 里 setState 更干净。
    const mounted = useSyncExternalStore(
        () => () => {},
        () => true,
        () => false
    );

    const isDark = mounted && resolvedTheme === 'dark';
    const label = isDark ? t('app.themeToLight') : t('app.themeToDark');

    return (
        <button
            type='button'
            onClick={() => setTheme(isDark ? 'light' : 'dark')}
            aria-label={label}
            title={label}
            data-theme-toggle
            className={cn(
                'hover:bg-accent hover:text-foreground focus-visible:ring-ring flex h-11 w-11 items-center justify-center rounded-md transition-[background-color,color,box-shadow] focus-visible:ring-2 focus-visible:outline-none active:scale-[0.98] lg:h-9 lg:w-9',
                className
            )}>
            {isDark ? <Sun className='h-4 w-4' aria-hidden='true' /> : <Moon className='h-4 w-4' aria-hidden='true' />}
        </button>
    );
}
