import * as vscode from 'vscode';
import { findLineInRuns, lowerBoundRun } from '../git/blameParser';
import { BlameWorkerClient } from '../git/workerClient';
import {
  ColorMode,
  CommitRevisionInfo,
  DateFormatMode,
  FileBlameResult,
  MarginDisplayOptions,
  RulerPosition,
  UncommittedStyle,
} from '../git/types';
import {
  buildFileColorContext,
  buildGutterBarSvgDataUri,
  getRevisionColor,
  GutterSegmentShape,
} from './colorPalette';
import { formatMarginAnnotation } from './formatter';
import { buildRevisionHoverCard } from './hoverBuilder';

interface CommitVisualCacheEntry {
  solidHex: string;
  tintRgba: string;
  isUncommitted: boolean;
  marginText: string;
}

interface EditorDecorationState {
  blame: FileBlameResult;
  commitVisuals: Map<string, CommitVisualCacheEntry>;
  commitRanges: Map<string, vscode.Range[]>;
  activeGlyphTypes: Set<vscode.TextEditorDecorationType>;
  hasInlineDecorations: boolean;
  lastHighlightedHash?: string;
  renderedStart: number;
  renderedEnd: number;
  rulerPosition: RulerPosition;
  uncommittedStyle: UncommittedStyle;
  showGutterBars: boolean;
  showAnyMarginText: boolean;
}

const MAX_POOLED_GLYPH_TYPES = 128;
const VIEWPORT_OVERSCAN = 20;
const VIEWPORT_REPAINT_MARGIN = 10;
const EDIT_DEBOUNCE_MS = 80;
const SCROLL_DEBOUNCE_MS = 24;

export class RevisionDecorator implements vscode.Disposable {
  private readonly activeUris = new Set<string>();
  private readonly editorStates = new Map<string, EditorDecorationState>();
  private readonly requestSeq = new Map<string, number>();
  private readonly editTimers = new Map<string, NodeJS.Timeout>();
  private readonly scrollTimers = new Map<string, NodeJS.Timeout>();

  // Single shared DecorationType for fast 1-IPC rendering in besideLineNumber mode
  private readonly inlineRulerDecorationType: vscode.TextEditorDecorationType;
  private readonly sameCommitDecorationType: vscode.TextEditorDecorationType;
  private readonly glyphTypePool = new Map<string, vscode.TextEditorDecorationType>();

  constructor(private readonly workerClient: BlameWorkerClient) {
    this.inlineRulerDecorationType = vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
      cursor: 'pointer',
    });
    this.sameCommitDecorationType = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderWidth: '1px 0 1px 0',
      borderStyle: 'solid',
      borderColor: 'rgba(128, 128, 128, 0.24)',
    });
  }

  public isActive(uri: vscode.Uri): boolean {
    return this.activeUris.has(uri.toString());
  }

  public getBlameResult(uri: vscode.Uri): FileBlameResult | undefined {
    return this.editorStates.get(uri.toString())?.blame;
  }

  public hasInlineHoverTarget(uri: vscode.Uri): boolean {
    const state = this.editorStates.get(uri.toString());
    if (!state) {
      return false;
    }
    return (
      state.showAnyMarginText ||
      (state.showGutterBars && state.rulerPosition === 'besideLineNumber')
    );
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
    this.activeUris.add(key);
    this.syncActiveContextKey(vscode.window.activeTextEditor);

    const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
    const ignoreWhitespace = config.get<boolean>('ignoreWhitespace', false);
    const currentText = doc.getText();

    try {
      const blame = await this.workerClient.loadHeadBlame(
        doc.uri.fsPath,
        currentText,
        ignoreWhitespace,
        forceRefresh
      );

      if (this.requestSeq.get(key) !== seq || !this.activeUris.has(key)) {
        return;
      }

      if (!blame) {
        this.activeUris.delete(key);
        this.syncActiveContextKey(vscode.window.activeTextEditor);
        if (showWarningIfUnavailable) {
          vscode.window.showInformationMessage(
            'This file has no committed Git revision history yet.'
          );
        }
        return;
      }

      const targetEditor = this.findEditor(key, editor);
      this.applyDecorations(targetEditor, blame);
    } catch (err) {
      if (this.requestSeq.get(key) !== seq) {
        return;
      }
      this.activeUris.delete(key);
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
   * Realtime Worker-thread diff mapping on edits (~1-3ms, zero git.exe spawns).
   */
  public handleTextDocumentChange(
    doc: vscode.TextDocument,
    onUpdated?: (editor: vscode.TextEditor) => void
  ): void {
    const key = doc.uri.toString();
    if (!this.activeUris.has(key)) {
      return;
    }

    this.cancelTimer(this.editTimers, key);
    const timer = setTimeout(() => {
      this.editTimers.delete(key);
      if (!this.activeUris.has(key)) {
        return;
      }

      const seq = this.nextSeq(key);
      const ignoreWhitespace = vscode.workspace
        .getConfiguration('eclipseRevisionInfo')
        .get<boolean>('ignoreWhitespace', false);

      void this.workerClient
        .mapWorkingText(doc.uri.fsPath, doc.getText(), ignoreWhitespace)
        .then((blame) => {
          if (!blame || this.requestSeq.get(key) !== seq || !this.activeUris.has(key)) {
            return;
          }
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
   * Strict 20-line overscan virtualized viewport scroll handler.
   */
  public handleVisibleRangesChange(editor: vscode.TextEditor): void {
    const key = editor.document.uri.toString();
    const state = this.editorStates.get(key);
    if (!state || editor.visibleRanges.length === 0) {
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
      if (!currentState || editor.visibleRanges.length === 0) {
        return;
      }
      const curVis = editor.visibleRanges[0];
      const nextStart = Math.max(1, curVis.start.line + 1 - VIEWPORT_OVERSCAN);
      const nextEnd = Math.min(editor.document.lineCount, curVis.end.line + 1 + VIEWPORT_OVERSCAN);
      this.renderViewportWindow(editor, currentState, nextStart, nextEnd);
    }, SCROLL_DEBOUNCE_MS);

    this.scrollTimers.set(key, timer);
  }

  public updateSameCommitHighlight(editor: vscode.TextEditor): void {
    const key = editor.document.uri.toString();
    const state = this.editorStates.get(key);
    if (!state) {
      return;
    }

    const highlightEnabled = vscode.workspace
      .getConfiguration('eclipseRevisionInfo')
      .get<boolean>('highlightSameCommit', false);

    if (!highlightEnabled) {
      if (state.lastHighlightedHash !== undefined) {
        editor.setDecorations(this.sameCommitDecorationType, []);
        state.lastHighlightedHash = undefined;
      }
      return;
    }

    const cursorLine = editor.selection.active.line + 1;
    const lineInfo = findLineInRuns(state.blame.runs, cursorLine);
    if (!lineInfo || lineInfo.commit.isUncommitted) {
      if (state.lastHighlightedHash !== undefined) {
        editor.setDecorations(this.sameCommitDecorationType, []);
        state.lastHighlightedHash = undefined;
      }
      return;
    }

    const targetHash = lineInfo.commit.hash;
    if (state.lastHighlightedHash === targetHash) {
      return;
    }
    state.lastHighlightedHash = targetHash;

    const ranges = state.commitRanges.get(targetHash) ?? [];
    editor.setDecorations(this.sameCommitDecorationType, ranges);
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
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseRevisionInfo.highlightSameCommit',
      config.get<boolean>('highlightSameCommit', false)
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseRevisionInfo.showLineHover',
      config.get<boolean>('showLineHover', false)
    );
  }

  private applyDecorations(editor: vscode.TextEditor, blame: FileBlameResult): void {
    const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
    const colorMode = config.get<ColorMode>('colorMode', 'author');
    const rulerPosition = config.get<RulerPosition>('rulerPosition', 'besideLineNumber');
    const uncommittedStyle = config.get<UncommittedStyle>('uncommittedStyle', 'none');
    const showGutterBars = config.get<boolean>('showGutterBars', true);
    const highlightSameCommit = config.get<boolean>('highlightSameCommit', false);

    const marginOptionsConfig: MarginDisplayOptions = {
      showRevisionId: config.get<boolean>('showRevisionId', false),
      showAuthor: config.get<boolean>('showAuthor', false),
      showDate: config.get<boolean>('showDate', false),
      authorMaxLength: config.get<number>('authorMaxLength', 10),
      dateFormat: config.get<DateFormatMode>('dateFormat', 'relative'),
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
        ? formatMarginAnnotation(commit, marginOptionsConfig, nowSeconds)
        : '';
      commitVisuals.set(commit.hash, {
        solidHex: color.solidHex,
        tintRgba: color.tintRgba,
        isUncommitted: commit.isUncommitted,
        marginText,
      });
    }

    const commitRanges = new Map<string, vscode.Range[]>();
    const maxDocLine = editor.document.lineCount;

    if (highlightSameCommit) {
      for (const run of blame.runs) {
        if (run.commit.isUncommitted) {
          continue;
        }
        const startZero = Math.max(0, run.startLine - 1);
        const endZero = Math.min(maxDocLine - 1, run.endLine - 1);
        if (startZero > endZero) {
          continue;
        }
        let arr = commitRanges.get(run.commit.hash);
        if (!arr) {
          arr = [];
          commitRanges.set(run.commit.hash, arr);
        }
        arr.push(new vscode.Range(startZero, 0, endZero, 0));
      }
    }

    const vis = editor.visibleRanges[0];
    const visStart = vis ? vis.start.line + 1 : 1;
    const visEnd = vis ? vis.end.line + 1 : Math.min(maxDocLine, 80);
    const windowStart = Math.max(1, visStart - VIEWPORT_OVERSCAN);
    const windowEnd = Math.min(maxDocLine, visEnd + VIEWPORT_OVERSCAN);

    const state: EditorDecorationState = {
      blame,
      commitVisuals,
      commitRanges,
      activeGlyphTypes: prevState?.activeGlyphTypes ?? new Set(),
      hasInlineDecorations: prevState?.hasInlineDecorations ?? false,
      lastHighlightedHash: undefined,
      renderedStart: windowStart,
      renderedEnd: windowEnd,
      rulerPosition,
      uncommittedStyle,
      showGutterBars,
      showAnyMarginText,
    };

    this.editorStates.set(key, state);
    this.renderViewportWindow(editor, state, windowStart, windowEnd);
    this.updateSameCommitHighlight(editor);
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
    // 1 shared MarkdownString per unique visible commit (~5-12 objects total)
    const commitHoverCache = new Map<string, vscode.MarkdownString>();

    const getHoverForRun = (
      commit: CommitRevisionInfo,
      runStartLine: number
    ): vscode.MarkdownString => {
      let md = commitHoverCache.get(commit.hash);
      if (!md) {
        md = buildRevisionHoverCard(commit, editor.document.uri, runStartLine);
        commitHoverCache.set(commit.hash, md);
      }
      return md;
    };

    const runs = state.blame.runs;
    const startIdx = lowerBoundRun(runs, windowStart);

    for (let i = startIdx; i < runs.length; i++) {
      const run = runs[i];
      if (run.startLine > windowEnd) {
        break;
      }

      if (run.commit.isUncommitted && state.uncommittedStyle === 'none') {
        continue;
      }

      const visual = state.commitVisuals.get(run.commit.hash);
      const solidHex = visual?.solidHex ?? '#6eb294';
      const tintRgba = visual?.tintRgba ?? 'rgba(110, 178, 148, 0.10)';
      const isUncommitted = run.commit.isUncommitted;

      const fromLine = Math.max(windowStart, run.startLine);
      const toLine = Math.min(windowEnd, run.endLine);
      const hoverMessage = isUncommitted
        ? undefined
        : getHoverForRun(run.commit, fromLine);

      for (let ln = fromLine; ln <= toLine; ln++) {
        const range = new vscode.Range(ln - 1, 0, ln - 1, 0);

        let shape: GutterSegmentShape = 'middle';
        if (run.startLine === run.endLine) {
          shape = 'single';
        } else if (ln === run.startLine) {
          shape = 'top';
        } else if (ln === run.endLine) {
          shape = 'bottom';
        }

        if (state.showGutterBars && state.rulerPosition === 'glyphMargin') {
          const glyphType = this.getOrCreateGlyphType(solidHex, isUncommitted, shape);
          let list = glyphRangesByType.get(glyphType);
          if (!list) {
            list = [];
            glyphRangesByType.set(glyphType, list);
          }
          list.push(range);
        }

        if (state.showAnyMarginText && visual?.marginText) {
          const barWidth =
            state.showGutterBars && state.rulerPosition === 'besideLineNumber' ? 4 : 2;
          inlineOptions.push({
            range,
            hoverMessage,
            renderOptions: {
              before: {
                contentText: visual.marginText,
                backgroundColor: tintRgba,
                color: new vscode.ThemeColor('editorCodeLens.foreground'),
                border: `solid; border-width: 0 0 0 ${barWidth}px; border-color: ${solidHex}`,
                margin: '0 8px 0 0',
                textDecoration: 'none; padding: 0 4px; font-style: normal;',
              },
            },
          });
        } else if (state.showGutterBars && state.rulerPosition === 'besideLineNumber') {
          const height = shape === 'middle' ? '100%' : shape === 'single' ? '86%' : '93%';
          const barColor =
            isUncommitted && state.uncommittedStyle === 'subtle'
              ? 'rgba(110, 178, 148, 0.42)'
              : solidHex;
          inlineOptions.push({
            range,
            hoverMessage,
            renderOptions: {
              before: {
                contentText: '\u00A0',
                width: '5px',
                height,
                margin: '0 8px 0 0',
                backgroundColor: barColor,
                textDecoration: 'none;',
              },
            },
          });
        }
      }
    }

    if (inlineOptions.length > 0 || state.hasInlineDecorations) {
      editor.setDecorations(this.inlineRulerDecorationType, inlineOptions);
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
    isUncommitted: boolean,
    shape: GutterSegmentShape
  ): vscode.TextEditorDecorationType {
    const poolKey = `${shape}:${solidHex}:${isUncommitted ? '1' : '0'}`;
    const existing = this.glyphTypePool.get(poolKey);
    if (existing) {
      this.glyphTypePool.delete(poolKey);
      this.glyphTypePool.set(poolKey, existing);
      return existing;
    }

    const iconUri = vscode.Uri.parse(
      buildGutterBarSvgDataUri(solidHex, isUncommitted, shape)
    );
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
      editor.setDecorations(this.inlineRulerDecorationType, []);
    }
    for (const glyphType of state.activeGlyphTypes) {
      editor.setDecorations(glyphType, []);
    }
    if (state.lastHighlightedHash !== undefined) {
      editor.setDecorations(this.sameCommitDecorationType, []);
    }
    this.editorStates.delete(uriKey);
  }

  public dispose(): void {
    for (const timer of this.editTimers.values()) {
      clearTimeout(timer);
    }
    this.editTimers.clear();

    for (const timer of this.scrollTimers.values()) {
      clearTimeout(timer);
    }
    this.scrollTimers.clear();

    this.editorStates.clear();
    this.activeUris.clear();

    for (const decoType of this.glyphTypePool.values()) {
      decoType.dispose();
    }
    this.glyphTypePool.clear();
    this.inlineRulerDecorationType.dispose();
    this.sameCommitDecorationType.dispose();
  }
}
