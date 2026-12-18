import * as vscode from 'vscode';
import { CommitRevisionInfo } from '../git/types';
import { formatExactDate, formatTimestamp } from './formatter';

/**
 * Builds an Eclipse-style rich Markdown hover card for a commit revision,
 * including clickable command links for inspecting diffs, opening the file at that revision, and copying the hash.
 */
export function buildRevisionHoverCard(
  commit: CommitRevisionInfo,
  fileUri: vscode.Uri,
  lineNumber: number
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = true;
  md.supportHtml = false;

  if (commit.isUncommitted) {
    md.appendMarkdown(`$(git-dirty) **Uncommitted Local Changes**\n\n`);
    md.appendMarkdown(`Line ${lineNumber} has not been committed to Git yet.`);
    return md;
  }

  const relDate = formatTimestamp(commit.authorTime, 'relative');
  const relDisplay = relDate === 'now' ? 'just now' : `${relDate} ago`;
  const exactDate = formatExactDate(commit.authorTime);
  const authorEmailPart = commit.authorEmail ? ` &lt;${escapeMarkdown(commit.authorEmail)}&gt;` : '';

  md.appendMarkdown(
    `$(git-commit) **Revision \`${commit.shortHash}\`** &nbsp;•&nbsp; *${relDisplay}*\n\n`
  );
  md.appendMarkdown(
    `**Author:** ${escapeMarkdown(commit.author)}${authorEmailPart}  \n`
  );
  md.appendMarkdown(`**Date:** ${escapeMarkdown(exactDate)}  \n`);
  md.appendMarkdown(`**Commit:** \`${commit.hash}\`\n\n`);
  md.appendMarkdown(`---\n\n`);

  const messageText = (commit.fullMessage || commit.summary || '(no commit message)').trim();
  const messageLines = messageText.split(/\r?\n/).map((l) => escapeMarkdown(l));
  md.appendMarkdown(`${messageLines.join('  \n')}\n\n`);

  const argPayload = encodeURIComponent(
    JSON.stringify({
      uri: fileUri.toString(),
      hash: commit.hash,
      line: lineNumber,
    })
  );

  md.appendMarkdown(`---\n\n`);
  md.appendMarkdown(
    `[$(diff) Show Commit Diff](command:eclipseRevisionInfo.showCommitDiff?${argPayload}) ` +
      `&nbsp;|&nbsp; ` +
      `[$(file-code) Open at Revision](command:eclipseRevisionInfo.openFileAtRevision?${argPayload}) ` +
      `&nbsp;|&nbsp; ` +
      `[$(git-compare) Compare](command:eclipseRevisionInfo.compareWithRevision?${argPayload}) ` +
      `&nbsp;|&nbsp; ` +
      `[$(copy) Copy Hash](command:eclipseRevisionInfo.copyCommitHash?${argPayload})`
  );

  return md;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}
