import {
    HISTORY_INITIAL_VISIBLE_COUNT,
    HISTORY_VISIBLE_STEP,
    HistoryPanel,
    resolveHistoryPanelTabSync,
    summarizeHistoryCosts,
    type GenerationActivityItem,
    type InspirationItem
} from './history-panel';
import type { HistoryMetadata } from '@/lib/history-metadata';
import { I18nProvider } from '@/lib/i18n';
import { renderInClientDom } from '@/test-utils/react-dom';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const noop = () => {};
const historyItem: HistoryMetadata = {
    timestamp: Date.UTC(2026, 4, 31, 12, 15),
    images: [{ filename: 'history-card.png', clientRequestId: 'request-1' }],
    storageModeUsed: 'indexeddb',
    durationMs: 1350,
    quality: 'high',
    background: 'auto',
    moderation: 'auto',
    prompt: '用户真实历史提示词',
    mode: 'generate',
    costDetails: null,
    output_format: 'png',
    model: 'gpt-image-2',
    size: '2048x2048'
};
const batchHistoryItem: HistoryMetadata = {
    ...historyItem,
    images: [
        { filename: 'batch-card-1.png', clientRequestId: 'batch-request-1' },
        { filename: 'batch-card-2.png', clientRequestId: 'batch-request-2' },
        { filename: 'batch-card-3.png', clientRequestId: 'batch-request-3' }
    ]
};
const fsHistoryItem: HistoryMetadata = {
    ...historyItem,
    timestamp: Date.UTC(2026, 4, 31, 12, 25),
    images: [
        { filename: '1781567999000-aaaaaaaaaaaaaaaa-0.png', clientRequestId: 'fs-request-1' },
        { filename: '1781567999001-bbbbbbbbbbbbbbbb-1.webp', clientRequestId: 'fs-request-2' }
    ],
    storageModeUsed: 'fs'
};
const singleFsHistoryItem: HistoryMetadata = {
    ...fsHistoryItem,
    timestamp: Date.UTC(2026, 4, 31, 12, 27),
    images: [fsHistoryItem.images[0]]
};
const failedHistoryItem: HistoryMetadata = {
    ...historyItem,
    timestamp: Date.UTC(2026, 4, 31, 12, 35),
    images: [],
    status: 'failed',
    failureMessage: '上游或 API 中转站异常。请稍后重试。',
    durationMs: 2200,
    prompt: '用户真实失败提示词'
};
const inspirationItem: InspirationItem = {
    id: 1,
    createdAt: Date.UTC(2026, 4, 31, 12, 20),
    prompt: '用户保存的真实灵感提示词'
};
const clientDomLayoutStyles =
    '.relative{position:relative}.h-7{display:block;height:1.75rem}.w-7{display:block;width:1.75rem}.aspect-square{height:8rem;width:8rem}';
function renderHistoryPanel(
    history: HistoryMetadata[],
    inspirations: InspirationItem[] = [],
    activityItems: GenerationActivityItem[] = [],
    isSendingToEdit = false,
    retention: {
        cleanupEnabled?: boolean;
        permanentlySavedFilenames?: ReadonlySet<string>;
        onUpdatePermanentSave?: (action: 'preserve' | 'release', filenames: string[]) => Promise<void>;
    } = {}
): string {
    return renderToStaticMarkup(
        <I18nProvider>
            <HistoryPanel
                history={history}
                inspirations={inspirations}
                activityItems={activityItems}
                isSendingToEdit={isSendingToEdit}
                onSelectImage={noop}
                onApplyPrompt={noop}
                onSaveInspiration={noop}
                onSendHistoryToEdit={noop}
                onMarkResultFeedback={noop}
                onUpdateResultFeedbackNote={noop}
                onDeleteInspiration={noop}
                onDownloadHistoryItem={noop}
                onClearHistory={noop}
                getImageSrc={() => '/api/image/history-card.png'}
                onDeleteItemRequest={noop}
                itemPendingDeleteConfirmation={null}
                onConfirmDeletion={noop}
                onCancelDeletion={noop}
                deletePreferenceDialogValue={false}
                onDeletePreferenceDialogChange={noop}
                {...retention}
            />
        </I18nProvider>
    );
}

function historyPanelNode(
    history: HistoryMetadata[],
    retention: {
        cleanupEnabled: boolean;
        permanentlySavedFilenames: ReadonlySet<string>;
        onUpdatePermanentSave: (action: 'preserve' | 'release', filenames: string[]) => Promise<void>;
    }
) {
    return (
        <I18nProvider>
            <style>{clientDomLayoutStyles}</style>
            <HistoryPanel
                history={history}
                inspirations={[]}
                onSelectImage={noop}
                onApplyPrompt={noop}
                onSaveInspiration={noop}
                onSendHistoryToEdit={noop}
                onMarkResultFeedback={noop}
                onUpdateResultFeedbackNote={noop}
                onDeleteInspiration={noop}
                onDownloadHistoryItem={noop}
                onClearHistory={noop}
                getImageSrc={() => '/api/image/history-card.png'}
                onDeleteItemRequest={noop}
                itemPendingDeleteConfirmation={null}
                onConfirmDeletion={noop}
                onCancelDeletion={noop}
                deletePreferenceDialogValue={false}
                onDeletePreferenceDialogChange={noop}
                {...retention}
            />
        </I18nProvider>
    );
}

describe('HistoryPanel recent history actions', () => {
    it('switches to recent history when history appears and no inspirations exist', () => {
        assert.equal(
            resolveHistoryPanelTabSync({
                activeTab: 'inspiration',
                historyCount: 1,
                inspirationCount: 0
            }),
            'history'
        );
        assert.equal(
            resolveHistoryPanelTabSync({
                activeTab: 'inspiration',
                historyCount: 1,
                inspirationCount: 1
            }),
            'inspiration'
        );
        assert.equal(
            resolveHistoryPanelTabSync({
                activeTab: 'history',
                historyCount: 0,
                inspirationCount: 1
            }),
            'inspiration'
        );
    });

    it('renders visible save, reuse, and continue-edit actions on history cards', () => {
        const html = renderHistoryPanel([historyItem]);

        assert.match(html, /最近生成/);
        assert.match(html, /用户真实历史提示词/);
        assert.match(html, /浏览器本地数据库/);
        assert.match(html, /1\.4 秒/);
        assert.match(html, /收藏提示词/);
        assert.doesNotMatch(html, /Album/);
        assert.doesNotMatch(html, /Local/);
        assert.match(html, /收藏这条历史提示词/);
        assert.match(html, /复用这条历史记录到创作单/);
        assert.match(html, /用这条历史记录的首张图片继续编辑/);
        assert.match(html, /aria-label="下载批次"/);
        assert.match(html, /结果反馈/);
        assert.match(html, /未标记/);
        assert.match(html, /aria-label="标记本次结果可用"/);
        assert.match(html, /aria-label="标记本次结果需要修改"/);
        assert.doesNotMatch(html, /2xl:grid-cols-2/);
        // 卡片缩略图必须懒加载：历史很长时全量解码原图会把标签页内存吃光。
        assert.match(html, /loading="lazy"/);

        const fsHtml = renderHistoryPanel([fsHistoryItem]);
        assert.match(fsHtml, /服务器文件存储/);
    });

    it('renders persisted request enums with localized labels', () => {
        const html = renderHistoryPanel([historyItem]);

        assert.match(html, /清晰度：<\/span> 高/);
        assert.match(html, /背景：<\/span> 自动/);
        assert.match(html, /审核级别：<\/span> 自动/);
        assert.match(html, />PNG<\/span>/);
        assert.doesNotMatch(html, /清晰度：<\/span> high/);
        assert.doesNotMatch(html, /背景：<\/span> auto/);
    });

    it('calculates the average only from images with a local estimate', () => {
        const estimatedHistoryItem: HistoryMetadata = {
            ...batchHistoryItem,
            costDetails: {
                estimated_cost_usd: 0.12,
                text_input_tokens: 100,
                image_input_tokens: 0,
                image_output_tokens: 3000
            }
        };
        const history = [estimatedHistoryItem, historyItem];
        const html = renderHistoryPanel(history);

        assert.match(html, /本地估算 \$0\.1200/);
        assert.match(html, /查看估算总成本摘要/);
        assert.match(html, /本地估算 \$0\.1200/);

        assert.deepEqual(summarizeHistoryCosts(history), {
            totalCost: 0.12,
            totalImages: 4,
            estimatedImages: 3,
            averageCost: 0.04
        });
    });

    it('does not invent a model rate for legacy history without a recorded model', () => {
        const legacyItem: HistoryMetadata = {
            ...historyItem,
            model: undefined,
            costDetails: {
                estimated_cost_usd: 0.03,
                text_input_tokens: 100,
                image_input_tokens: 0,
                image_output_tokens: 500
            }
        };
        const html = renderHistoryPanel([legacyItem]);

        assert.match(html, /模型：<\/span>\s*未记录/);
        assert.match(html, /本地估算 \$0\.0300/);

        assert.match(html, /本地估算 \$0\.0300/);
        assert.match(html, /模型：<\/span>\s*未记录/);
        assert.doesNotMatch(html, /gpt-image-1 本地估算费率/);
    });

    it('excludes malformed estimates and zero-image records from the cost denominator', () => {
        const summary = summarizeHistoryCosts([
            {
                ...historyItem,
                images: [{ filename: 'estimated.png' }],
                costDetails: {
                    estimated_cost_usd: 0.0312,
                    text_input_tokens: 10,
                    image_input_tokens: 0,
                    image_output_tokens: 1000
                }
            },
            {
                ...historyItem,
                timestamp: historyItem.timestamp + 1,
                images: [{ filename: 'malformed.png' }],
                costDetails: {
                    estimated_cost_usd: Number.NaN,
                    text_input_tokens: 10,
                    image_input_tokens: 0,
                    image_output_tokens: 1000
                }
            },
            {
                ...historyItem,
                timestamp: historyItem.timestamp + 2,
                images: [],
                costDetails: {
                    estimated_cost_usd: 0,
                    text_input_tokens: 0,
                    image_input_tokens: 0,
                    image_output_tokens: 0
                }
            }
        ]);

        assert.deepEqual(summary, {
            totalCost: 0.0312,
            totalImages: 2,
            estimatedImages: 1,
            averageCost: 0.0312
        });
    });

    it('offers a manual reload for a thumbnail that failed to load', async () => {
        const retention = {
            cleanupEnabled: false,
            permanentlySavedFilenames: new Set<string>(),
            onUpdatePermanentSave: async () => {}
        };
        const view = await renderInClientDom(historyPanelNode([singleFsHistoryItem], retention));
        try {
            const thumbnail = view.container.querySelector<HTMLImageElement>('img');
            assert.ok(thumbnail, 'missing thumbnail image');
            assert.match(thumbnail.getAttribute('src') || '', /^https?:\/\/localhost\/api\/image\/1781567999000-/);

            const window = thumbnail.ownerDocument.defaultView as Window & typeof globalThis;
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
            try {
                await act(async () => {
                    thumbnail.dispatchEvent(new window.Event('error'));
                });
            } finally {
                globalThis.fetch = originalFetch;
            }

            assert.match(view.container.textContent || '', /预览不可用/);
            const retry = view.container.querySelector<HTMLButtonElement>('[aria-label="重新加载"]');
            assert.ok(retry, 'missing reload control for an unavailable preview');

            await view.click(retry);

            const reloaded = view.container.querySelector<HTMLImageElement>('img');
            assert.ok(reloaded, 'thumbnail should come back after a reload request');
            // 计数参数绕过浏览器对上一次失败的缓存，否则重试只会拿到同一个错误结果。
            // fs 模式的卡片走服务端缩略图接口，重试参数照样加在它后面。
            assert.match(reloaded.getAttribute('src') || '', /1781567999000-[a-f0-9]+-0\.png\/thumbnail\?retry=1$/);
        } finally {
            await view.cleanup();
        }
    });

    it('says the file is gone only when the probe confirms a 404', async () => {
        const retention = {
            cleanupEnabled: false,
            permanentlySavedFilenames: new Set<string>(),
            onUpdatePermanentSave: async () => {}
        };
        const originalFetch = globalThis.fetch;
        const probes: string[] = [];
        const view = await renderInClientDom(historyPanelNode([singleFsHistoryItem], retention));
        try {
            globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
                probes.push(`${String(input)}|${init?.method ?? 'GET'}`);
                return new Response(null, { status: 404 });
            }) as typeof fetch;

            const thumbnail = view.container.querySelector<HTMLImageElement>('img');
            assert.ok(thumbnail, 'missing thumbnail image');
            const window = thumbnail.ownerDocument.defaultView as Window & typeof globalThis;
            await act(async () => {
                thumbnail.dispatchEvent(new window.Event('error'));
            });

            assert.match(view.container.textContent || '', /运行目录里已没有这张图/);
            assert.equal(probes.length, 1, 'exactly one probe per failure');
            assert.match(probes[0], /\|HEAD$/);
        } finally {
            globalThis.fetch = originalFetch;
            await view.cleanup();
        }
    });

    it('does not claim a deletion when the probe itself fails', async () => {
        const retention = {
            cleanupEnabled: false,
            permanentlySavedFilenames: new Set<string>(),
            onUpdatePermanentSave: async () => {}
        };
        const originalFetch = globalThis.fetch;
        const view = await renderInClientDom(historyPanelNode([singleFsHistoryItem], retention));
        try {
            globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;

            const thumbnail = view.container.querySelector<HTMLImageElement>('img');
            assert.ok(thumbnail, 'missing thumbnail image');
            const window = thumbnail.ownerDocument.defaultView as Window & typeof globalThis;
            await act(async () => {
                thumbnail.dispatchEvent(new window.Event('error'));
            });

            assert.match(view.container.textContent || '', /这次没能取到，可重试/);
            assert.doesNotMatch(view.container.textContent || '', /运行目录里已没有这张图/);
        } finally {
            globalThis.fetch = originalFetch;
            await view.cleanup();
        }
    });

    it('skips the probe for entries that never declared filesystem storage', async () => {
        const retention = {
            cleanupEnabled: false,
            permanentlySavedFilenames: new Set<string>(),
            onUpdatePermanentSave: async () => {}
        };
        const legacyItem = { ...historyItem, images: [{ filename: 'legacy-only.png' }], storageModeUsed: undefined };
        const originalFetch = globalThis.fetch;
        let probes = 0;
        const view = await renderInClientDom(historyPanelNode([legacyItem], retention));
        try {
            globalThis.fetch = (async () => {
                probes += 1;
                return new Response(null, { status: 404 });
            }) as typeof fetch;

            const thumbnail = view.container.querySelector<HTMLImageElement>('img');
            if (thumbnail) {
                const window = thumbnail.ownerDocument.defaultView as Window & typeof globalThis;
                await act(async () => {
                    thumbnail.dispatchEvent(new window.Event('error'));
                });
            }
            assert.equal(probes, 0, 'legacy entries must not be probed');
        } finally {
            globalThis.fetch = originalFetch;
            await view.cleanup();
        }
    });

    it('renders permanent-save selection controls only for fs history when cleanup is enabled', () => {
        const html = renderHistoryPanel([fsHistoryItem, historyItem], [], [], false, {
            cleanupEnabled: true,
            permanentlySavedFilenames: new Set([fsHistoryItem.images[0].filename]),
            onUpdatePermanentSave: async () => {}
        });

        assert.match(html, /aria-label="选择最近生成图片"/);
        assert.match(html, /aria-label="已免于自动清理"/);
        assert.doesNotMatch(html, /data-retention-image="history-card\.png"/);

        const disabledHtml = renderHistoryPanel([fsHistoryItem], [], [], false, {
            permanentlySavedFilenames: new Set([fsHistoryItem.images[0].filename]),
            onUpdatePermanentSave: async () => {}
        });
        assert.doesNotMatch(disabledHtml, /aria-label="选择最近生成图片"/);

        const legacyHtml = renderHistoryPanel([{ ...fsHistoryItem, storageModeUsed: undefined }], [], [], false, {
            cleanupEnabled: true,
            onUpdatePermanentSave: async () => {}
        });
        assert.match(legacyHtml, /aria-label="选择最近生成图片"/);
    });

    it('selects an fs image and forwards the batch retention action', async () => {
        const updates: Array<{ action: 'preserve' | 'release'; filenames: string[] }> = [];
        const view = await renderInClientDom(
            historyPanelNode([singleFsHistoryItem], {
                cleanupEnabled: true,
                permanentlySavedFilenames: new Set(),
                onUpdatePermanentSave: async (action, filenames) => {
                    updates.push({ action, filenames });
                }
            })
        );
        try {
            const selectButton = view.container.querySelector<HTMLButtonElement>('[aria-label="选择最近生成图片"]');
            assert.ok(selectButton, 'missing retention selection entry');
            await view.click(selectButton);

            const checkbox = view.container.querySelector<HTMLElement>(
                `[data-retention-image="${singleFsHistoryItem.images[0].filename}"]`
            );
            assert.ok(checkbox, 'missing fs image retention checkbox');
            await view.click(checkbox);

            const preserveButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
                (button) => button.textContent === '设为免于自动清理'
            );
            assert.ok(preserveButton, 'missing preserve action');
            await view.click(preserveButton);

            assert.deepEqual(updates, [
                {
                    action: 'preserve',
                    filenames: [singleFsHistoryItem.images[0].filename]
                }
            ]);
        } finally {
            await view.cleanup();
        }
    });

    it('keeps selected filesystem images when new history arrives', async () => {
        const updates: Array<{ action: 'preserve' | 'release'; filenames: string[] }> = [];
        const addedFsHistoryItem: HistoryMetadata = {
            ...singleFsHistoryItem,
            timestamp: singleFsHistoryItem.timestamp + 1,
            images: [{ filename: '1781567999002-cccccccccccccccc-2.png', clientRequestId: 'fs-request-3' }]
        };
        const retention = {
            cleanupEnabled: true,
            permanentlySavedFilenames: new Set<string>(),
            onUpdatePermanentSave: async (action: 'preserve' | 'release', filenames: string[]) => {
                updates.push({ action, filenames });
            }
        };
        const view = await renderInClientDom(historyPanelNode([singleFsHistoryItem], retention));
        try {
            const selectButton = view.container.querySelector<HTMLButtonElement>('[aria-label="选择最近生成图片"]');
            assert.ok(selectButton, 'missing retention selection entry');
            await view.click(selectButton);

            const checkbox = view.container.querySelector<HTMLElement>(
                `[data-retention-image="${singleFsHistoryItem.images[0].filename}"]`
            );
            assert.ok(checkbox, 'missing fs image retention checkbox');
            await view.click(checkbox);

            await view.render(historyPanelNode([addedFsHistoryItem, singleFsHistoryItem], retention));

            const retainedCheckbox = view.container.querySelector<HTMLElement>(
                `[data-retention-image="${singleFsHistoryItem.images[0].filename}"]`
            );
            assert.equal(retainedCheckbox?.getAttribute('data-state'), 'checked');
            const preserveButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
                (button) => button.textContent === '设为免于自动清理'
            );
            assert.ok(preserveButton, 'missing preserve action after history update');
            await view.click(preserveButton);

            assert.deepEqual(updates, [
                {
                    action: 'preserve',
                    filenames: [singleFsHistoryItem.images[0].filename]
                }
            ]);
        } finally {
            await view.cleanup();
        }
    });

    it('ignores selected filesystem images removed from history', async () => {
        const updates: Array<{ action: 'preserve' | 'release'; filenames: string[] }> = [];
        const replacementHistoryItem: HistoryMetadata = {
            ...singleFsHistoryItem,
            timestamp: singleFsHistoryItem.timestamp + 2,
            images: [{ filename: '1781567999003-dddddddddddddddd-3.png', clientRequestId: 'fs-request-4' }]
        };
        const retention = {
            cleanupEnabled: true,
            permanentlySavedFilenames: new Set<string>(),
            onUpdatePermanentSave: async (action: 'preserve' | 'release', filenames: string[]) => {
                updates.push({ action, filenames });
            }
        };
        const view = await renderInClientDom(historyPanelNode([singleFsHistoryItem], retention));
        try {
            const selectButton = view.container.querySelector<HTMLButtonElement>('[aria-label="选择最近生成图片"]');
            assert.ok(selectButton, 'missing retention selection entry');
            await view.click(selectButton);

            const checkbox = view.container.querySelector<HTMLElement>(
                `[data-retention-image="${singleFsHistoryItem.images[0].filename}"]`
            );
            assert.ok(checkbox, 'missing fs image retention checkbox');
            await view.click(checkbox);

            await view.render(historyPanelNode([replacementHistoryItem], retention));

            assert.match(view.container.textContent ?? '', /已选择 0 张/);
            const preserveButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
                (button) => button.textContent === '设为免于自动清理'
            );
            assert.equal(preserveButton?.disabled, true);
            assert.deepEqual(updates, []);
        } finally {
            await view.cleanup();
        }
    });

    it('keeps the selection and displays the concrete retention update failure', async () => {
        const originalConsoleError = console.error;
        console.error = () => {};
        let view: Awaited<ReturnType<typeof renderInClientDom>> | undefined;
        try {
            view = await renderInClientDom(
                historyPanelNode([singleFsHistoryItem], {
                    cleanupEnabled: true,
                    permanentlySavedFilenames: new Set(),
                    onUpdatePermanentSave: async () => {
                        throw new Error('部分图片的自动清理保护未更新。');
                    }
                })
            );
            const selectButton = view.container.querySelector<HTMLButtonElement>('[aria-label="选择最近生成图片"]');
            assert.ok(selectButton, 'missing retention selection entry');
            await view.click(selectButton);

            const checkbox = view.container.querySelector<HTMLElement>(
                `[data-retention-image="${singleFsHistoryItem.images[0].filename}"]`
            );
            assert.ok(checkbox, 'missing fs image retention checkbox');
            await view.click(checkbox);

            const preserveButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
                (button) => button.textContent === '设为免于自动清理'
            );
            assert.ok(preserveButton, 'missing preserve action');
            await view.click(preserveButton);

            assert.match(view.container.textContent ?? '', /部分图片的自动清理保护未更新。/);
            assert.equal(checkbox.getAttribute('data-state'), 'checked');
        } finally {
            await view?.cleanup();
            console.error = originalConsoleError;
        }
    });

    it('renders one retention checkbox for every image in an fs batch without exposing indexeddb images', async () => {
        const view = await renderInClientDom(
            historyPanelNode([fsHistoryItem, historyItem], {
                cleanupEnabled: true,
                permanentlySavedFilenames: new Set(),
                onUpdatePermanentSave: async () => {}
            })
        );
        try {
            const selectButton = view.container.querySelector<HTMLButtonElement>('[aria-label="选择最近生成图片"]');
            assert.ok(selectButton, 'missing retention selection entry');
            await view.click(selectButton);

            assert.equal(view.container.querySelectorAll('[data-retention-image]').length, fsHistoryItem.images.length);
            assert.equal(view.container.querySelector('[data-retention-image="history-card.png"]'), null);
            const thumbnails = view.container.querySelectorAll<HTMLImageElement>('.batch-thumbnail-strip img');
            assert.equal(thumbnails.length, fsHistoryItem.images.length);
            for (const thumbnail of thumbnails) {
                assert.equal(thumbnail.getAttribute('width'), '88');
                assert.equal(thumbnail.getAttribute('height'), '88');
            }
        } finally {
            await view.cleanup();
        }
    });

    it('disables continue-edit actions while an image is being prepared for editing', () => {
        const html = renderHistoryPanel([historyItem], [], [], true);
        const continueEditButton =
            html.match(
                /<button(?=[^>]*aria-label="用这条历史记录的首张图片继续编辑")(?=[^>]*disabled="")[^>]*>/
            )?.[0] ?? '';

        assert.ok(continueEditButton, 'missing continue-edit action');
    });

    it('formats summary and token counters with the active locale', async () => {
        const source = await readFile(new URL('./history-panel.tsx', import.meta.url), 'utf8');

        assert.match(source, /totalImages\.toLocaleString\(locale\)/);
        assert.match(source, /actualQuota\.toLocaleString\(\s*locale\s*\)/);
        assert.match(source, /text_input_tokens\.toLocaleString\(\s*locale\s*\)/);
        assert.match(source, /image_input_tokens\.toLocaleString\(\s*locale\s*\)/);
        assert.match(source, /image_output_tokens\.toLocaleString\(\s*locale\s*\)/);
        assert.match(source, /formatImageDurationLabel\(durationMs, locale, t\)/);
        assert.match(source, /getStorageLabel\(originalStorageMode, t\)/);
    });

    it('localizes actual-cost diagnostics instead of rendering internal values', async () => {
        const source = await readFile(new URL('./history-panel.tsx', import.meta.url), 'utf8');

        assert.match(source, /getActualCostSourceLabel\(/);
        assert.match(source, /getActualCostConfidenceLabel\(/);
        assert.match(source, /getActualCostReasonLabel\(/);
        assert.doesNotMatch(source, /\{item\.actualCostDetails\.source\}/);
        assert.doesNotMatch(source, /\{item\.actualCostDetails\.confidence\}/);
        assert.doesNotMatch(source, /\{item\.actualCostDetails\.reason\}/);
    });

    it('renders saved result feedback on completed history cards', () => {
        const html = renderHistoryPanel([
            {
                ...historyItem,
                resultFeedback: {
                    value: 'needs_revision',
                    updatedAt: Date.UTC(2026, 4, 31, 12, 18)
                }
            }
        ]);

        assert.match(html, /结果反馈/);
        assert.match(html, /需修改/);
        assert.match(html, /aria-label="标记本次结果需要修改"/);
        assert.match(html, /aria-pressed="true"/);
    });

    it('renders result feedback notes in cards and detail dialogs', () => {
        const html = renderHistoryPanel([
            {
                ...historyItem,
                resultFeedback: {
                    value: 'usable',
                    updatedAt: Date.UTC(2026, 4, 31, 12, 18),
                    note: '首版可直接进入文案排期。'
                }
            }
        ]);

        assert.match(html, /反馈原因/);
        assert.match(html, /首版可直接进入文案排期。/);
        assert.match(html, /Record why it is usable or needs revision|记录为什么可用或需要修改/);
    });

    it('renders recent history as a mobile horizontal snap album', () => {
        const html = renderHistoryPanel([historyItem]);

        assert.match(html, /snap-x snap-mandatory/);
        assert.match(html, /w-\[min\(76vw,280px\)\]/);
    });

    it('keeps multi-image history batches collapsed by default with an expand control', () => {
        const html = renderHistoryPanel([batchHistoryItem]);

        assert.match(html, /展开批次/);
        assert.match(html, /3 张图/);
        assert.match(html, /aria-expanded="false"/);
        assert.match(html, /aria-controls="history-batch-/);
        assert.doesNotMatch(html, /batch-thumbnail-strip/);
    });

    it('shows failed recent history reasons without a fake thumbnail', () => {
        const html = renderHistoryPanel([failedHistoryItem]);

        assert.match(html, /生成失败/);
        assert.match(html, /失败原因：/);
        assert.match(html, /上游或 API 中转站异常。请稍后重试。/);
        assert.match(html, /用户真实失败提示词/);
        assert.doesNotMatch(html, /<img/);
        assert.doesNotMatch(html, /新图已入册 0 张/);
        assert.doesNotMatch(html, /结果反馈/);
        assert.doesNotMatch(html, /标记本次结果可用/);
    });

    it('labels failed edit history as an edit failure in cards and details', () => {
        const html = renderHistoryPanel([{ ...failedHistoryItem, mode: 'edit' }]);

        assert.match(html, /编辑失败/);
        assert.match(html, /查看 .* 的失败记录/);
    });

    it('does not render malformed saved cost values as a local estimate', () => {
        const html = renderHistoryPanel([
            {
                ...historyItem,
                costDetails: {
                    estimated_cost_usd: Number.NaN,
                    text_input_tokens: 100,
                    image_input_tokens: 0,
                    image_output_tokens: Number.POSITIVE_INFINITY
                }
            }
        ]);

        assert.doesNotMatch(html, /本地估算：/);
        assert.doesNotMatch(html, /NaN|Infinity/);
    });

    it('renders inspirations as a mobile horizontal snap album', () => {
        const html = renderHistoryPanel([], [inspirationItem]);

        assert.match(html, /snap-x snap-mandatory/);
        assert.match(html, /w-\[min\(84vw,360px\)\]/);
        assert.match(html, /用户保存的真实灵感提示词/);
        assert.match(html, /aria-label="套用提示词：用户保存的真实灵感提示词"/);
        assert.doesNotMatch(html, /窗边的花与书/);
        assert.doesNotMatch(html, /inspiration-flowers/);
    });

    it('does not render fake inspiration actions without handlers', () => {
        const html = renderHistoryPanel([], [inspirationItem]);

        assert.match(html, /已保存的提示词/);
        assert.match(html, /套用首条提示词/);
        assert.match(html, /已保存 1 条提示词/);
        assert.doesNotMatch(html, /aria-label="收藏"/);
        assert.doesNotMatch(html, />管理</);
    });

    it('uses the full desktop side panel without placeholder activity rows', () => {
        const html = renderHistoryPanel([]);

        assert.match(html, /h-auto min-h-\[17\.5rem\]/);
        assert.match(html, /lg:max-h-\[17\.5rem\] lg:overflow-y-auto/);
        assert.match(html, /xl:flex xl:max-h-none xl:flex-1 xl:flex-col/);
        assert.doesNotMatch(html, /xl:h-auto xl:self-start/);
        assert.doesNotMatch(html, /border-dashed/);
        assert.match(html, /暂无已保存的提示词/);
        assert.doesNotMatch(html, /activity-feed/);
        assert.doesNotMatch(html, /生成动态/);
    });

    it('renders the activity timeline only after real generation activity exists', () => {
        const html = renderHistoryPanel([], [inspirationItem]);

        assert.doesNotMatch(html, /activity-feed/);
        assert.doesNotMatch(html, /role="status"/);
        assert.doesNotMatch(html, /生成动态/);
        assert.doesNotMatch(html, /点击生成后，这里会记录创作过程。/);

        const activeHtml = renderHistoryPanel(
            [],
            [inspirationItem],
            [
                {
                    id: 'generating',
                    label: '正在生成',
                    detail: '正在提交创作单。',
                    tone: 'progress'
                }
            ]
        );

        assert.match(activeHtml, /role="status"/);
        assert.match(activeHtml, /aria-live="polite"/);
        assert.match(activeHtml, /aria-atomic="true"/);
        assert.match(activeHtml, /正在生成/);
    });

    it('renders live generation activity before completed history', () => {
        const html = renderHistoryPanel(
            [historyItem],
            [inspirationItem],
            [
                {
                    id: 'generating',
                    label: '正在生成',
                    detail: '正在把当前创作单送去生成，完成后会进入最近生成。',
                    tone: 'progress'
                }
            ]
        );

        assert.match(html, /正在生成/);
        assert.match(html, /正在把当前创作单送去生成/);
        assert.match(html, /text-\[11px\] break-words mt-0 leading-4/);
        assert.match(html, /role="status"/);
        assert.match(html, /aria-live="polite"/);
        assert.match(html, /aria-atomic="true"/);
        assert.match(html, /xl:max-h-\[13rem\]/);
        assert.match(html, /xl:flex-none/);
        assert.match(html, /xl:flex xl:h-full xl:min-h-0 xl:flex-col/);
        assert.match(html, /xl:max-h-none/);
        assert.match(html, /xl:min-h-0/);
        assert.match(html, /xl:flex-1/);
        assert.match(html, /新图已入册/);
    });

    it('renders activity timeline history thumbnails with fixed dimensions', () => {
        const html = renderHistoryPanel([batchHistoryItem], [inspirationItem]);
        const thumbnails = html.match(/<img[^>]*width="28" height="28"[^>]*>/g) ?? [];

        assert.equal(thumbnails.length, 3);
        for (const thumbnail of thumbnails) {
            assert.match(thumbnail, /width="28"/);
            assert.match(thumbnail, /height="28"/);
            assert.match(thumbnail, /class="[^"]*h-full w-full object-cover/);
        }
    });

    it('keeps the activity timeline collapsed until the user opens it', () => {
        const collapsedHtml = renderHistoryPanel([batchHistoryItem], [inspirationItem]);

        assert.match(collapsedHtml, /aria-expanded="false"/);
        assert.match(collapsedHtml, /aria-controls="generation-activity-list"/);
        assert.doesNotMatch(collapsedHtml, /xl:max-h-\[13rem\]/);
        assert.match(collapsedHtml, /id="generation-activity-list"[^>]*class="[^"]*hidden/);

        const expandedHtml = renderHistoryPanel(
            [batchHistoryItem],
            [inspirationItem],
            [
                {
                    id: 'generating',
                    label: '正在生成',
                    detail: '正在提交创作单。',
                    tone: 'progress'
                }
            ]
        );

        assert.match(expandedHtml, /aria-expanded="true"/);
        assert.match(expandedHtml, /xl:max-h-\[13rem\]/);
        assert.doesNotMatch(expandedHtml, /id="generation-activity-list"[^>]*class="[^"]*hidden/);
    });

    it('announces saved completion after retained streaming preview activity', () => {
        const html = renderHistoryPanel(
            [historyItem],
            [inspirationItem],
            [
                {
                    id: 'streaming-preview',
                    label: '流式预览已更新',
                    detail: '已收到 1 张过程预览。',
                    tone: 'progress'
                },
                {
                    id: 'saved',
                    label: '图片保存完成',
                    detail: '本次结果共 1 张，已可继续编辑或下载。',
                    tone: 'success'
                }
            ]
        );
        const liveStatus = html.match(/<p role="status"[^>]*>(.*?)<\/p>/)?.[1];

        assert.equal(liveStatus, '图片保存完成 本次结果共 1 张，已可继续编辑或下载。');
    });

    it('announces changing batch progress instead of the initial generating activity', () => {
        const html = renderHistoryPanel(
            [historyItem],
            [inspirationItem],
            [
                {
                    id: 'generating',
                    label: '正在生成',
                    detail: '正在把当前创作单送去生成。',
                    tone: 'progress'
                },
                {
                    id: 'batch-progress',
                    label: '批量进度',
                    detail: '已完成 2/3 条任务。',
                    tone: 'progress'
                }
            ]
        );
        const liveStatus = html.match(/<p role="status"[^>]*>(.*?)<\/p>/)?.[1];

        assert.equal(liveStatus, '批量进度 已完成 2/3 条任务。');
    });

    it('announces a partial batch failure ahead of a saved partial result', () => {
        const html = renderHistoryPanel(
            [historyItem],
            [inspirationItem],
            [
                {
                    id: 'batch-progress',
                    label: '批量进度',
                    detail: '已完成 3/3 条任务，失败 1 条。',
                    tone: 'warning'
                },
                {
                    id: 'failed',
                    label: '生成失败',
                    detail: '一条任务失败，请检查后重试。',
                    tone: 'warning'
                },
                {
                    id: 'saved',
                    label: '图片保存完成',
                    detail: '本次结果共 2 张，已可继续编辑或下载。',
                    tone: 'success'
                }
            ]
        );
        const liveStatus = html.match(/<p role="status"[^>]*>(.*?)<\/p>/)?.[1];

        assert.equal(liveStatus, '生成失败 一条任务失败，请检查后重试。');
    });

    it('keeps generation activity visible outside the inspiration tab content', () => {
        const html = renderHistoryPanel([historyItem], [inspirationItem]);
        const tabContentIndex = html.indexOf('用户保存的真实灵感提示词');
        const activityIndex = html.indexOf('请求、预览、保存和失败会在这里轻量更新。');

        assert.ok(tabContentIndex >= 0);
        assert.ok(activityIndex > tabContentIndex);
        assert.match(html, /最近生成/);
        assert.match(html, /新图已入册/);
        assert.match(html, /text-\[11px\] leading-4 break-words/);
    });

    it('renders batch progress activity as user-facing copy', () => {
        const html = renderHistoryPanel(
            [historyItem],
            [inspirationItem],
            [
                {
                    id: 'batch-progress',
                    label: '批量进度',
                    detail: '已完成 2/3 条任务。',
                    tone: 'progress'
                }
            ]
        );

        assert.match(html, /批量进度/);
        assert.match(html, /已完成 2\/3 条任务。/);
    });
});

describe('HistoryPanel long history windowing', () => {
    const retention = {
        cleanupEnabled: false,
        permanentlySavedFilenames: new Set<string>(),
        onUpdatePermanentSave: async () => {}
    };

    function manyHistory(count: number): HistoryMetadata[] {
        return Array.from({ length: count }, (_, index) => ({
            ...historyItem,
            id: `windowed-${index}`,
            timestamp: Date.UTC(2026, 4, 31, 12, 0) + index * 1000,
            images: [{ filename: `windowed-${index}.png` }]
        }));
    }

    it('renders one window at a time instead of every stored entry', async () => {
        const view = await renderInClientDom(historyPanelNode(manyHistory(100), retention));
        try {
            const cards = view.container.querySelectorAll('button[aria-label="下载批次"]');
            // 整表渲染时 400 条会到 3.5 万 DOM 节点、首屏十几秒，所以先只给一屏。
            assert.equal(cards.length, HISTORY_INITIAL_VISIBLE_COUNT);
            const loadMore = [...view.container.querySelectorAll('button')].find((button) =>
                (button.textContent || '').includes('显示更早的')
            );
            assert.ok(loadMore, 'missing load-earlier control');
        } finally {
            await view.cleanup();
        }
    });

    it('reveals the next window when the user asks for earlier entries', async () => {
        const view = await renderInClientDom(historyPanelNode(manyHistory(100), retention));
        try {
            const loadMore = [...view.container.querySelectorAll('button')].find((button) =>
                (button.textContent || '').includes('显示更早的')
            );
            assert.ok(loadMore);
            await view.click(loadMore);
            const cards = view.container.querySelectorAll('button[aria-label="下载批次"]');
            assert.equal(cards.length, HISTORY_INITIAL_VISIBLE_COUNT + HISTORY_VISIBLE_STEP);
        } finally {
            await view.cleanup();
        }
    });

    it('hides the control once every entry is on screen', async () => {
        const view = await renderInClientDom(historyPanelNode(manyHistory(3), retention));
        try {
            const loadMore = [...view.container.querySelectorAll('button')].find((button) =>
                (button.textContent || '').includes('显示更早的')
            );
            assert.equal(loadMore, undefined);
        } finally {
            await view.cleanup();
        }
    });
});
