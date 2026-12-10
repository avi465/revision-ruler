import * as vscode from 'vscode';
import { RevisionDecorator } from './decorations/revisionDecorator';
import { findLineInRuns } from './git/blameParser';
import { GitService } from './git/gitService';
import { ColorMode } from './git/types';
import { BlameWorkerClient } from './git/workerClient';
import {
  DIFF_SCHEME,
  FILE_SCHEME,
  RevisionContentProvider,
} from './providers/revisionContentProvider';
import { RevisionHoverProvider } from './providers/revisionHoverProvider';
import { StatusBarController } from './providers/statusBarController';

interface RevisionCommandArg {
  uri?: string | vscode.Uri;
  hash?: string;
  line?: number;
  /** Passed by VS Code `editor/lineNumber/context` right-click menu */
  lineNumber?: number;
}

export function activate(context: vscode.ExtensionContext): void {
  const gitService = new GitService();
  const workerClient = new BlameWorkerClient();
  const decorator = new RevisionDecorator(workerClient);
  const statusBar = new StatusBarController(decorator);
  const contentProvider = new RevisionContentProvider(gitService);
  const hoverProvider = new RevisionHoverProvider(decorator);

  context.subscriptions.push(
    workerClient,
    decorator,
    statusBar,
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, contentProvider),
    vscode.workspace.registerTextDocumentContentProvider(FILE_SCHEME, contentProvider),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, hoverProvider)
  );

  // Command: Toggle Revision Information
  context.subscriptions.push(
    vscode.commands.registerCommand('eclipseRevisionInfo.toggle', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }
      await decorator.toggle(editor);
      statusBar.update(editor);
    })
  );

  // Command: Show Revision Information
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'eclipseRevisionInfo.show',
      async (arg?: RevisionCommandArg | vscode.Uri) => {
        const editor = await resolveTargetEditor(arg);
        if (!editor) {
          return;
        }
        await decorator.enableForEditor(editor, true, false);
        statusBar.update(editor);
      }
    )
  );

  // Command: Hide Revision Information
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'eclipseRevisionInfo.hide',
      async (arg?: RevisionCommandArg | vscode.Uri) => {
        const editor = await resolveTargetEditor(arg);
        if (!editor) {
          return;
        }
        decorator.disableForEditor(editor);
        statusBar.update(editor);
      }
    )
  );

  // Command: Refresh Revision Information
  context.subscriptions.push(
    vscode.commands.registerCommand('eclipseRevisionInfo.refresh', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }
      await decorator.refreshEditor(editor, true);
      statusBar.update(editor);
    })
  );

  // Command: Switch Coloring Mode via QuickPick
  context.subscriptions.push(
    vscode.commands.registerCommand('eclipseRevisionInfo.setColorMode', async () => {
      const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
      const current = config.get<ColorMode>('colorMode', 'author');

      const items: Array<vscode.QuickPickItem & { mode: ColorMode }> = [
        {
          label: '$(person) Color by Author',
          description: current === 'author' ? '(Current)' : '',
          detail: 'Assign a distinct color per author.',
          mode: 'author',
        },
        {
          label: '$(history) Color by Author & Date (Combined)',
          description: current === 'combined' ? '(Current)' : '',
          detail: 'Distinct hue per author, shaded by commit age.',
          mode: 'combined',
        },
        {
          label: '$(flame) Color by Date (Age Heatmap)',
          description: current === 'date' ? '(Current)' : '',
          detail: 'Cool-to-warm age gradient across commits.',
          mode: 'date',
        },
        {
          label: '$(git-commit) Color by Commit',
          description: current === 'commit' ? '(Current)' : '',
          detail: 'Assign a distinct color per commit cluster.',
          mode: 'commit',
        },
      ];

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select Eclipse Revision Coloring Mode',
      });
      if (!picked) {
        return;
      }

      await setColorMode(decorator, picked.mode);
    })
  );

  // Coloring mode commands
  context.subscriptions.push(
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByAuthor', () =>
      setColorMode(decorator, 'author')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByAuthorActive', () =>
      setColorMode(decorator, 'author')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByCombined', () =>
      setColorMode(decorator, 'combined')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByCombinedActive', () =>
      setColorMode(decorator, 'combined')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByDate', () =>
      setColorMode(decorator, 'date')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByDateActive', () =>
      setColorMode(decorator, 'date')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByCommit', () =>
      setColorMode(decorator, 'commit')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.colorByCommitActive', () =>
      setColorMode(decorator, 'commit')
    )
  );

  // Dynamic Show / Hide margin field & highlight commands
  context.subscriptions.push(
    vscode.commands.registerCommand('eclipseRevisionInfo.showRevisionId', () =>
      setBoolSetting(decorator, 'showRevisionId', true, 'Revision IDs in margin: Shown')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.hideRevisionId', () =>
      setBoolSetting(decorator, 'showRevisionId', false, 'Revision IDs in margin: Hidden')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.showAuthor', () =>
      setBoolSetting(decorator, 'showAuthor', true, 'Author name in margin: Shown')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.hideAuthor', () =>
      setBoolSetting(decorator, 'showAuthor', false, 'Author name in margin: Hidden')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.showDate', () =>
      setBoolSetting(decorator, 'showDate', true, 'Commit date in margin: Shown')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.hideDate', () =>
      setBoolSetting(decorator, 'showDate', false, 'Commit date in margin: Hidden')
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.enableHighlightSameCommit', () =>
      setBoolSetting(
        decorator,
        'highlightSameCommit',
        true,
        'Same-commit line highlight: Enabled'
      )
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.disableHighlightSameCommit', () =>
      setBoolSetting(
        decorator,
        'highlightSameCommit',
        false,
        'Same-commit line highlight: Disabled'
      )
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.enableLineHover', () =>
      setBoolSetting(
        decorator,
        'showLineHover',
        true,
        'Revision hover on code lines: Enabled'
      )
    ),
    vscode.commands.registerCommand('eclipseRevisionInfo.disableLineHover', () =>
      setBoolSetting(
        decorator,
        'showLineHover',
        false,
        'Revision hover on code lines: Disabled'
      )
    )
  );

  // Command: Show Commit Diff
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'eclipseRevisionInfo.showCommitDiff',
      async (arg?: RevisionCommandArg) => {
        const resolved = await resolveRevisionTarget(decorator, workerClient, arg);
        if (!resolved || resolved.isUncommitted) {
          vscode.window.showInformationMessage(
            'No committed revision found for the selected line.'
          );
          return;
        }
        const diffUri = RevisionContentProvider.createCommitDiffUri(
          resolved.repoRoot,
          resolved.hash
        );
        const doc = await vscode.workspace.openTextDocument(diffUri);
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    )
  );

  // Command: Open File at Revision
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'eclipseRevisionInfo.openFileAtRevision',
      async (arg?: RevisionCommandArg) => {
        const resolved = await resolveRevisionTarget(decorator, workerClient, arg);
        if (!resolved || resolved.isUncommitted) {
          vscode.window.showInformationMessage(
            'No committed revision found for the selected line.'
          );
          return;
        }
        const revUri = RevisionContentProvider.createFileAtRevisionUri(
          resolved.repoRoot,
          resolved.hash,
          resolved.revisionPath
        );
        const doc = await vscode.workspace.openTextDocument(revUri);
        const openedEditor = await vscode.window.showTextDocument(doc, { preview: true });
        if (resolved.originalLine && resolved.originalLine > 0) {
          const pos = new vscode.Position(resolved.originalLine - 1, 0);
          openedEditor.selection = new vscode.Selection(pos, pos);
          openedEditor.revealRange(
            new vscode.Range(pos, pos),
            vscode.TextEditorRevealType.InCenterIfOutsideViewport
          );
        }
      }
    )
  );

  // Command: Compare Current File with Revision
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'eclipseRevisionInfo.compareWithRevision',
      async (arg?: RevisionCommandArg) => {
        const resolved = await resolveRevisionTarget(decorator, workerClient, arg);
        if (!resolved || resolved.isUncommitted) {
          vscode.window.showInformationMessage(
            'No committed revision found for the selected line.'
          );
          return;
        }
        const revUri = RevisionContentProvider.createFileAtRevisionUri(
          resolved.repoRoot,
          resolved.hash,
          resolved.revisionPath
        );
        const shortHash = resolved.hash.slice(0, 7);
        const title = `${resolved.revisionPath} (${shortHash}) ↔ Working Copy`;
        await vscode.commands.executeCommand(
          'vscode.diff',
          revUri,
          resolved.fileUri,
          title
        );
      }
    )
  );

  // Command: Copy Commit Hash
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'eclipseRevisionInfo.copyCommitHash',
      async (arg?: RevisionCommandArg) => {
        const resolved = await resolveRevisionTarget(decorator, workerClient, arg);
        if (!resolved || resolved.isUncommitted) {
          vscode.window.showInformationMessage(
            'No committed revision hash to copy for this line.'
          );
          return;
        }
        await vscode.env.clipboard.writeText(resolved.hash);
        vscode.window.setStatusBarMessage(
          `Copied commit hash ${resolved.hash.slice(0, 7)}`,
          3000
        );
      }
    )
  );

  // Event: Active editor changed
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(async (editor) => {
      decorator.syncActiveContextKey(editor);
      if (editor) {
        const autoEnable = vscode.workspace
          .getConfiguration('eclipseRevisionInfo')
          .get<boolean>('autoEnable', false);

        if (autoEnable && !decorator.isActive(editor.document.uri)) {
          await decorator.enableForEditor(editor, false, false);
        } else if (decorator.isActive(editor.document.uri)) {
          await decorator.refreshEditor(editor, false);
        }
      }
      statusBar.update(editor);
    })
  );

  // Event: Scroll / viewport changed -> strict 20-line overscan window
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
      if (decorator.isActive(event.textEditor.document.uri)) {
        decorator.handleVisibleRangesChange(event.textEditor);
      }
    })
  );

  // Event: Cursor / selection moved -> O(1) same-commit highlight & status bar
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (decorator.isActive(event.textEditor.document.uri)) {
        decorator.updateSameCommitHighlight(event.textEditor);
        statusBar.update(event.textEditor);
      }
    })
  );

  // Event: Live edits -> Worker thread Myers diff against cached HEAD (zero git spawns)
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (decorator.isActive(event.document.uri) && event.contentChanges.length > 0) {
        decorator.handleTextDocumentChange(event.document, (editor) => {
          statusBar.update(editor);
        });
      }
    })
  );

  // Event: Document closed -> release state
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((doc) => {
      decorator.disposeForUri(doc.uri);
    })
  );

  // Event: Configuration changed -> sync context keys & re-render active editors
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration('eclipseRevisionInfo')) {
        decorator.syncSettingContextKeys();
        const forceGit = event.affectsConfiguration('eclipseRevisionInfo.ignoreWhitespace');
        await decorator.refreshAllVisibleEditors(forceGit);
        statusBar.update(vscode.window.activeTextEditor);
      }
    })
  );

  // Initial context keys
  decorator.syncSettingContextKeys();
  const initialEditor = vscode.window.activeTextEditor;
  decorator.syncActiveContextKey(initialEditor);
  if (initialEditor) {
    const autoEnable = vscode.workspace
      .getConfiguration('eclipseRevisionInfo')
      .get<boolean>('autoEnable', false);
    if (autoEnable) {
      void decorator.enableForEditor(initialEditor, false, false).then(() => {
        statusBar.update(initialEditor);
      });
    }
  }
}

export function deactivate(): void {
  // Subscriptions (including workerClient) are disposed automatically by VS Code
}

async function setColorMode(decorator: RevisionDecorator, mode: ColorMode): Promise<void> {
  const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
  await config.update('colorMode', mode, vscode.ConfigurationTarget.Global);
  decorator.syncSettingContextKeys();
  await decorator.refreshAllVisibleEditors(false);
  vscode.window.setStatusBarMessage(`Revision coloring: ${mode}`, 2500);
}

async function setBoolSetting(
  decorator: RevisionDecorator,
  settingKey: string,
  value: boolean,
  statusMsg: string
): Promise<void> {
  const config = vscode.workspace.getConfiguration('eclipseRevisionInfo');
  await config.update(settingKey, value, vscode.ConfigurationTarget.Global);
  decorator.syncSettingContextKeys();
  await decorator.refreshAllVisibleEditors(false);
  vscode.window.setStatusBarMessage(statusMsg, 2500);
}

async function resolveTargetEditor(
  arg?: RevisionCommandArg | vscode.Uri
): Promise<vscode.TextEditor | undefined> {
  const uri = extractUri(arg);
  if (uri) {
    const match = vscode.window.visibleTextEditors.find(
      (e) => e.document.uri.toString() === uri.toString()
    );
    if (match) {
      return match;
    }
  }
  return vscode.window.activeTextEditor;
}

function extractUri(arg?: RevisionCommandArg | vscode.Uri): vscode.Uri | undefined {
  if (!arg) {
    return undefined;
  }
  if (arg instanceof vscode.Uri) {
    return arg;
  }
  if (arg.uri instanceof vscode.Uri) {
    return arg.uri;
  }
  if (typeof arg.uri === 'string') {
    return vscode.Uri.parse(arg.uri);
  }
  return undefined;
}

interface ResolvedTarget {
  fileUri: vscode.Uri;
  repoRoot: string;
  revisionPath: string;
  hash: string;
  isUncommitted: boolean;
  originalLine?: number;
}

async function resolveRevisionTarget(
  decorator: RevisionDecorator,
  workerClient: BlameWorkerClient,
  arg?: RevisionCommandArg
): Promise<ResolvedTarget | null> {
  let fileUri: vscode.Uri | undefined = extractUri(arg);
  let lineNumber: number | undefined = arg?.line ?? arg?.lineNumber;

  if (!fileUri && vscode.window.activeTextEditor) {
    fileUri = vscode.window.activeTextEditor.document.uri;
  }

  if (lineNumber === undefined && vscode.window.activeTextEditor) {
    const editor = vscode.window.activeTextEditor;
    if (!fileUri || editor.document.uri.toString() === fileUri.toString()) {
      lineNumber = editor.selection.active.line + 1;
    }
  }

  if (!fileUri || fileUri.scheme !== 'file') {
    return null;
  }

  let blame = decorator.getBlameResult(fileUri);
  if (!blame) {
    const ignoreWhitespace = vscode.workspace
      .getConfiguration('eclipseRevisionInfo')
      .get<boolean>('ignoreWhitespace', false);
    const loaded = await workerClient.loadHeadBlame(
      fileUri.fsPath,
      undefined,
      ignoreWhitespace,
      false
    );
    if (!loaded) {
      return null;
    }
    blame = loaded;
  }

  if (arg?.hash) {
    const commit = blame.commits.get(arg.hash);
    const lineInfo = lineNumber ? findLineInRuns(blame.runs, lineNumber) : undefined;
    return {
      fileUri,
      repoRoot: blame.repoRoot,
      revisionPath: commit?.filename || blame.relativePath,
      hash: arg.hash,
      isUncommitted: /^0+$/.test(arg.hash),
      originalLine: lineInfo?.originalLine,
    };
  }

  if (lineNumber === undefined) {
    return null;
  }

  const lineInfo = findLineInRuns(blame.runs, lineNumber);
  if (!lineInfo) {
    return null;
  }

  return {
    fileUri,
    repoRoot: blame.repoRoot,
    revisionPath: lineInfo.commit.filename || blame.relativePath,
    hash: lineInfo.commit.hash,
    isUncommitted: lineInfo.commit.isUncommitted,
    originalLine: lineInfo.originalLine,
  };
}
