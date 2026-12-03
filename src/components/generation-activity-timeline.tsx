'use client';

import { selectAnnouncedGenerationActivity, type GenerationActivityItem } from '@/lib/generation-activity';
import { getHistoryEntryId, type HistoryMetadata } from '@/lib/history-metadata';
import { cn } from '@/lib/utils';
import { ChevronDown, FileImage } from 'lucide-react';
import Image from 'next/image';
import { useState } from 'react';

type ActivityTimelineProps = {
    activityItems: GenerationActivityItem[];
    history: HistoryMetadata[];
    onSelectImage: (item: HistoryMetadata) => void;
    onClearHistory: () => void;
    getImageSrc: (filename: string) => string | undefined;
    formatStatusTime: (timestamp: number) => string;
    formatDuration: (ms: number) => string;
    t: (key: string, values?: Record<string, string | number>) => string;
};

function getActivityToneClass(tone: GenerationActivityItem['tone']): string {
    if (tone === 'progress') return 'bg-sky-500';
    if (tone === 'success') return 'bg-emerald-500';
    if (tone === 'warning') return 'bg-amber-500';
    return 'bg-slate-400';
}

function getActivityToneLabel(tone: GenerationActivityItem['tone'], t: ActivityTimelineProps['t']): string {
    if (tone === 'progress') return t('history.activityToneProgress');
    if (tone === 'success') return t('history.activityToneSuccess');
    if (tone === 'warning') return t('history.activityToneWarning');
    return t('history.activityToneNeutral');
}

function GenerationActivityRows({
    items,
    t,
    compact = false
}: {
    items: GenerationActivityItem[];
    t: ActivityTimelineProps['t'];
    compact?: boolean;
}) {
    return (
        <>
            {items.map((item, index) => (
                <div
                    key={item.id}
                    style={{ animationDelay: `${Math.min(index, 6) * 45}ms` }}
                    className={cn(
                        'reveal-image grid grid-cols-[auto_auto_1fr] items-start gap-2 rounded-md px-2 text-left transition-[background-color]',
                        index === 0 ? 'bg-muted/70' : 'bg-background/58',
                        compact ? 'py-1.5' : 'py-2',
                        item.tone === 'warning' && 'bg-destructive/5'
                    )}>
                    <span className='text-muted-foreground mt-0.5 w-10 shrink-0 text-right text-[10px] leading-4 tabular-nums'>
                        {getActivityToneLabel(item.tone, t)}
                    </span>
                    <span className={cn('flex h-full w-3 justify-center', compact ? 'pt-1' : 'pt-1.5')}>
                        <span className={cn('h-2 w-2 rounded-full', getActivityToneClass(item.tone))} />
                    </span>
                    <span className='min-w-0'>
                        <span className='text-foreground block truncate text-xs font-medium'>{item.label}</span>
                        <span
                            className={cn(
                                'text-muted-foreground block text-[11px] break-words',
                                compact ? 'mt-0 leading-4' : 'mt-0.5'
                            )}>
                            {item.detail}
                        </span>
                    </span>
                </div>
            ))}
        </>
    );
}

function ActivityHistoryRow({
    item,
    index,
    hasLiveActivity,
    onSelectImage,
    getImageSrc,
    formatStatusTime,
    formatDuration,
    t
}: {
    item: HistoryMetadata;
    index: number;
    hasLiveActivity: boolean;
    onSelectImage: (item: HistoryMetadata) => void;
    getImageSrc: (filename: string) => string | undefined;
    formatStatusTime: (timestamp: number) => string;
    formatDuration: (ms: number) => string;
    t: (key: string, values?: Record<string, string | number>) => string;
}) {
    const isLatestQuietActivity = index === 0 && !hasLiveActivity;
    const isFailedItem = item.status === 'failed';
    const [failedThumbnails, setFailedThumbnails] = useState<Record<string, boolean>>({});
    const activityLabel = isFailedItem
        ? t('history.failedStatus')
        : item.mode === 'edit'
          ? t('history.statusEditDone')
          : t('history.statusCreateDone');
    const activityDetail = isFailedItem
        ? item.failureMessage?.trim() || t('history.failedReasonUnavailable')
        : t('history.statusBatchSummary', {
              count: item.images.length,
              duration: formatDuration(item.durationMs)
          });

    return (
        <button
            type='button'
            onClick={() => onSelectImage(item)}
            disabled={isFailedItem}
            style={{ animationDelay: `${Math.min(index, 6) * 45}ms` }}
            className={cn(
                'reveal-image grid w-full grid-cols-[auto_auto_1fr_auto] items-start gap-2 rounded-md px-2 py-2 text-left transition-[background-color,color]',
                isLatestQuietActivity
                    ? 'text-foreground bg-muted'
                    : 'text-muted-foreground hover:text-foreground hover:bg-muted/70',
                isFailedItem && 'cursor-default'
            )}>
            <span className='text-muted-foreground mt-0.5 w-10 shrink-0 text-right text-[10px] leading-4 tabular-nums'>
                {formatStatusTime(item.timestamp)}
            </span>
            <span className='flex h-full w-3 justify-center pt-1.5'>
                <span
                    className={cn(
                        'h-2 w-2 rounded-full',
                        isFailedItem ? 'bg-destructive' : isLatestQuietActivity ? 'bg-amber-500' : 'bg-emerald-500'
                    )}
                />
            </span>
            <span className='min-w-0'>
                <span className='flex min-w-0 items-center gap-2'>
                    <span className='text-foreground truncate text-xs font-medium'>{activityLabel}</span>
                </span>
                <span className='text-muted-foreground mt-0.5 block text-[11px] leading-4 break-words'>
                    {activityDetail}
                </span>
            </span>
            <span className='hidden shrink-0 gap-1 sm:flex'>
                {item.images.slice(0, 3).map((image) => {
                    const source =
                        item.storageModeUsed === 'indexeddb'
                            ? getImageSrc(image.filename)
                            : `/api/image/${image.filename}`;
                    return source ? (
                        <span
                            key={image.filename}
                            className='border-background bg-muted text-muted-foreground/60 relative flex h-7 w-7 items-center justify-center overflow-hidden rounded-sm border shadow-sm'>
                            {failedThumbnails[image.filename] ? (
                                <FileImage className='h-3.5 w-3.5' aria-hidden='true' />
                            ) : (
                                <Image
                                    src={source}
                                    loading='lazy'
                                    alt=''
                                    aria-hidden='true'
                                    width={28}
                                    height={28}
                                    sizes='28px'
                                    className='image-edge h-full w-full object-cover'
                                    unoptimized
                                    onError={() =>
                                        setFailedThumbnails((current) => ({
                                            ...current,
                                            [image.filename]: true
                                        }))
                                    }
                                />
                            )}
                        </span>
                    ) : null;
                })}
            </span>
        </button>
    );
}

export function ActivityTimeline({
    activityItems,
    history,
    onSelectImage,
    getImageSrc,
    formatStatusTime,
    formatDuration,
    t
}: ActivityTimelineProps) {
    const [isExpanded, setIsExpanded] = useState(false);
    const hasActivity = activityItems.length > 0 || history.length > 0;
    const liveActivity = selectAnnouncedGenerationActivity(activityItems);

    if (!hasActivity) return null;

    const expanded = isExpanded || Boolean(liveActivity);
    const latestTone = liveActivity ? liveActivity.tone : history[0]?.status === 'failed' ? 'warning' : 'success';
    const latestLabel = liveActivity ? liveActivity.label : history[0] ? formatStatusTime(history[0].timestamp) : '';

    return (
        <div
            className={cn(
                'border-border/60 shrink-0 border-t',
                expanded
                    ? 'bg-background/48 p-3 lg:mt-1 lg:min-h-[16.5rem] lg:border-t-0 lg:bg-transparent xl:max-h-[13rem] xl:min-h-0 xl:flex-none'
                    : 'px-3 py-1.5 lg:mt-1 lg:border-t-0 lg:bg-transparent xl:flex-none'
            )}>
            <div
                className={cn(
                    'border-border bg-card rounded-md border',
                    expanded
                        ? 'space-y-2 p-2.5 shadow-[0_6px_16px_rgb(15,23,42,0.06)] xl:flex xl:h-full xl:min-h-0 xl:flex-col'
                        : 'px-2.5 py-1.5'
                )}>
                <button
                    type='button'
                    onClick={() => setIsExpanded((current) => !current)}
                    aria-expanded={expanded}
                    aria-controls='generation-activity-list'
                    className='focus-visible:ring-ring hover:bg-muted/50 flex min-h-11 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-sm px-1 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none lg:min-h-0'>
                    <span className='flex min-w-0 items-center gap-2'>
                        <span className={cn('h-2 w-2 shrink-0 rounded-full', getActivityToneClass(latestTone))} />
                        <span className='text-foreground truncate text-sm font-medium'>
                            {t('history.generationStatus')}
                        </span>
                        {latestLabel ? (
                            <span className='text-muted-foreground min-w-0 truncate text-[11px] tabular-nums'>
                                {latestLabel}
                            </span>
                        ) : null}
                    </span>
                    <ChevronDown
                        aria-hidden='true'
                        className={cn(
                            'text-muted-foreground h-4 w-4 shrink-0 transition-transform duration-200',
                            expanded && 'rotate-180'
                        )}
                    />
                </button>
                <p role='status' aria-live='polite' aria-atomic='true' className='sr-only'>
                    {liveActivity ? `${liveActivity.label} ${liveActivity.detail}` : ''}
                </p>
                <p
                    className={cn(
                        'text-muted-foreground mt-0.5 text-[11px] leading-4 break-words',
                        !expanded && 'hidden'
                    )}>
                    {t('history.generationStatusHint')}
                </p>
                <div
                    id='generation-activity-list'
                    className={cn(
                        'max-h-56 space-y-2 overflow-y-auto pr-1 text-xs lg:max-h-[12.5rem] xl:max-h-none xl:min-h-0 xl:flex-1',
                        !expanded && 'hidden'
                    )}>
                    <GenerationActivityRows items={activityItems} t={t} compact />
                    {history.slice(0, 4).map((item, index) => (
                        <ActivityHistoryRow
                            key={getHistoryEntryId(item)}
                            item={item}
                            index={index}
                            hasLiveActivity={activityItems.length > 0}
                            onSelectImage={onSelectImage}
                            getImageSrc={getImageSrc}
                            formatStatusTime={formatStatusTime}
                            formatDuration={formatDuration}
                            t={t}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
}
