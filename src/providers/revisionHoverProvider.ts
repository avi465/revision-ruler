import * as vscode from 'vscode';
import { buildRevisionHoverCard } from '../decorations/hoverBuilder';
import { RevisionDecorator } from '../decorations/revisionDecorator';
import { findLineInRuns } from '../git/blameParser';

/**
 * Code-line hover provider (only active when `eclipseRevisionInfo.showLineHover` is enabled).
 * Hovering the colored revision bar or margin badge itself is handled directly by
 * `DecorationOptions.hoverMessage` at column 0 without duplicating hover cards.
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

    const showLineHover = vscode.workspace
      .getConfiguration('eclipseRevisionInfo')
      .get<boolean>('showLineHover', false);

    if (!showLineHover) {
      return undefined;
    }
    if (position.character === 0 && this.decorator.hasInlineHoverTarget(document.uri)) {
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

    const commit = lineBlame.commit;
    const cacheKey = `${document.uri.toString()}:${lineNumber}:${commit.hash}`;
    if (this.lastCacheKey === cacheKey && this.lastHover) {
      return this.lastHover;
    }

    const hover = new vscode.Hover(
      buildRevisionHoverCard(commit, document.uri, lineNumber)
    );
    this.lastCacheKey = cacheKey;
    this.lastHover = hover;
    return hover;
  }
}
