import * as vscode from 'vscode';
import { applyEditToRuns, lowerBoundRun, UNCOMMITTED_HASH } from '../git/blameParser';
import { BlameWorkerClient } from '../git/workerClient';
import {
  ColorMode,
  CommitRevisionInfo,
  FileBlameResult,
  MarginDisplayOptions,
} from '../git/types';
import {
  buildFileColorContext,
  buildGutterBarSvgDataUri,
  getRevisionColor,
  GutterSegmentShape,
} from './colorPalette';
import { formatEndOfLineAnnotation } from './formatter';
import { buildRevisionHoverCard } from './hoverBuilder';

interface CommitVisualCacheEntry {
  solidHex: string;
  tintRgba: string;
  isUncommitted: boolean;
  marginText: string;
}

interface CachedBlameEntry {
  blame: FileBlameResult;
  docVersion: number;
}

interface EditorDecorationState {
  blame: FileBlameResult;
  commitVisuals: Map<string, CommitVisualCacheEntry>;
  activeGlyphTypes: Set<vscode.TextEditorDecorationType>;
  hasInlineDecorations: boolean;
  renderedStart: number;
  renderedEnd: number;
  showAnyMarginText: boolean;
  isVirtualized: boolean;
}

const MAX_POOLED_GLYPH_TYPES = 384;
const MAX_BLAME_CACHE = 40;
const FULL_FILE_LINE_THRESHOLD = 2500;
const VIEWPORT_FAST_PATH_LINE_THRESHOLD = 2500;
const VIEWPORT_OVERSCAN = 40;
const VIEWPORT_REPAINT_MARGIN = 15;
const EDIT_DEBOUNCE_MS = 80;
const SCROLL_DEBOUNCE_MS = 24;
const PREFETCH_DEBOUNCE_MS = 100;
const DEFAULT_AUTHOR_MAX_LENGTH = 16;

export class RevisionDecorator implements vscode.Disposable {
  private readonly activeUris = new Set<string>();
  private readonly editorStates = new Map<string, EditorDecorationState>();
  private readonly blameCache = new Map<string, CachedBlameEntry>();
  private readonly inflightLoads = new Map<string, Promise<FileBlameResult | null>>();
  private readonly requestSeq = new Map<string, number>();
  private readonly editTimers = new Map<string, NodeJS.Timeout>();
  private readonly scrollTimers = new Map<string, NodeJS.Timeout>();
  private prefetchTimer: NodeJS.Timeout | undefined;
  private hasEverEnabled = false;

  // Used only when the user enables optional Eclipse info columns (ID / Author / Date),
  // rendered at end-of-line (`after`) so code indentation and editing are never disturbed.
  private readonly inlineAnnotationDecorationType: vscode.TextEditorDecorationType;
  private readonly glyphTypePool = new Map<string, vscode.TextEditorDecorationType>();

  constructor(private readonly workerClient: BlameWorkerClient) {
    this.inlineAnnotationDecorationType = vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.OpenClosed,
      cursor: 'pointer',
    });
  }

  public isActive(uri: vscode.Uri): boolean {
    return this.activeUris.has(uri.toString());
  }

  public getBlameResult(uri: vscode.Uri): FileBlameResult | undefined {
    return (
      this.editorStates.get(uri.toString())?.blame ??
      this.blameCache.get(uri.toString())?.blame
    );
  }

  /**
   * Quietly preloads Git blame into `blameCache` when a file is opened/focused
   * once Revision Information has been used in the current session.
   */
  public schedulePrefetch(editor?: vscode.TextEditor): void {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = undefined;
    }
    if (
      !this.hasEverEnabled ||
      this.activeUris.size === 0 ||
      !editor ||
      editor.document.uri.scheme !== 'file'
    ) {
      return;
    }

    const doc = editor.document;
    const key = doc.uri.toString();
    if (this.activeUris.has(key)) {
      return;
    }
    const cached = this.blameCache.get(key);
    if (cached && cached.docVersion === doc.version) {
      return;
    }

    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = undefined;
      if (this.activeUris.has(key) || doc.isClosed) {
        return;
      }
      const docVersion = doc.version;
      const currentText = doc.isDirty ? doc.getText() : undefined;
      void this.loadBlameCoalesced(key, doc.uri.fsPath, currentText, false)
        .then((blame) => {
          if (blame) {
            this.setCachedBlame(key, blame, docVersion);
          }
        })
        .catch(() => {
          // Ignore prefetch errors for non-git or untracked files
        });
    }, PREFETCH_DEBOUNCE_MS);
  }

  public async toggle(editor: vscode.TextEditor): Promise<boolean> {
    const key = editor.document.uri.toString();
    if (this.activeUris.has(key)) {
      this.disableForEditor(editor);
      return false;
    }
    await this.enableForEditor(editor, true, false);
    return this.activeUris.has(key);
  }

  public async enableForEditor(
    editor: vscode.TextEditor,
    showWarningIfUnavailable = false,
    forceRefresh = false
  ): Promise<void> {
    const doc = editor.document;
    if (doc.uri.scheme !== 'file') {
      if (showWarningIfUnavailable) {
        vscode.window.showInformationMessage(
          'Revision Information is only available for files on disk.'
        );
      }
      return;
    }

    const key = doc.uri.toString();
    const seq = this.nextSeq(key);
    this.hasEverEnabled = true;
    this.activeUris.add(key);
    this.syncWorkerActivity();
    this.syncActiveContextKey(vscode.window.activeTextEditor);

    // Fast path 1: 0ms toggle from cached Extension-Host blame when document version matches
    if (!forceRefresh) {
      const cached = this.blameCache.get(key);
      if (cached) {
        if (cached.docVersion === doc.version) {
          this.applyDecorations(this.findEditor(key, editor), cached.blame);
          return;
        }
        // Fast path 2: Document edited while toggled off -> Myers diff in worker (0 git spawns)
        try {
          const docVersion = doc.version;
          const mapped = await this.workerClient.mapWorkingText(
            doc.uri.fsPath,
            doc.getText(),
            false
          );
          if (this.requestSeq.get(key) !== seq || !this.activeUris.has(key)) {
            return;
          }
          if (mapped) {
            this.setCachedBlame(key, mapped, docVersion);
            this.applyDecorations(this.findEditor(key, editor), mapped);
            return;
          }
        } catch {
          // Fall through to full load
        }
      }
    }

    const docVersion = doc.version;
    const currentText = doc.isDirty ? doc.getText() : undefined;

    // Fast path 3: For cold large clean files not yet prefetched, paint visible viewport
    // first via `git blame -L` while full-file blame completes in the background.
    const canUseViewportFirst =
      !forceRefresh &&
      !doc.isDirty &&
      !this.inflightLoads.has(key) &&
      doc.lineCount > VIEWPORT_FAST_PATH_LINE_THRESHOLD &&
      editor.visibleRanges.length > 0;

    if (canUseViewportFirst) {
      const vis = editor.visibleRanges[0];
      const vStart = Math.max(1, vis.start.line + 1 - VIEWPORT_OVERSCAN);
      const vEnd = Math.min(doc.lineCount, vis.end.line + 1 + VIEWPORT_OVERSCAN);
      void this.workerClient
        .loadViewportBlame(doc.uri.fsPath, vStart, vEnd, false)
        .then((partial) => {
          if (
            !partial ||
            this.requestSeq.get(key) !== seq ||
            !this.activeUris.has(key) ||
            this.blameCache.has(key)
          ) {
            return;
          }
          const targetEditor = this.findEditor(key, editor);
          this.applyDecorations(targetEditor, partial);
        })
        .catch(() => {
          // Full load below handles final state
        });
    }

    try {
      const blame = await this.loadBlameCoalesced(
        key,
        doc.uri.fsPath,
        currentText,
        forceRefresh
      );

      if (this.requestSeq.get(key) !== seq || !this.activeUris.has(key)) {
        return;
      }

      if (!blame) {
        this.activeUris.delete(key);
        this.syncWorkerActivity();
        this.syncActiveContextKey(vscode.window.activeTextEditor);
        if (showWarningIfUnavailable) {
          vscode.window.showInformationMessage(
            'This file has no committed Git revision history yet.'
          );
        }
        return;
      }

      this.setCachedBlame(key, blame, docVersion);
      const targetEditor = this.findEditor(key, editor);
      this.applyDecorations(targetEditor, blame);
    } catch (err) {
      if (this.requestSeq.get(key) !== seq) {
        return;
      }
      this.activeUris.delete(key);
      this.syncWorkerActivity();
      this.syncActiveContextKey(vscode.window.activeTextEditor);
      if (showWarningIfUnavailable) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to load Git revision info: ${message}`);
      }
    }
  }

  public disableForEditor(editor: vscode.TextEditor): void {
    const key = editor.document.uri.toString();
    this.nextSeq(key);
    this.cancelTimer(this.editTimers, key);
    this.cancelTimer(this.scrollTimers, key);
    this.activeUris.delete(key);
    this.workerClient.cancelFile(editor.document.uri.fsPath);
    this.syncWorkerActivity();
    this.clearEditorVisuals(editor, key);
    this.syncActiveContextKey(vscode.window.activeTextEditor);
  }

  public disposeForUri(uri: vscode.Uri): void {
    const key = uri.toString();
    this.nextSeq(key);
    this.cancelTimer(this.editTimers, key);
    this.cancelTimer(this.scrollTimers, key);
    this.activeUris.delete(key);
    this.editorStates.delete(key);
    this.blameCache.delete(key);
    if (uri.scheme === 'file') {
      void this.workerClient.invalidateFile(uri.fsPath);
    }
    this.syncWorkerActivity();
  }

  public async refreshEditor(editor: vscode.TextEditor, forceGit = true): Promise<void> {
    const key = editor.document.uri.toString();
    if (!this.activeUris.has(key)) {
      return;
    }
    if (!forceGit) {
      const existingState = this.editorStates.get(key);
      if (existingState) {
        this.applyDecorations(editor, existingState.blame);
        return;
      }
    }
    this.blameCache.delete(key);
    await this.workerClient.invalidateFile(editor.document.uri.fsPath);
    await this.enableForEditor(editor, false, true);
  }

  public async refreshAllVisibleEditors(forceGit = false): Promise<void> {
    for (const editor of vscode.window.visibleTextEditors) {
      if (this.isActive(editor.document.uri)) {
        await this.refreshEditor(editor, forceGit);
      }
    }
  }

  /**
   * Fast O(K) incremental run update directly from `event.contentChanges` (zero
   * `doc.getText()`, zero worker IPC). Falls back to worker Myers diff on undo/redo
   * so reverted lines regain their exact original commit attribution.
   */
  public handleTextDocumentChange(
    event: vscode.TextDocumentChangeEvent,
    onUpdated?: (editor: vscode.TextEditor) => void
  ): void {
    const doc = event.document;
    const key = doc.uri.toString();
    if (!this.activeUris.has(key) || event.contentChanges.length === 0) {
      return;
    }

    const isUndoRedo =
      event.reason === vscode.TextDocumentChangeReason.Undo ||
      event.reason === vscode.TextDocumentChangeReason.Redo;

    const state = this.editorStates.get(key);
    if (!isUndoRedo && state) {
      let nextRuns = state.blame.runs;
      let uncommittedCommit = state.blame.commits.get(UNCOMMITTED_HASH);
      if (!uncommittedCommit) {
        uncommittedCommit = createUncommittedCommit();
      }

      // Apply multi-cursor / multi-range edits bottom-to-top so line numbers stay valid.
      const ordered =
        event.contentChanges.length > 1
          ? [...event.contentChanges].sort(
              (a, b) =>
                b.range.start.line - a.range.start.line ||
                b.range.start.character - a.range.start.character
            )
          : event.contentChanges;

      for (const change of ordered) {
        const startLine = change.range.start.line + 1;
        const oldEndLine = change.range.end.line + 1;
        const newLinesAdded = countNewlines(change.text);
        nextRuns = applyEditToRuns(
          nextRuns,
          startLine,
          oldEndLine,
          newLinesAdded,
          uncommittedCommit
        );
      }

      const nextBlame: FileBlameResult = {
        ...state.blame,
        runs: nextRuns,
        lineCount: doc.lineCount,
      };
      state.blame = nextBlame;
      this.setCachedBlame(key, nextBlame, doc.version);

      this.cancelTimer(this.editTimers, key);
      const timer = setTimeout(() => {
        this.editTimers.delete(key);
        if (!this.activeUris.has(key) || doc.isClosed) {
          return;
        }
        const currentState = this.editorStates.get(key);
        if (!currentState) {
          return;
        }
        const editor = vscode.window.visibleTextEditors.find(
          (e) => e.document.uri.toString() === key
        );
        if (editor) {
          this.applyDecorations(editor, currentState.blame);
          onUpdated?.(editor);
        }
      }, EDIT_DEBOUNCE_MS);
      this.editTimers.set(key, timer);
      return;
    }

    // Undo/redo or no state yet -> exact Myers diff in worker
    this.cancelTimer(this.editTimers, key);
    const timer = setTimeout(() => {
      this.editTimers.delete(key);
      if (!this.activeUris.has(key) || doc.isClosed) {
        return;
      }

      const seq = this.nextSeq(key);
      const docVersion = doc.version;

      void this.workerClient
        .mapWorkingText(doc.uri.fsPath, doc.getText(), false)
        .then((blame) => {
          if (!blame || this.requestSeq.get(key) !== seq || !this.activeUris.has(key)) {
            return;
          }
          this.setCachedBlame(key, blame, docVersion);
          const editor = vscode.window.visibleTextEditors.find(
            (e) => e.document.uri.toString() === key
          );
          if (editor) {
            this.applyDecorations(editor, blame);
            onUpdated?.(editor);
          }
        })
        .catch(() => {
          // Ignore transient worker errors during rapid edits
        });
    }, EDIT_DEBOUNCE_MS);

    this.editTimers.set(key, timer);
  }

  /**
   * Virtualized viewport scroll handler (only runs for huge files or inline end-of-line annotations).
   */
  public handleVisibleRangesChange(editor: vscode.TextEditor): void {
    const key = editor.document.uri.toString();
    const state = this.editorStates.get(key);
    if (!state || !state.isVirtualized || editor.visibleRanges.length === 0) {
      return;
    }

    const totalLines = editor.document.lineCount;
    const vis = editor.visibleRanges[0];
    const visStart = vis.start.line + 1;
    const visEnd = vis.end.line + 1;

    const coveredStart =
      state.renderedStart === 1 || visStart >= state.renderedStart + VIEWPORT_REPAINT_MARGIN;
    const coveredEnd =
      state.renderedEnd >= totalLines || visEnd <= state.renderedEnd - VIEWPORT_REPAINT_MARGIN;
    if (coveredStart && coveredEnd) {
      return;
    }

    this.cancelTimer(this.scrollTimers, key);
    const timer = setTimeout(() => {
      this.scrollTimers.delete(key);
      const currentState = this.editorStates.get(key);
      if (!currentState || !currentState.isVirtualized || editor.visibleRanges.length === 0) {
        return;
      }
      const curVis = editor.visibleRanges[0];
      const nextStart = Math.max(1, curVis.start.line + 1 - VIEWPORT_OVERSCAN);
      const nextEnd = Math.min(editor.document.lineCount, curVis.end.line + 1 + VIEWPORT_OVERSCAN);
      this.renderViewportWindow(editor, currentState, nextStart, nextEnd);
    }, SCROLL_DEBOUNCE_MS);

    this.scrollTimers.set(key, timer);
  }

  public syncActiveContextKey(editor?: vscode.TextEditor): void {
    const active = editor ? this.isActive(editor.document.uri) : false;
    void vscode.commands.executeCommand('setContext', 'eclipseRevisionInfo.active', active);
  }

  public syncSettingContextKeys(): void {
    const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseRevisionInfo.colorMode',
      config.get<ColorMode>('colorMode', 'author')
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseRevisionInfo.showRevisionId',
      config.get<boolean>('showRevisionId', false)
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseRevisionInfo.showAuthor',
      config.get<boolean>('showAuthor', false)
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseRevisionInfo.showDate',
      config.get<boolean>('showDate', false)
    );
  }

  private loadBlameCoalesced(
    uriKey: string,
    fsPath: string,
    currentText: string | undefined,
    forceRefresh: boolean
  ): Promise<FileBlameResult | null> {
    if (!forceRefresh) {
      const existing = this.inflightLoads.get(uriKey);
      if (existing) {
        return existing;
      }
    }

    const promise = this.workerClient
      .loadHeadBlame(fsPath, currentText, false, forceRefresh)
      .finally(() => {
        if (this.inflightLoads.get(uriKey) === promise) {
          this.inflightLoads.delete(uriKey);
        }
      });

    this.inflightLoads.set(uriKey, promise);
    return promise;
  }

  private applyDecorations(editor: vscode.TextEditor, blame: FileBlameResult): void {
    const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
    const colorMode = config.get<ColorMode>('colorMode', 'author');

    const marginOptionsConfig: MarginDisplayOptions = {
      showRevisionId: config.get<boolean>('showRevisionId', false),
      showAuthor: config.get<boolean>('showAuthor', false),
      showDate: config.get<boolean>('showDate', false),
      authorMaxLength: DEFAULT_AUTHOR_MAX_LENGTH,
      dateFormat: 'relative',
    };
    const showAnyMarginText =
      marginOptionsConfig.showRevisionId ||
      marginOptionsConfig.showAuthor ||
      marginOptionsConfig.showDate;

    const key = editor.document.uri.toString();
    const prevState = this.editorStates.get(key);

    const colorContext = buildFileColorContext(blame);
    const commitVisuals = new Map<string, CommitVisualCacheEntry>();
    const nowSeconds = Math.floor(Date.now() / 1000);

    for (const commit of blame.commits.values()) {
      const color = getRevisionColor(
        commit,
        colorMode,
        blame.minAuthorTime,
        blame.maxAuthorTime,
        colorContext
      );
      const marginText = showAnyMarginText
        ? formatEndOfLineAnnotation(commit, marginOptionsConfig, nowSeconds)
        : '';
      commitVisuals.set(commit.hash, {
        solidHex: color.solidHex,
        tintRgba: color.tintRgba,
        isUncommitted: commit.isUncommitted,
        marginText,
      });
    }

    const maxDocLine = editor.document.lineCount;
    const isVirtualized = showAnyMarginText || maxDocLine > FULL_FILE_LINE_THRESHOLD;

    let windowStart = 1;
    let windowEnd = maxDocLine;
    if (isVirtualized) {
      const vis = editor.visibleRanges[0];
      const visStart = vis ? vis.start.line + 1 : 1;
      const visEnd = vis ? vis.end.line + 1 : Math.min(maxDocLine, 80);
      windowStart = Math.max(1, visStart - VIEWPORT_OVERSCAN);
      windowEnd = Math.min(maxDocLine, visEnd + VIEWPORT_OVERSCAN);
    }

    const state: EditorDecorationState = {
      blame,
      commitVisuals,
      activeGlyphTypes: prevState?.activeGlyphTypes ?? new Set(),
      hasInlineDecorations: prevState?.hasInlineDecorations ?? false,
      renderedStart: windowStart,
      renderedEnd: windowEnd,
      showAnyMarginText,
      isVirtualized,
    };

    this.editorStates.set(key, state);
    this.renderViewportWindow(editor, state, windowStart, windowEnd);
  }

  private renderViewportWindow(
    editor: vscode.TextEditor,
    state: EditorDecorationState,
    windowStart: number,
    windowEnd: number
  ): void {
    state.renderedStart = windowStart;
    state.renderedEnd = windowEnd;

    const inlineOptions: vscode.DecorationOptions[] = [];
    const glyphRangesByType = new Map<vscode.TextEditorDecorationType, vscode.Range[]>();
    const commitHoverCache = state.showAnyMarginText
      ? new Map<string, vscode.MarkdownString>()
      : undefined;

    const getHoverForRun = (
      commit: CommitRevisionInfo,
      runStartLine: number
    ): vscode.MarkdownString | undefined => {
      if (!commitHoverCache) {
        return undefined;
      }
      let md = commitHoverCache.get(commit.hash);
      if (!md) {
        md = buildRevisionHoverCard(commit, editor.document.uri, runStartLine);
        commitHoverCache.set(commit.hash, md);
      }
      return md;
    };

    const doc = editor.document;
    const maxLine = doc.lineCount;
    const runs = state.blame.runs;
    const startIdx = lowerBoundRun(runs, windowStart);

    for (let i = startIdx; i < runs.length; i++) {
      const run = runs[i];
      if (run.startLine > windowEnd) {
        break;
      }

      // Skip uncommitted lines so VS Code's built-in SCM diff bar renders them cleanly
      if (run.commit.isUncommitted) {
        continue;
      }

      const visual = state.commitVisuals.get(run.commit.hash);
      const solidHex = visual?.solidHex ?? '#6e94c4';
      const tintRgba = visual?.tintRgba ?? 'rgba(110, 148, 196, 0.10)';

      const fromLine = Math.max(windowStart, run.startLine);
      const toLine = Math.min(windowEnd, Math.min(maxLine, run.endLine));
      const hoverMessage = state.showAnyMarginText
        ? getHoverForRun(run.commit, fromLine)
        : undefined;

      for (let ln = fromLine; ln <= toLine; ln++) {
        const lineIdx = ln - 1;
        const range = new vscode.Range(lineIdx, 0, lineIdx, 0);

        let shape: GutterSegmentShape = 'middle';
        if (run.startLine === run.endLine) {
          shape = 'single';
        } else if (ln === run.startLine) {
          shape = 'top';
        } else if (ln === run.endLine) {
          shape = 'bottom';
        }

        const glyphType = this.getOrCreateGlyphType(solidHex, shape);
        let list = glyphRangesByType.get(glyphType);
        if (!list) {
          list = [];
          glyphRangesByType.set(glyphType, list);
        }
        list.push(range);

        // Render ID / Author / Date at end-of-line (`after`) on non-empty lines so
        // code indentation, column 0, and typing are never affected.
        if (state.showAnyMarginText && visual?.marginText) {
          const textLine = doc.lineAt(lineIdx);
          if (!textLine.isEmptyOrWhitespace) {
            const endCol = textLine.text.length;
            inlineOptions.push({
              range: new vscode.Range(lineIdx, endCol, lineIdx, endCol),
              hoverMessage,
              renderOptions: {
                after: {
                  contentText: visual.marginText,
                  backgroundColor: tintRgba,
                  color: new vscode.ThemeColor('editorCodeLens.foreground'),
                  border: `solid; border-width: 0 0 0 2px; border-color: ${solidHex}`,
                  margin: '0 0 0 24px',
                  textDecoration: 'none; padding: 0 6px; font-style: normal;',
                },
              },
            });
          }
        }
      }
    }

    if (inlineOptions.length > 0 || state.hasInlineDecorations) {
      editor.setDecorations(this.inlineAnnotationDecorationType, inlineOptions);
      state.hasInlineDecorations = inlineOptions.length > 0;
    }

    const nextGlyphTypes = new Set<vscode.TextEditorDecorationType>(glyphRangesByType.keys());
    for (const oldType of state.activeGlyphTypes) {
      if (!nextGlyphTypes.has(oldType)) {
        editor.setDecorations(oldType, []);
      }
    }
    for (const [decoType, ranges] of glyphRangesByType.entries()) {
      editor.setDecorations(decoType, ranges);
    }
    state.activeGlyphTypes = nextGlyphTypes;
  }

  private syncWorkerActivity(): void {
    this.workerClient.setHasActiveEditors(this.activeUris.size > 0);
  }

  private setCachedBlame(uriKey: string, blame: FileBlameResult, docVersion: number): void {
    if (this.blameCache.has(uriKey)) {
      this.blameCache.delete(uriKey);
    } else if (this.blameCache.size >= MAX_BLAME_CACHE) {
      const oldestKey = this.blameCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.blameCache.delete(oldestKey);
      }
    }
    this.blameCache.set(uriKey, { blame, docVersion });
  }

  private nextSeq(uriKey: string): number {
    const next = (this.requestSeq.get(uriKey) ?? 0) + 1;
    this.requestSeq.set(uriKey, next);
    return next;
  }

  private findEditor(uriKey: string, fallback: vscode.TextEditor): vscode.TextEditor {
    return (
      vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uriKey) ??
      fallback
    );
  }

  private cancelTimer(map: Map<string, NodeJS.Timeout>, uriKey: string): void {
    const timer = map.get(uriKey);
    if (timer) {
      clearTimeout(timer);
      map.delete(uriKey);
    }
  }

  private getOrCreateGlyphType(
    solidHex: string,
    shape: GutterSegmentShape
  ): vscode.TextEditorDecorationType {
    const poolKey = `${shape}:${solidHex}`;
    const existing = this.glyphTypePool.get(poolKey);
    if (existing) {
      this.glyphTypePool.delete(poolKey);
      this.glyphTypePool.set(poolKey, existing);
      return existing;
    }

    const iconUri = vscode.Uri.parse(buildGutterBarSvgDataUri(solidHex, false, shape));
    const created = vscode.window.createTextEditorDecorationType({
      gutterIconPath: iconUri,
      gutterIconSize: '100% 100%',
    });

    this.glyphTypePool.set(poolKey, created);

    if (this.glyphTypePool.size > MAX_POOLED_GLYPH_TYPES) {
      for (const [candidateKey, candidateType] of this.glyphTypePool.entries()) {
        if (!this.isGlyphTypeInUse(candidateType)) {
          this.glyphTypePool.delete(candidateKey);
          candidateType.dispose();
          break;
        }
      }
    }

    return created;
  }

  private isGlyphTypeInUse(target: vscode.TextEditorDecorationType): boolean {
    for (const state of this.editorStates.values()) {
      if (state.activeGlyphTypes.has(target)) {
        return true;
      }
    }
    return false;
  }

  private clearEditorVisuals(editor: vscode.TextEditor, uriKey: string): void {
    const state = this.editorStates.get(uriKey);
    if (!state) {
      return;
    }

    if (state.hasInlineDecorations) {
      editor.setDecorations(this.inlineAnnotationDecorationType, []);
    }
    for (const glyphType of state.activeGlyphTypes) {
      editor.setDecorations(glyphType, []);
    }
    this.editorStates.delete(uriKey);
  }

  public dispose(): void {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = undefined;
    }
    for (const timer of this.editTimers.values()) {
      clearTimeout(timer);
    }
    this.editTimers.clear();

    for (const timer of this.scrollTimers.values()) {
      clearTimeout(timer);
    }
    this.scrollTimers.clear();

    this.editorStates.clear();
    this.blameCache.clear();
    this.inflightLoads.clear();
    this.activeUris.clear();

    for (const decoType of this.glyphTypePool.values()) {
      decoType.dispose();
    }
    this.glyphTypePool.clear();
    this.inlineAnnotationDecorationType.dispose();
  }
}

function countNewlines(text: string): number {
  let count = 0;
  let idx = text.indexOf('\n');
  while (idx !== -1) {
    count++;
    idx = text.indexOf('\n', idx + 1);
  }
  return count;
}

function createUncommittedCommit(): CommitRevisionInfo {
  return {
    hash: UNCOMMITTED_HASH,
    shortHash: 'working',
    isUncommitted: true,
    isBoundary: false,
    author: 'Uncommitted',
    authorEmail: '',
    authorTime: Math.floor(Date.now() / 1000),
    authorTz: '',
    committer: '',
    committerEmail: '',
    committerTime: 0,
    summary: 'Uncommitted local changes',
    fullMessage: 'Uncommitted local changes',
    fullMessageLoaded: true,
  };
}
