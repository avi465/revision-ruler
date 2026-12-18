import * as vscode from 'vscode';
import { formatExactDate, formatTimestamp } from '../decorations/formatter';
import { RevisionDecorator } from '../decorations/revisionDecorator';
import { findLineInRuns } from '../git/blameParser';

export class StatusBarController implements vscode.Disposable {
  private readonly statusItem: vscode.StatusBarItem;

  constructor(private readonly decorator: RevisionDecorator) {
    this.statusItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusItem.command = 'eclipseRevisionInfo.showCommitDiff';
  }

  public update(editor?: vscode.TextEditor): void {
    if (!editor || !this.decorator.isActive(editor.document.uri)) {
      this.statusItem.hide();
      return;
    }

    const blame = this.decorator.getBlameResult(editor.document.uri);
    if (!blame) {
      this.statusItem.hide();
      return;
    }

    const lineNumber = editor.selection.active.line + 1;
    const lineBlame = findLineInRuns(blame.runs, lineNumber);
    if (!lineBlame) {
      this.statusItem.hide();
      return;
    }

    const commit = lineBlame.commit;
    if (commit.isUncommitted) {
      this.statusItem.text = '$(git-dirty) Uncommitted';
      this.statusItem.tooltip = 'Line has uncommitted local changes';
      this.statusItem.show();
      return;
    }

    const rel = formatTimestamp(commit.authorTime, 'relative');

    this.statusItem.text = `$(git-commit) ${commit.shortHash} • ${commit.author} (${rel})`;
    this.statusItem.tooltip =
      `${commit.summary}\n` +
      `Author: ${commit.author}\n` +
      `Date: ${formatExactDate(commit.authorTime)}\n` +
      `Commit: ${commit.hash}\n\nClick to show commit diff`;
    this.statusItem.show();
  }

  public dispose(): void {
    this.statusItem.dispose();
  }
}
