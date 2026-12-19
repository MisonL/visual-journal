import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

describe('page state regressions', () => {
    it('treats an SSE stream that ends without a done event as a failure', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /let receivedDoneEvent = false;/);
        assert.match(source, /if \(event\.type === 'done'\) receivedDoneEvent = true;/);
        // 缺少 done 仍然算失败，但已收到的 completed 图片要挂在错误上保留下来。
        assert.match(
            source,
            /if \(!receivedDoneEvent\) \{\s*const failure = new ApiRequestError\(t\('error\.streaming'\)\);\s*if \(streamingState\.completedImages\.length > 0\) \{\s*failure\.partialImages = \[\.\.\.streamingState\.completedImages\];/
        );
    });

    it('aborts every in-flight request and pauses the scheduler when the user cancels', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /const activeGenerationAbortControllersRef = React\.useRef<Set<AbortController>>/);
        assert.match(
            source,
            /batchPauseRequestedRef\.current = true;[\s\S]*?for \(const controller of activeGenerationAbortControllersRef\.current\)[\s\S]*?controller\.abort\(\)/
        );
        // 并行图片批次也要受取消影响，否则中止的请求结束后 worker 会继续领任务。
        assert.match(
            source,
            /const batchResults = await scheduleStreamingBatch\(jobs, \{\s*concurrency: currentStreamingBatchCapacity\.concurrency,\s*\/\/[^\n]*\n\s*shouldPause: \(\) => batchPauseRequestedRef\.current,/
        );
        assert.match(source, /activeGenerationAbortControllersRef\.current\.add\(abortController\)/);
    });

    it('keeps the locale selector available before and after entry authentication', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /import \{ LanguageSelector \} from '@\/components\/language-selector';/);
        assert.equal((source.match(/<LanguageSelector \/>/g) ?? []).length, 2);
        assert.match(
            source,
            /\{showEntryLock \? \(\s*<div[^>]*>\s*<div className='absolute top-3 right-3 flex items-center gap-2'>\s*<LanguageSelector \/>/
        );
        assert.match(source, /<WorkbenchStatusStrip[\s\S]*?<LanguageSelector \/>/);
    });

    it('keeps auxiliary image actions localized instead of rendering raw API text', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.doesNotMatch(source, /readApiErrorMessage/);
        assert.doesNotMatch(source, /statusText: response\.statusText/);
        assert.match(source, /t\('error\.fetchImage', \{ status: response\.status \}\)/);
        assert.match(source, /response\.status === 401 \? t\('error\.unauthorized'\)/);
        assert.match(source, /createErrorNotice\(t\('error\.clearHistory'\)\)/);
        assert.match(source, /function getLocalizedImageRequestError/);
        assert.match(source, /expected: expected \|\| t\('error\.unknownTargetSize'\)/);
        assert.match(source, /actual: actual \|\| t\('error\.unknownActualSize'\)/);
        assert.match(source, /t\('error\.invalidRequest'\)/);
        assert.match(source, /t\('error\.networkRequest'\)/);
        assert.match(source, /new ApiRequestError\(t\('error\.streaming'\)\)/);
        assert.match(source, /if \(error instanceof BatchPausedError\)/);
        assert.doesNotMatch(source, /new ApiRequestError\(event\.error/);
        assert.doesNotMatch(source, /result\.error \|\|/);
    });

    it('keeps the selected model inside the compatible model directory options', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /const preferredModel =\s*defaultModel && nextOptions\.includes\(defaultModel\)/);
        assert.match(
            source,
            /setGenModel\(\(current\) => \(nextOptions\.includes\(current\) \? current : preferredModel\)\)/
        );
        assert.match(
            source,
            /setEditModel\(\(current\) => \(nextOptions\.includes\(current\) \? current : preferredModel\)\)/
        );
    });

    it('does not replace an explicit model selection with the runtime default', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /genModelExplicitSelectionRef\.current/);
        assert.match(source, /editModelExplicitSelectionRef\.current/);
        assert.match(source, /if \(!genModelExplicitSelectionRef\.current\) \{[\s\S]*?setGenModel/);
        assert.match(source, /if \(!editModelExplicitSelectionRef\.current\) \{[\s\S]*?setEditModel/);
        assert.match(source, /setModel=\{handleGenModelChange\}/);
        assert.match(source, /setEditModel=\{handleEditModelChange\}/);
        assert.match(source, /onModelChange=\{mode === 'generate' \? handleGenModelChange : handleEditModelChange\}/);
    });

    it('does not re-add an incompatible runtime default after model directory resolution', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /modelDirectoryResolvedRef/);
        assert.match(source, /modelDirectoryOptionsRef\.current\.includes\(defaultModel\)/);
        assert.match(source, /modelDirectoryResolvedRef\.current = true/);
        assert.match(source, /modelDirectoryOptionsRef\.current = nextOptions/);
    });

    it('only probes channels after the page access code has been verified', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(
            source,
            /const canProbeModelDirectory = isPasswordRequiredByBackend === true && Boolean\(clientPasswordHash\);/
        );
        assert.match(
            source,
            /if \(!canProbeModelDirectory\) \{\s*return fetchModelDirectory\('\/api\/agent\/models'\);\s*\}/
        );
        assert.match(source, /\}, \[clientPasswordHash, isPasswordRequiredByBackend\]\);/);
    });

    it('passes the unified random inspiration picker and batch prompt setter into the generation form', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const generationFormBlock = source.match(/<GenerationForm([\s\S]*?)failedBatchPrompts=/)?.[1] ?? '';

        assert.ok(generationFormBlock, 'missing generation form props block');
        assert.match(generationFormBlock, /onPickRandomInspiration=\{pickRandomInspirationPrompt\}/);
        assert.match(generationFormBlock, /setBatchPromptText=\{handleBatchPromptTextChange\}/);
        assert.match(generationFormBlock, /isLoading=\{isLoading \|\| isSendingToEdit\}/);
        assert.match(generationFormBlock, /showLoadingState=\{isLoading\}/);
        assert.doesNotMatch(generationFormBlock, /setBatchPromptText=\{setGenBatchPromptText\}/);
    });

    it('gates explicit Responses controls on the current request context, not only the feature flag', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(
            source,
            /shouldAllowResponsesImageBackend\(\{\s*runtimeCapabilities,\s*hasRequestApiOverride\s*\}\)/
        );
        assert.doesNotMatch(
            source,
            /const allowResponsesImageBackend = isResponsesImageBackendRuntimeEnabled\(runtimeCapabilities \?\? \{\}\)/
        );
    });

    it('uses the runtime default backend for form ranges and rejects stale values before requests', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const generationFormBlock = source.match(/<GenerationForm\s([\s\S]*?)\n\s*\/>/)?.[1] ?? '';
        const editingFormBlock = source.match(/<EditingForm\s([\s\S]*?)\n\s*\/>/)?.[1] ?? '';

        assert.ok(generationFormBlock, 'missing generation form props block');
        assert.ok(editingFormBlock, 'missing editing form props block');
        assert.match(generationFormBlock, /defaultImageBackend=\{defaultImageBackend\}/);
        assert.match(editingFormBlock, /defaultImageBackend=\{defaultImageBackend\}/);
        assert.match(
            source,
            /const runtimeDefaultImageBackend = latestRuntimeCapabilities\?\.streaming\?\.defaultBackend;/
        );
        assert.match(source, /const runtimeBackendCompatibility = getImageBackendCompatibility\(/);
        assert.match(source, /runtimeFormData\.image_backend,\s*runtimeDefaultImageBackend/);
        assert.match(source, /if \(!runtimeBackendCompatibility\.compatible\) \{/);
        assert.match(source, /runtimeBackendCompatibility\.errors\.map\(\(error\) => error\.message\)\.join\(' '\)/);
        assert.match(source, /const runtimeCountRange = runtimeBackendCompatibility\.imageCountRange;/);
        assert.match(
            source,
            /t\('error\.imageCountOutOfRange', \{\s*min: runtimeCountRange\.min,\s*max: runtimeCountRange\.max/
        );
        assert.match(source, /const runtimePartialImagesRange = runtimeBackendCompatibility\.partialImagesRange;/);
        assert.match(
            source,
            /t\('error\.partialImagesOutOfRange', \{\s*min: runtimePartialImagesRange\.min,\s*max: runtimePartialImagesRange\.max/
        );
    });

    it('uses one edit upload validator for paste, history reuse, and the final runtime preflight', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /imageFiles: \[\.\.\.editImageFiles, file\],\s*maskFile: editGeneratedMaskFile/);
        assert.match(source, /imageFiles: \[newFile\],\s*upstreamProfile: activeUpstreamProfile/);
        assert.match(
            source,
            /const editFormData = runtimeFormData as EditingFormData;[\s\S]*?maskFile: editFormData\.maskFile,[\s\S]*?upstreamProfile: runtimeUpstreamProfile/
        );
        assert.match(source, /formatEditSourceValidationFailure\(validationFailure, t\)/);
    });

    it('loads permanent filenames only when filesystem cleanup is enabled and forwards batch actions to HistoryPanel', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /webuiImageCleanup\?\.enabled/);
        assert.match(source, /fetch\('\/api\/image-retention'/);
        assert.match(source, /onUpdatePermanentSave=/);
        assert.match(source, /const storageModeUsed = item\.storageModeUsed \?\? 'fs';/);
        assert.match(source, /webui-image-retention:\$\{isPasswordRequiredByBackend \? 'authenticated' : 'public'\}/);
        assert.doesNotMatch(source, /filesystemRetentionScopeKey/);
        assert.match(source, /resultItem\.fileDeleted === true/);
        assert.match(source, /resultItem\.fileAbsent === true/);
        assert.match(
            source,
            /mergeWebuiImageRetentionResults\(\s*current\.filenames,\s*'release',\s*deletionResults\s*\)/
        );
        assert.match(
            source,
            /if \(deletionResults\.some\(\(resultItem\) => !resultItem\.success\)\) \{\s*setError\(createErrorNotice\(t\('error\.deletePartial'\)\)\);\s*\}/
        );
        assert.doesNotMatch(
            source,
            /if \(deletionResults\.some\(\(resultItem\) => !resultItem\.success\)\) \{\s*throw new Error/
        );
    });

    it('treats request-level API key as an override while rejecting base URL-only settings', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const runtimeStatusCall = source.match(/resolveRuntimeHealthStatus\(\{([\s\S]*?)\n\s*\}\)/)?.[1] ?? '';

        assert.match(source, /const hasRequestApiKey = apiSettings\.apiKey\.trim\(\)\.length > 0;/);
        assert.match(source, /const hasRequestApiOverride = hasRequestApiKey;/);
        assert.match(runtimeStatusCall, /hasRequestApiOverride/);
        assert.match(runtimeStatusCall, /imageBackend: activeWorkbenchBackend/);
        assert.match(
            source,
            /if \(settings\.baseUrl && !settings\.apiKey\) \{\s*throw new Error\(t\('api\.urlPairRequired'\)\);\s*\}/
        );
        assert.match(source, /if \(apiSettings\.baseUrl && apiSettings\.apiKey\) \{/);
        assert.doesNotMatch(source, /hasPairedRequestApiOverride/);
    });

    it('cleans stale local request API overrides that only persisted a base URL', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 规范化逻辑已抽到 src/lib/workbench-preferences.ts（有独立单测覆盖）；
        // 这里只断言页面的调用与回写路径保持原状。
        assert.match(source, /import \{[^}]*readStoredApiSettings[^}]*\} from '@\/lib\/workbench-preferences';/);
        assert.match(source, /const storedApiSettings = readStoredApiSettings\(\);/);
        assert.match(
            source,
            /if \(storedApiSettings\.shouldRemove\) \{\s*window\.localStorage\.removeItem\(API_SETTINGS_LOCAL_STORAGE_KEY\);\s*\}/
        );
        assert.match(
            source,
            /else if \(storedApiSettings\.shouldPersist\) \{\s*window\.localStorage\.setItem\(API_SETTINGS_LOCAL_STORAGE_KEY, JSON\.stringify\(storedApiSettings\.settings\)\);\s*\}/
        );
    });

    it('keeps the API settings dialog mounted so focus can return after closing', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const dialogSource = await readFile(new URL('../components/api-settings-dialog.tsx', import.meta.url), 'utf8');

        assert.match(source, /<ApiSettingsDialog\s+isOpen=\{isApiSettingsDialogOpen\}/);
        assert.doesNotMatch(source, /\{isApiSettingsDialogOpen \? \(\s*<ApiSettingsDialog/);
        assert.match(source, /apiSettingsDialogTriggerRef = React\.useRef<HTMLButtonElement \| null>\(null\)/);
        assert.match(source, /apiSettingsDialogTriggerRef\.current = event\.currentTarget/);
        assert.match(source, /getApiSettingsDialogFocusTarget/);
        assert.match(source, /data-api-settings-trigger/);
        assert.match(source, /getReturnFocusTarget=\{getApiSettingsDialogFocusTarget\}/);
        assert.match(dialogSource, /onCloseAutoFocus=\{\(event\) => \{\s*event\.preventDefault\(\);/);
        assert.match(dialogSource, /getReturnFocusTarget\(\)\?\.focus\(\)/);
    });

    it('shows the current form route in the status strip instead of inferring from server capability modes', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /const activeWorkbenchBackend = usesEditControls \? editImageBackend : genImageBackend;/);
        assert.match(source, /const activeRouteLabel = getWorkbenchRouteLabel\(activeWorkbenchBackend, t\);/);
        assert.match(source, /routeLabel=\{activeRouteLabel\}/);
        assert.doesNotMatch(source, /const activeRequestModeLabel = React\.useMemo/);
    });

    it('labels the selected output count as requested images instead of tasks', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(
            source,
            /const activeRequestedImageCount =\s*mode === 'generate' && workbenchMode === 'batch'\s*\? activeBatchPrompts\.length\s*:\s*mode === 'generate'\s*\? genN\[0\]\s*:\s*editN\[0\];/
        );
        assert.match(
            source,
            /const activeRequestSummaryLabel =[\s\S]*?t\('workbench\.requestSummary', \{ count: activeRequestedImageCount \}\)[\s\S]*?t\('workbench\.requestSummaryEmpty'\)/
        );
        assert.match(source, /requestSummaryLabel=\{activeRequestSummaryLabel\}/);
        assert.doesNotMatch(source, /workbench\.taskSummary/);
    });

    it('keeps mobile actions fixed normally and scrollable in short creation drawers', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const generationFormSource = await readFile(
            new URL('../components/generation-form.tsx', import.meta.url),
            'utf8'
        );
        const editingFormSource = await readFile(new URL('../components/editing-form.tsx', import.meta.url), 'utf8');
        const styles = await readFile(new URL('./globals.css', import.meta.url), 'utf8');

        // 底栏实际内容约 84px（把手 12 + 间距 8 + 按钮 44 + 内边距 20）。
        // 原来的 8.5rem(136px) 多出 40px 空白，把手机首屏的相册标签一起盖住，
        // 所以按内容收紧到 6rem(96px)。这是有意改的布局数值。
        assert.match(source, /\[--mobile-action-dock-height:6rem\]/);
        assert.match(source, /pb-\[calc\(var\(--mobile-action-dock-height\)\+env\(safe-area-inset-bottom\)\)\]/);
        assert.match(
            source,
            /fixed inset-x-0 top-4 bottom-\[var\(--keyboard-inset,0px\)\] z-50 flex min-h-0 flex-col overflow-hidden/
        );
        assert.match(source, /lg:overflow-visible/);
        assert.match(source, /pb-\[calc\(1rem\+env\(safe-area-inset-bottom\)\)\]/);
        assert.doesNotMatch(
            source,
            /bottom-\[calc\(var\(--mobile-action-dock-height\)\+env\(safe-area-inset-bottom\)\)\]/
        );
        assert.doesNotMatch(source, /scroll-pb-4/);
        assert.doesNotMatch(source, /overflow-y-auto rounded-t-lg border-t/);
        assert.match(source, /min-h-\[var\(--mobile-action-dock-height\)\]/);
        assert.match(
            source,
            /\{!isMobileCreationDrawerOpen && \(\s*<div className='bg-background border-border fixed right-0 bottom-\[var\(--keyboard-inset,0px\)\] left-0 z-40/
        );
        assert.match(source, /mobile-drawer-form-slot flex min-h-0 w-full flex-1 flex-col lg:h-full/);
        assert.match(source, /mobile-drawer-form-slot/);
        assert.match(source, /mobile-creation-sheet-handle/);
        assert.match(source, /aria-label=\{t\('ux\.closeCreationSheet'\)\}/);
        assert.match(source, /aria-label=\{t\('ux\.closeCreationSheetButton'\)\}/);
        for (const formSource of [generationFormSource, editingFormSource]) {
            assert.match(formSource, /mobile-drawer-form-card/);
            assert.match(formSource, /mobile-drawer-form-frame/);
            assert.match(formSource, /mobile-drawer-form-content/);
        }
        assert.match(styles, /@media \(max-width: 1023px\) and \(max-height: 480px\)/);
        assert.match(styles, /#mobile-creation-sheet\s*\{[\s\S]*?overflow-y: auto;/);
        assert.match(
            styles,
            /#mobile-creation-sheet \.mobile-creation-sheet-handle\s*\{[\s\S]*?background: var\(--card\);/
        );
        assert.match(styles, /\.mobile-drawer-form-content\s*\{[\s\S]*?overflow: visible;/);
        // 手机端交给系统滚动提示，避免自定义 8px 滚动条浮在卡片外侧。
        assert.match(
            styles,
            /@media \(max-width: 1023px\) \{[\s\S]*?\.literary-scrollbar::-webkit-scrollbar \{\s*display: none;/
        );
    });

    it('moves keyboard mode focus into the newly active non-inert form', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /pendingWorkbenchModeFocusRef = React\.useRef<WorkbenchMode \| null>\(null\)/);
        assert.match(source, /pendingWorkbenchModeFocusRef\.current = nextMode/);
        assert.match(source, /document\.querySelectorAll<HTMLButtonElement>\('\[data-workbench-mode\]'\)/);
        assert.match(source, /candidate\.getClientRects\(\)\.length > 0/);
        assert.match(source, /!candidate\.closest\('\[aria-hidden="true"\], \[inert\]'\)/);
        assert.match(source, /if \(tab\) \{\s*tab\.focus\(\);/);
    });

    it('keeps mobile Escape handling singular and avoids submission focus recovery on desktop resize', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const drawerKeyDownBlock =
            source.match(
                /const handleMobileCreationDrawerKeyDown = React\.useCallback\(([\s\S]*?)\n\s*\);\n\n\s*React\.useEffect\(\(\) => \{\n\s*if \(!isMobileCreationDrawerOpen \|\| typeof document === 'undefined'\) return;/
            )?.[1] ?? '';

        assert.ok(drawerKeyDownBlock, 'missing mobile creation drawer keyboard handler');
        assert.match(drawerKeyDownBlock, /if \(event\.key !== 'Tab'\) return;/);
        assert.doesNotMatch(drawerKeyDownBlock, /event\.key === 'Escape'/);
        assert.match(source, /const closeDrawerOnEscape = \(event: KeyboardEvent\) =>/);
        assert.match(
            source,
            /const closeMobileCreationDrawerAfterSubmit = React\.useCallback\(\(\) => \{\s*if \(!isMobileCreationDrawerOpen\) \{\s*mobileCreationDrawerFocusTargetRef\.current = null;\s*blurActiveMobileTrigger\(\);\s*outputPanelRef\.current\?\.focus\(\);\s*return;/
        );
        assert.match(
            source,
            /if \(desktopMediaQuery\.matches\) \{\s*mobileCreationDrawerFocusTargetRef\.current = null;\s*setIsMobileCreationDrawerOpen\(false\);/
        );
        assert.doesNotMatch(source, /if \(desktopMediaQuery\.matches\) \{\s*closeMobileCreationDrawerAfterSubmit\(\);/);
    });

    it('keeps the mobile drawer backdrop presentational while preserving pointer dismissal', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const styles = await readFile(new URL('./globals.css', import.meta.url), 'utf8');

        assert.match(source, /\{isMobileCreationDrawerOpen && \(\s*<div\s+aria-hidden='true'/);
        assert.match(
            source,
            /className='bg-foreground\/25 fixed inset-0 z-40 lg:hidden'\s*onClick=\{closeMobileCreationDrawer\}/
        );
        assert.doesNotMatch(source, /<button\s+type='button'\s+aria-hidden='true'\s+tabIndex=\{-1\}/);
        assert.doesNotMatch(styles, /\.workbench-shell\s*\{[\s\S]*?isolation\s*:/);
    });

    it('keeps focus inside the mobile drawer and its portalled controls', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /const mobileCreationDrawerPortalSelector =/);
        assert.match(source, /\[data-slot="select-content"\]/);
        assert.match(source, /const keepFocusInMobileCreationDrawer = \(event: FocusEvent\) =>/);
        assert.match(source, /mobileCreationDrawer\.contains\(target\)/);
        assert.match(source, /target\.closest\(mobileCreationDrawerPortalSelector\)/);
        assert.match(source, /document\.addEventListener\('focusin', keepFocusInMobileCreationDrawer\)/);
        assert.match(source, /document\.removeEventListener\('focusin', keepFocusInMobileCreationDrawer\)/);
    });

    it('passes shared inspiration actions into both generation and editing forms', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const generationFormBlock = source.match(/<GenerationForm([\s\S]*?)failedBatchPrompts=/)?.[1] ?? '';
        const editingFormBlock = source.match(/<EditingForm([\s\S]*?)editModel=/)?.[1] ?? '';

        assert.ok(generationFormBlock, 'missing generation form props block');
        assert.ok(editingFormBlock, 'missing editing form props block');
        for (const formBlock of [generationFormBlock, editingFormBlock]) {
            assert.match(formBlock, /onSaveInspiration=\{handleSaveInspiration\}/);
            assert.match(formBlock, /canApplyRandomInspiration=\{hasRandomInspirationPrompt\}/);
            assert.match(formBlock, /onPickRandomInspiration=\{pickRandomInspirationPrompt\}/);
        }
        assert.match(generationFormBlock, /isActive=\{mode === 'generate'\}/);
        assert.match(editingFormBlock, /isActive=\{mode === 'edit'\}/);
        assert.match(editingFormBlock, /showLoadingState=\{isLoading\}/);
        assert.doesNotMatch(source, /handleMobileSaveInspiration/);
        assert.doesNotMatch(source, /handleMobileRandomInspiration/);
        assert.match(source, /mobileCreationDrawerTriggerRef/);
        assert.match(source, /ref=\{mobileCreationDrawerTriggerRef\}/);
        assert.match(
            source,
            /document\.querySelector<HTMLButtonElement>\('\[aria-controls="mobile-creation-sheet"\]'\)/
        );
        assert.match(source, /trigger\?\.focus\(\)/);
        assert.match(source, /mobileCreationDrawerFocusTargetRef\.current = 'trigger'/);
        assert.match(source, /mobileCreationDrawerFocusTargetRef\.current = 'output'/);
        assert.match(source, /closeMobileCreationDrawerAfterSubmit\(\)/);
        assert.match(source, /if \(!isMobileCreationDrawerOpen\) return;/);
        assert.match(source, /event\.key !== 'Escape'/);
        assert.match(source, /document\.addEventListener\('keydown', closeDrawerOnEscape\)/);
        assert.match(source, /\[data-slot="select-content"\], \[role="listbox"\], \[role="menu"\]/);
        assert.match(source, /window\.addEventListener\('resize', closeDrawerOnDesktop\)/);
        assert.match(source, /event\.key !== 'Tab'/);
        assert.match(source, /!element\.closest\('\[aria-hidden="true"\], \[inert\]'\)/);
        assert.match(source, /a\[href\], button:not\(\[disabled\]\).*\[contenteditable="true"\]/);
        assert.match(source, /aria-hidden=\{mode !== 'generate'\}/);
        assert.match(source, /aria-hidden=\{mode !== 'edit'\}/);
        assert.match(source, /inert=\{mode !== 'generate'\}/);
        assert.match(source, /inert=\{mode !== 'edit'\}/);
        assert.match(source, /sendingToEditRef\.current/);
        assert.match(source, /role=\{isMobileCreationDrawerOpen \? 'dialog' : undefined\}/);
        assert.match(source, /aria-modal=\{isMobileCreationDrawerOpen \? true : undefined\}/);
    });

    it('keeps mobile generation announcements outside inert workbench regions', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const announcerIndex = source.indexOf('data-mobile-generation-activity-announcer');
        const inertCanvasIndex = source.indexOf('aria-hidden={isMobileCreationDrawerOpen}', announcerIndex);

        assert.ok(announcerIndex > 0, 'missing mobile generation activity announcer');
        assert.ok(inertCanvasIndex > announcerIndex, 'mobile announcer must precede inert workbench regions');
        assert.match(
            source.slice(announcerIndex, inertCanvasIndex),
            /role='status'[\s\S]*aria-live='polite'[\s\S]*aria-atomic='true'/
        );
    });

    it('clears previous generation activity only after synchronous send-to-edit guards', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const sendToEditBlock = source.match(/const handleSendToEdit = async \(([\s\S]*?)\n\s*try \{/)?.[1] ?? '';
        const alreadyExistsIndex = sendToEditBlock.indexOf('const alreadyExists');
        const imageLimitIndex = sendToEditBlock.indexOf('hasReachedEditSourceImageLimit');
        const activityResetIndex = sendToEditBlock.indexOf('setCompletedGenerationCount(null)');

        assert.ok(sendToEditBlock, 'missing send-to-edit setup block');
        assert.ok(alreadyExistsIndex >= 0, 'missing existing image guard');
        assert.ok(imageLimitIndex > alreadyExistsIndex, 'missing edit image limit guard');
        assert.ok(activityResetIndex > imageLimitIndex, 'generation activity must survive synchronous no-op exits');
        assert.match(
            sendToEditBlock.slice(activityResetIndex),
            /setCompletedGenerationCount\(null\);\s*setStreamingPreviewImages\(new Map\(\)\);\s*setBatchProgress\(null\);\s*setIsSendingToEdit\(true\);/
        );
    });

    it('blocks send-to-edit while a generation request is active', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /if \(isLoading \|\| sendingToEditRef\.current\) return false;/);
        assert.match(source, /<HistoryPanel[\s\S]*?isSendingToEdit=\{isLoading \|\| isSendingToEdit\}/);
    });

    it('prevents narrow mobile layouts from creating horizontal overflow', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /min-h-screen overflow-x-hidden/);
        assert.match(source, /w-full max-w-\[1880px\] min-w-0/);
        assert.match(source, /flex min-w-0 flex-wrap items-center gap-2/);
        assert.match(source, /order-1 flex min-h-\[380px\] min-w-0/);
        assert.match(source, /order-3 min-h-\[17\.5rem\] min-w-0/);
    });

    it('lets keyboard users skip the workbench header', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /href='#workbench-content'/);
        assert.match(source, /focus:not-sr-only/);
        assert.match(source, /id='workbench-content'/);
        assert.match(source, /tabIndex=\{-1\}/);
        assert.match(source, /focus:outline-none/);
        assert.match(source, /t\('app\.skipToMainContent'\)/);
    });

    it('keeps the mobile title readable instead of truncating the brand', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        assert.match(source, /flex-1 flex-wrap items-baseline gap-x-3 gap-y-1/);
        assert.match(source, /editorial-title shrink-0 text-2xl/);
        assert.match(source, /text-muted-foreground min-w-0 text-sm/);
        assert.match(source, /flex h-11 w-11 items-center justify-center[^']*lg:h-9 lg:w-9/);
        assert.doesNotMatch(source, /editorial-title truncate text-2xl/);
    });

    it('uses a neutral preview surface without paper decoration', async () => {
        const source = await readFile(new URL('./globals.css', import.meta.url), 'utf8');

        assert.match(source, /\.photo-paper \{\s*min-width: 0;/);
        assert.match(source, /\.photo-paper::before \{\s*content: none;/);
        assert.match(source, /\.preview-gallery-board \{\s*background: var\(--workspace-canvas\);/);
        assert.match(source, /\.preview-gallery-board::before \{\s*content: none;/);
        assert.doesNotMatch(source, /repeating-linear-gradient/);
    });

    it('uses the desktop workspace for an empty preview while keeping compact narrow layouts', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const styles = await readFile(new URL('./globals.css', import.meta.url), 'utf8');

        assert.match(source, /const shouldExpandOutputStage =/);
        assert.match(source, /Boolean\(latestImageBatch\)/);
        assert.match(source, /Boolean\(outputFailureMessage\)/);
        assert.match(source, /mode === 'edit' && editSourceImagePreviewUrls\.some\(\(url\) => url\.length > 0\)/);
        assert.match(source, /xl:h-dvh/);
        assert.match(source, /lg:pb-0/);
        // 底部操作条在 lg 就隐藏，占位也必须在 lg 撤掉，否则 1024–1279px 白吃一段高度。
        assert.match(source, /min-h-\[var\(--mobile-action-dock-height\)\][^\n]*lg:hidden/);
        assert.match(source, /xl:h-full xl:min-h-0/);
        assert.match(source, /className='workbench-layout grid min-h-0 flex-1 grid-cols-1 gap-4/);
        assert.match(source, /workbench-history-column order-3 min-h-\[17\.5rem\] min-w-0 lg:col-span-2/);
        assert.match(source, /workbench-history-column--contained/);
        assert.doesNotMatch(source, /min-\[1160px\]/);
        assert.match(
            styles,
            /@media \(min-width: 1160px\) \{[\s\S]*?\.workbench-layout \{[\s\S]*?grid-template-columns: minmax\(320px, 340px\) minmax\(0, 1fr\) minmax\(248px, 272px\);/
        );
        assert.match(
            styles,
            /@media \(min-width: 1280px\) \{[\s\S]*?grid-template-columns: minmax\(320px, 360px\) minmax\(0, 1fr\) minmax\(280px, 320px\);/
        );
        assert.match(
            styles,
            /@media \(min-width: 1536px\) \{[\s\S]*?grid-template-columns: minmax\(380px, 424px\) minmax\(780px, 1fr\) minmax\(272px, 304px\);/
        );
        assert.doesNotMatch(source, /xl:flex-none xl:items-start/);
        assert.match(source, /order-1 flex min-h-\[380px\][^']*xl:min-h-0/);
        assert.match(source, /<div className='min-h-0 shrink-0 xl:flex-1'>\s*<ImageOutput/);
        assert.doesNotMatch(source, /shouldExpandOutputStage \? 'min-h-0 flex-1' : 'min-h-0 shrink-0'/);
        assert.doesNotMatch(source, /xl:min-h-\[34rem\]/);
    });

    it('keeps a generated image visible when IndexedDB is full', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 存储满了不该让整批生成看起来像失败：图已经生成且计费过，
        // 至少要留在当前页面，并明确提示刷新会丢。
        assert.match(
            source,
            /try \{\s*const db = await loadImageDb\(\);\s*markImageWriteActivity\(\);\s*await db\.images\.put\(\{ filename: img\.filename, blob \}\);/
        );
        assert.match(source, /if \(!isIndexedDbQuotaError\(storageError\)\) throw storageError;/);
        assert.match(source, /setError\(createErrorNotice\(t\('error\.storageFull'\)\)\)/);
        assert.match(source, /function isIndexedDbQuotaError\(error: unknown\): boolean/);
        assert.match(source, /code === 22/);
    });

    it('reclaims IndexedDB images that history no longer references', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 历史被字节预算裁剪后，图片还留在 IndexedDB 里占配额，
        // 最后会变成「本地存储已满」。裁剪后要顺手回收。
        assert.match(source, /async function pruneOrphanedIndexedDbImages\(/);
        assert.match(source, /await db\.images\.bulkDelete\(orphans\);/);
        // 回收只在写成功之后做，条件收在成功分支里。
        assert.match(
            source,
            /effectiveStorageModeClient === 'indexeddb' &&\s*!isLoading &&\s*!isOtherTabGenerating\(\)/
        );
        // 历史已经在内存里了，直接按条目算引用；用合并后的落盘结果，避免把
        // 别的标签页刚写的条目当孤儿删掉。
        assert.match(
            source,
            /void pruneOrphanedIndexedDbImages\(\s*merged,\s*blobUrlCacheRef\.current,\s*thumbnailUrlCacheRef\.current,[\s\S]{0,120}?\);/
        );
        // 生成过程中不能清理：刚写入的图还没进历史。
        assert.match(source, /\}, \[history, isLoading,/);
    });

    it('does not reclaim images another tab is still persisting', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf-8');

        // 生成标记在 handleApiCall 的 finally 就撤销了，历史要等副作用写盘：
        // 中间这段窗口里另一个标签页回收，会把刚付费的图删掉。写图时另打短时效标记。
        assert.match(source, /const IMAGE_WRITE_ACTIVITY_KEY = 'openaiImageLastWriteAt\.';/);
        assert.match(source, /markImageWriteActivity\(\);\s*await db\.images\.put\(/);
        // 真正删除前要复查一次标记（读历史、读主键都是异步的）。
        const pruneBody = source.slice(
            source.indexOf('async function pruneOrphanedIndexedDbImages('),
            source.indexOf('function markGenerationActivity(')
        );
        assert.match(pruneBody, /if \(hasRecentImageWrite\(\)\) \{\s*scheduleDeferredOrphanPrune\(/);
        assert.ok(
            pruneBody.indexOf('if (hasRecentImageWrite()) {') <
                pruneBody.indexOf('await db.images.bulkDelete(orphans);'),
            '复查要在删除之前'
        );
        // 跳过之后要排延迟重试，否则孤儿图片永远等不到回收；重试按落盘历史重算引用。
        assert.match(source, /function scheduleDeferredOrphanPrune\(/);
        assert.match(
            source,
            /const latest = await readStoredHistory\(\);\s*const pruned = await pruneOrphanedIndexedDbImages\(\s*latest,/
        );
        // 标记 key 过期清理：删除前要复查原值，否则会抹掉别的标签页刚刷新的信号。
        assert.match(source, /const current = localStorage\.getItem\(key\);\s*if \(current !== raw\) \{/);
        // 历史写盘失败过就不能回收：那些条目还在内存里，用户看得见。
        assert.match(source, /\(\) => !historyPersistFailedRef\.current/);
        // 延迟重试失败/别的标签页在生成/回收门关闭时都要再排一次，不能只试一次就放弃。
        assert.match(source, /if \(isOtherTabGenerating\(\)\) \{\s*retry\(\);/);
        assert.match(source, /if \(!canPrune\(\)\) \{\s*retry\(\);/);
        assert.match(source, /const ORPHAN_PRUNE_MAX_RETRIES = 10;/);
        // 别的标签页有未落盘历史时整轮跳过回收，并登记/撤销自己的未落盘标记。
        assert.match(source, /const otherTabPending = hasOtherTabUnpersistedHistory\(\);/);
        assert.match(source, /const UNSAVED_HISTORY_KEY = 'openaiImageUnsavedHistory\.';/);
        // 标记的时序：写盘前挂上、成功后撤掉，失败时保持挂起。
        const saveEffect = source.slice(
            source.indexOf('const { merged } = await saveMergedHistory('),
            source.indexOf("console.error('保存历史记录到 IndexedDB 失败：', e);")
        );
        assert.match(saveEffect, /syncUnpersistedMarker\(\);/);
        const markBeforeSave = source.slice(
            source.indexOf('markHistoryUnpersisted(true);'),
            source.indexOf('const { merged } = await saveMergedHistory(')
        );
        assert.ok(markBeforeSave.length < 400, '未落盘标记要在写盘之前挂上');
        const failBranch = source.slice(source.indexOf("console.error('保存历史记录到 IndexedDB 失败：', e);"));
        assert.match(failBranch, /latestSaveFailed = true;/);
        // 未落盘标记由状态机决定：在途保存计数不为零或最新一次写盘失败；早到的旧写盘结果不改变状态。
        assert.match(source, /const revision = \(historySaveRevision \+= 1\);/);
        assert.match(source, /pendingHistorySaves \+= 1;/);
        assert.match(source, /const shouldBeActive = pendingHistorySaves > 0 \|\| latestSaveFailed;/);
        assert.match(saveEffect, /if \(revision === historySaveRevision\) \{\s*latestSaveFailed = false;/);
        assert.match(saveEffect, /syncUnpersistedMarker\(\);/);
        assert.match(failBranch, /revision === historySaveRevision && !componentUnmountedRef\.current/);
        assert.match(failBranch, /latestSaveFailed = true;/);
        assert.match(failBranch, /syncUnpersistedMarker\(\);/);
        // 卸载时还有写盘在途：先停续期、保留标记，等在途保存收尾再撤。
        const unmountBody = source.slice(
            source.indexOf('componentUnmountedRef.current = true;'),
            source.indexOf('markGenerationActivity(false);') + 500
        );
        assert.match(unmountBody, /if \(pendingHistorySaves === 0\) \{\s*markHistoryUnpersisted\(false\);/);
        assert.match(unmountBody, /stopUnsavedHistoryRefresh\(\);/);
        // 复查发现标记被别的标签页续期时，要按「未落盘」处理而不是按过期删掉。
        const unsavedCheckBody = source.slice(
            source.indexOf('function hasOtherTabUnpersistedHistory('),
            source.indexOf('function hasRecentImageWrite(')
        );
        assert.match(unsavedCheckBody, /const currentAt = Number\(current\);/);
        assert.match(unsavedCheckBody, /pending = true;/);
        // 写不动活动标记（配额满）时不能按孤儿删图；探测值要和真实标记一样大。
        assert.match(source, /if \(!activityMarkersWritable\(\)\) \{/);
        assert.match(source, /localStorage\.setItem\(probeKey, String\(Date\.now\(\)\)\);/);
        // 广播同步走 mergeRemoteHistorySnapshot：同 id 以库为准、保留本页独有未落盘条目、
        // 本页删掉的不复活；knownIds 在合并之后才更新为库里已有 id。
        const syncHandler = source.slice(
            source.indexOf('channel.onmessage = () => {'),
            source.indexOf('return () => channel.close();')
        );
        assert.match(syncHandler, /const localBeforeRead = historyRef\.current;/);
        assert.match(syncHandler, /const knownSnapshot = new Set\(historyKnownIdsRef\.current\);/);
        assert.match(
            syncHandler,
            /const merged = mergeRemoteHistorySnapshot\(\s*historyRef\.current,\s*nextHistory,\s*knownSnapshot,\s*tombstones\s*\);/
        );
        const mergeIndex = syncHandler.indexOf('const merged = mergeRemoteHistorySnapshot(');
        const setKnownIndex = syncHandler.indexOf('historyKnownIdsRef.current = new Set(');
        assert.ok(mergeIndex >= 0 && mergeIndex < setKnownIndex, 'knownIds 必须在合并之后更新');
        // 写盘成功后按内容比较合并结果：只看长度会漏掉「换掉条目但总数不变」，
        // 界面留着已不存在的条目，随后广播合并会把它当成本页删的写回库里。
        assert.match(source, /if \(mergedPayload !== payload\) \{/);
        assert.doesNotMatch(source, /if \(merged\.length !== history\.length\) \{/);
        // 广播把本页未落盘的条目清掉时，写盘失败状态要复位，标记不再无限续期；
        // 远端清空把本页条目全清掉时同样要复位。
        assert.match(
            syncHandler,
            /if \(!stillPending && \(pendingLocalIds\.size > 0 \|\| remoteClearedEverything\)\) \{/
        );
        assert.match(syncHandler, /latestSaveFailed = false;/);
        assert.match(syncHandler, /syncUnpersistedMarker\(\);/);
        // 广播同步按序列号只认更新的读库结果：旧消息的结果后到不会覆盖新快照；
        // 最新那次读库失败时，稍早读到的那次仍要能补上。
        assert.match(source, /const seq = \(historySyncSeqRef\.current \+= 1\);/);
        assert.match(source, /if \(seq <= historySyncAppliedSeqRef\.current\) \{/);
        assert.match(source, /historySyncAppliedSeqRef\.current = seq;/);
        // 读库期间历史写盘失败时也要排延迟重试，否则这批孤儿没人回收。
        assert.match(
            source,
            /if \(!canPrune\(\)\) \{[\s\S]{0,300}?scheduleDeferredOrphanPrune\(blobUrlCache, thumbnailUrlCache, canPrune, attempt \+ 1\);/
        );
        // 缩略图先删再删主图：缩略图删除失败要能重试，不能吞掉。
        assert.match(source, /await db\.thumbnails\.bulkDelete\(orphans\);\s*await db\.images\.bulkDelete\(orphans\);/);
        assert.doesNotMatch(source, /db\.thumbnails\.bulkDelete\(orphans\)\.catch\(\(\) => \{\}\)/);
        // 孤儿回收失败也要排延迟重试；页面卸载后不再重新排队。
        assert.match(
            source,
            /scheduleDeferredOrphanPrune\(blobUrlCache, thumbnailUrlCache, canPrune, attempt \+ 1\);\s*return false;\s*\}\s*\}/
        );
        // 卸载后不排队：排队入口和重试入口都要挡（两处）。
        assert.equal((source.match(/if \(orphanPruneSuspended\) return;/g) || []).length, 2);
        assert.match(source, /orphanPruneSuspended = true;/);
        // 过期写盘结果不能更新界面与已知 id，但落库了要广播出去。
        assert.match(source, /staleChannel\.postMessage\(\{ type: 'history-changed' \}\);/);
        // 过期写盘结果不能更新界面与已知 id：更新的那次写盘才代表当前状态。
        assert.match(source, /if \(revision !== historySaveRevision\) \{[\s\S]{0,600}?return;/);
        // 清空成功要把之前的写盘失败状态一起清掉，否则未落盘标记会一直续期。
        const clearStart = source.indexOf(
            'historyKnownIdsRef.current = new Set(',
            source.indexOf('清空期间新写入的图保留')
        );
        const clearBody = source.slice(
            clearStart,
            source.indexOf("historySyncRef.current = { payload: remainingPayload, source: 'local' };")
        );
        assert.match(clearBody, /latestSaveFailed = false;/);
        assert.match(clearBody, /historyPersistFailedRef\.current = false;/);
        assert.match(clearBody, /syncUnpersistedMarker\(\);/);
        // 延迟回收排队要沿用并递增代次，并在上限后停止排队；卸载时清掉定时器。
        const pruneFn = source.slice(
            source.indexOf('async function pruneOrphanedIndexedDbImages('),
            source.indexOf('let orphanPruneRetryTimer')
        );
        assert.match(pruneFn, /canPrune: \(\) => boolean = \(\) => true,\n    attempt = 1/);
        assert.equal(
            (
                pruneFn.match(
                    /scheduleDeferredOrphanPrune\(blobUrlCache, thumbnailUrlCache, canPrune, attempt \+ 1\);/g
                ) || []
            ).length,
            5
        );
        const scheduler = source.slice(
            source.indexOf('function scheduleDeferredOrphanPrune('),
            source.indexOf('function isOtherTabGenerating(') >= 0
                ? source.indexOf('function isOtherTabGenerating(')
                : source.length
        );
        assert.match(scheduler, /if \(attempt > ORPHAN_PRUNE_MAX_RETRIES\) return;/);
        assert.match(scheduler, /canPrune,\n                    attempt/);
        assert.match(unmountBody, /window\.clearTimeout\(orphanPruneRetryTimer\);/);
        // 因别的标签页未落盘而跳过回收时，也要排延迟重试。
        const pendingSkipBody = source.slice(
            source.indexOf('if (!activityMarkersWritable()) {'),
            source.indexOf('const db = await loadImageDb();')
        );
        assert.match(
            pendingSkipBody,
            /if \(otherTabPending === null \|\| otherTabPending\) \{[\s\S]{0,200}scheduleDeferredOrphanPrune\(/
        );
        // 墓碑必须让后端在事务内现读，不能先在事务外读一份旧快照传进去。
        assert.doesNotMatch(source, /mergeWithKnown\(entries, knownIds, readHistoryTombstones\(\)\)/);
        assert.match(source, /const merged = await backend\.mergeWithKnown\(entries, knownIds\);/);
        // 卸载后不再创建 objectURL：清理回调已经跑完，这条 URL 不会有人撤销。
        const materializeBody = source.slice(
            source.indexOf('const materializeImages = React.useCallback('),
            source.indexOf('const fsImages = images')
        );
        assert.match(materializeBody, /if \(componentUnmountedRef\.current\) \{/);
        // 删标记 key 的 localStorage 访问要单独 catch，不能因为 SecurityError 打断后续清理。
        assert.match(
            source,
            /componentUnmountedRef\.current = true;[\s\S]{0,200}?try \{\s*localStorage\.removeItem\(imageWriteActivityKey\(GENERATION_ACTIVITY_TAB_ID\)\);\s*\} catch \{/
        );
    });

    it('syncs history across tabs instead of overwriting it with a stale copy', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 第二个标签页拿着旧快照保存会抹掉第一个标签页刚生成的记录。
        // IndexedDB 不会触发 storage 事件，跨标签页改用 BroadcastChannel 通知。
        assert.match(source, /new BroadcastChannel\(HISTORY_SYNC_CHANNEL\)/);
        assert.match(source, /channel\.onmessage = \(\) => \{/);
        // 保存和「清空历史」都要通知别的标签页，少一处就会留旧数据。
        assert.equal(
            (source.match(/channel\.postMessage\(\{ type: 'history-changed' \}\)/g) || []).length,
            2,
            '保存和清空各广播一次'
        );
        // 收到对方的消息要重新读一遍库，而不是拿本地的旧快照去覆盖。
        assert.match(source, /const nextHistory = await readStoredHistory\(\);/);
        // 回写要幂等：内容没变就不落盘也不广播，否则两个标签页会互相打成死循环。
        assert.match(source, /if \(historySyncRef\.current\?\.payload === payload\) return;/);
    });

    it('does not reclaim images while any tab is still generating', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 每个标签页写自己的 key，读取时扫前缀合并：共享 map 的读改写会丢更新。
        assert.match(source, /const GENERATION_ACTIVITY_KEY = 'openaiImageGenerationActiveUntil\.';/);
        assert.match(source, /localStorage\.setItem\(\s*generationActivityKey\(GENERATION_ACTIVITY_TAB_ID\)/);
        assert.match(source, /localStorage\.removeItem\(\s*generationActivityKey\(GENERATION_ACTIVITY_TAB_ID\)\s*\)/);
        assert.match(source, /key\.startsWith\(GENERATION_ACTIVITY_KEY\)/);
        assert.match(source, /markGenerationActivity\(true\);/);
        assert.match(source, /markGenerationActivity\(false\);/);
        assert.match(source, /!isLoading &&\s*!isOtherTabGenerating\(\)/);
    });

    it('tracks generation activity per tab with renewal so one tab cannot clear another', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 两个标签页同时生成时，先结束的一方不能把另一方的标记清掉；
        // 超过 10 分钟的批量任务也要按心跳续期，别让孤儿回收误删刚写入的图。
        assert.match(source, /const GENERATION_ACTIVITY_TAB_ID = Math\.random/);
        assert.match(source, /tabId === GENERATION_ACTIVITY_TAB_ID\) continue;/);
        assert.match(source, /Number\(localStorage\.getItem\(key\)\)/);
        assert.match(source, /window\.setInterval\(\s*\(\) => markGenerationActivity\(true\)/);
        assert.match(source, /recordHistoryDeletedIds/);
        assert.match(source, /recordHistoryClearedAt/);
    });

    it('keeps history in IndexedDB and only uses localStorage to migrate old data', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // localStorage 的 2MB 预算会把旧记录连同图片一起丢掉，历史改放 IndexedDB。
        assert.match(
            source,
            /createDexieHistoryBackend\(\s*db\.history,\s*\(body\) => db\.transaction\('rw', db\.history, body\)\s*\)/
        );
        assert.match(source, /const \{ merged \} = await saveMergedHistory\(history, historyKnownIdsRef\.current\);/);
        // 清空历史以点击时刻为分界：只删 <= clearedAt 的条目，
        // 清空期间别的标签页刚保存的新条目不能被一起抹掉。
        assert.match(source, /const clearedAt = Date\.now\(\);/);
        assert.match(source, /recordHistoryClearedAt\(clearedAt\);/);
        assert.match(source, /await clearStoredHistory\(backend, clearedAt\);/);
        assert.doesNotMatch(source, /localStorage\.setItem\('openaiImageHistory'/, '不该再往 localStorage 写历史');
        // 旧数据还要能搬过来，搬完把 key 删掉，免得下次启动又被旧快照覆盖。
        assert.match(source, /migrateLegacyHistory\(backend, readLegacyLocalStorageHistory\(\)\)/);
        // 首屏不碰 IndexedDB：Dexie 必须按需加载，不能进首屏包。
        // 加载器由 createLazyLoader 提供：失败不缓存，chunk 拉取失败后下次调用会重试，
        // 不会把一次网络抖动变成「本地历史整场会话不可用」。
        assert.match(source, /const getHistoryBackend = createLazyLoader<HistoryStorageBackend>\(\(\) =>/);
        assert.match(source, /loadImageDb\(\)\.then\(\(db\) =>/);
        assert.match(source, /import \{ createLazyLoader \} from '@\/lib\/lazy-loader';/);
        assert.match(source, /import \{ loadImageDb \} from '@\/lib\/db-lazy';/);
        assert.match(source, /window\.localStorage\.removeItem\('openaiImageHistory'\);/);
        // 预算放到 16MB 兜底，正常使用不会裁剪。
        assert.match(source, /HISTORY_INDEXEDDB_MAX_BYTES/);
    });

    it('reads IndexedDB images one key at a time instead of loading the whole table', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 整表读完再按文件名找是 O(n)：2000 张图的库要 258ms，按主键取只要几毫秒。
        assert.doesNotMatch(source, /db\.images\.toArray\(\)/);
        assert.doesNotMatch(source, /useLiveQuery/);
        assert.doesNotMatch(source, /\.find\(\(img\) => img\.filename === filename\)/);
        assert.match(source, /await db\.images\.get\(filename\)/);
        assert.match(source, /db\.images\s*\n?\s*\.get\(filename\)/);
    });

    it('keeps the thumbnail cache in step with the images it belongs to', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 缩略图是派生物：图删了、历史清了，缩略图必须跟着走，否则缓存只涨不清。
        assert.match(source, /await db\.thumbnails\.bulkDelete\(orphans\)/);
        // 清空历史不再无条件 clear() 缩略图（会连清空期间别的标签页新写的图一起抹掉），
        // 改走孤儿回收，只删不再被剩余历史引用的。
        assert.doesNotMatch(source, /await db\.thumbnails\.clear\(\)/);
        assert.match(
            source,
            /pruneOrphanedIndexedDbImages\(\s*remaining,\s*blobUrlCacheRef\.current,\s*thumbnailUrlCacheRef\.current,[\s\S]{0,120}?\)/
        );
        assert.match(source, /db\.thumbnails[\s\S]{0,80}anyOf\(filenamesToDelete\)[\s\S]{0,40}delete\(\)/);
        // 生成缩略图要解码原图，必须限并发，否则长历史会同时解码一大批。
        assert.match(source, /const THUMBNAIL_JOB_CONCURRENCY = 4;/);
        assert.match(source, /activeThumbnailJobsRef\.current < THUMBNAIL_JOB_CONCURRENCY/);
    });

    it('tells the user when history trimming drops entries and their images', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 裁剪后对应的图片会被当孤儿清掉，不能悄悄发生。
        assert.match(source, /const \{ kept, droppedCount \} = trimHistoryForStorageWithDrops\(/);
        assert.match(source, /if \(droppedCount > 0\) setHistoryTrimNotice\(droppedCount\);/);
        assert.match(source, /historyTrimNotice !== null \?/);
        assert.match(source, /t\('history\.overflowNotice', \{ count: historyTrimNotice \}\)/);
        assert.match(source, /onClick=\{\(\) => setHistoryTrimNotice\(null\)\}/);
    });

    it('pauses persistence and cleanup when history cannot be read', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 读历史失败绝不能被当成「历史是空的」：那样孤儿回收会删光 IndexedDB 里的图。
        assert.doesNotMatch(
            source,
            /console\.error\('从 IndexedDB 加载历史记录失败[\s\S]{0,60}return \[\];/,
            'readStoredHistory 不能吞掉异常返回空数组'
        );
        assert.match(source, /setError\(createErrorNotice\(t\('error\.historyLoadFailed'\)\)\);\s*return;/);
        // 首次加载失败时不许把「已加载」置真，否则后续的落盘和清理会拿空历史开工。
        assert.match(source, /setError\(createErrorNotice\(t\('error\.historyLoadFailed'\)\)\);/);
        assert.ok(
            source.indexOf('setHistory(initialHistory);') < source.indexOf('hasLoadedStoredHistoryRef.current = true;'),
            '只有读成功之后才能把 hasLoadedStoredHistoryRef 置真'
        );
        assert.ok(
            source.indexOf('return;') < source.indexOf('setHistory(initialHistory);'),
            '读失败要在这段 effect 里提前 return'
        );
        // 跨标签页同步失败要保留内存里的历史，别用一次失败的读覆盖掉它。
        assert.match(source, /console\.error\('同步其他标签页的历史记录失败：', e\);/);
    });

    it('keeps the mobile dock above the on-screen keyboard', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // iOS 打开键盘时 window.innerHeight 不变，只有 visualViewport 缩小，
        // 固定定位的底部操作条会被键盘盖住，输入框也跟着看不见。
        assert.match(source, /const visualViewport = window\.visualViewport;/);
        assert.match(source, /visualViewport\.addEventListener\('resize', sync\);/);
        assert.match(source, /visualViewport\.addEventListener\('scroll', sync\);/);
        assert.match(source, /applyKeyboardInset\(\s*document\.documentElement,/);
        // 底部操作条和抽屉都要吃这个变量，否则改了也算白改。
        assert.match(source, /fixed right-0 bottom-\[var\(--keyboard-inset,0px\)\] left-0/);
        assert.match(source, /fixed inset-x-0 top-4 bottom-\[var\(--keyboard-inset,0px\)\]/);
    });

    it('tells the user when the history record never reached storage', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 写失败时这次生成不会留在历史里，刷新后条目消失、图片还会被当孤儿清掉。
        assert.match(source, /historyPersistFailedRef\.current = true;/);
        assert.match(source, /setError\(createErrorNotice\(t\('error\.historySaveFailed'\)\)\);/);
        // 写失败就不能再按内存里的历史去回收图片。
        const pruneIndex = source.indexOf('void pruneOrphanedIndexedDbImages(');
        const catchIndex = source.indexOf("console.error('保存历史记录到 IndexedDB 失败：'");
        assert.ok(pruneIndex > 0 && catchIndex > 0);
        assert.ok(pruneIndex < catchIndex, '回收要写在成功分支里，失败分支只管报错');
        assert.match(source, /if \(\s*!cancelled &&\s*effectiveStorageModeClient === 'indexeddb'/);
    });

    it('resolves the entry password requirement on the server so the first paint is not blank', async () => {
        const pageSource = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');
        const layoutSource = await readFile(new URL('./layout.tsx', import.meta.url), 'utf8');
        const contextSource = await readFile(new URL('../components/entry-auth-context.tsx', import.meta.url), 'utf8');

        // 服务端算出来的答案要覆盖 useState 初值，否则工作台仍然挂在 null 上。
        assert.match(pageSource, /const initialPasswordRequired = useServerPasswordRequired\(\);/);
        assert.match(
            pageSource,
            /const \[isPasswordRequiredByBackend, setIsPasswordRequiredByBackend\] = React\.useState<boolean \| null>\(\s*initialPasswordRequired\s*\)/
        );
        assert.doesNotMatch(
            pageSource,
            /const \[isPasswordRequiredByBackend, setIsPasswordRequiredByBackend\] = React\.useState<boolean \| null>\(null\)/
        );

        // 与该面板同源：只读服务端环境变量，不引入第二个判定口径。
        assert.match(layoutSource, /const passwordRequired = Boolean\(process\.env\.APP_PASSWORD\?\.trim\(\)\);/);
        assert.match(layoutSource, /<EntryAuthProvider passwordRequired=\{passwordRequired\}>/);
        assert.match(contextSource, /export function useServerPasswordRequired\(\): boolean \| null/);
    });

    it('keeps the editing form out of the first screen until edit mode is opened', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 编辑表单带蒙版画布，常驻挂载会拖首屏：必须是按需加载，且只在编辑模式挂载。
        assert.match(source, /const EditingForm = dynamic\(\(\) => import\('@\/components\/editing-form'\)/);
        assert.match(source, /\{mode === 'edit' \? \(\s*<EditingForm/);
        assert.doesNotMatch(source, /^import \{ EditingForm/m);
        // 类型可以静态导入，运行时组件不行。
        assert.match(
            source,
            /import type \{ EditingFormData, EditingReuseContext \} from '@\/components\/editing-form';/
        );
    });

    it('refetches runtime capabilities after the access code is accepted', async () => {
        const source = await readFile(new URL('./page.tsx', import.meta.url), 'utf8');

        // 解锁前那次抓取没有 cookie，只能拿到公共摘要；不重取的话保留策略、
        // Responses 后端和渠道状态条整场会话都是缺的。
        const saveIndex = source.indexOf("localStorage.setItem('clientPasswordHash', hash);");
        const refetchIndex = source.indexOf('void refreshRuntimeCapabilities();', saveIndex);
        assert.ok(saveIndex > 0, 'handleSavePassword 里应写入访问码哈希');
        assert.ok(refetchIndex > saveIndex, '解锁成功后要紧接着重取运行时能力');
        assert.ok(refetchIndex - saveIndex < 400, '重取要写在解锁成功分支里，别跑到别处');
    });
});
