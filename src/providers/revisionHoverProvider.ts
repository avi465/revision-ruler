import * as vscode from 'vscode';
import { buildRevisionHoverCard } from '../decorations/hoverBuilder';
import { RevisionDecorator } from '../decorations/revisionDecorator';
import { findLineInRuns } from '../git/blameParser';

/**
 * Line hover provider (active whenever Revision Information is enabled for a file).
 * Hovering any line — including right beside the gutter bar at column 0 — displays
 * the commit hover card lazily without slowing down toggle or scroll rendering.
 */
export class RevisionHoverProvider implements vscode.HoverProvider {
  private lastCacheKey = '';
  private lastHover: vscode.Hover | undefined;

  constructor(private readonly decorator: RevisionDecorator) {}

  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | undefined {
    if (!this.decorator.isActive(document.uri)) {
      return undefined;
    }

    const blame = this.decorator.getBlameResult(document.uri);
    if (!blame) {
      return undefined;
    }

    const lineNumber = position.line + 1;
    const lineBlame = findLineInRuns(blame.runs, lineNumber);
    if (!lineBlame || lineBlame.commit.isUncommitted) {
      return undefined;
    }

    const lineRange = document.lineAt(position.line).range;
    const commit = lineBlame.commit;
    const cacheKey = `${document.uri.toString()}:${lineNumber}:${commit.hash}`;
    if (this.lastCacheKey === cacheKey && this.lastHover) {
      return this.lastHover;
    }

    const hover = new vscode.Hover(
      buildRevisionHoverCard(commit, document.uri, lineNumber),
      lineRange
    );
    this.lastCacheKey = cacheKey;
    this.lastHover = hover;
    return hover;
  }
}
