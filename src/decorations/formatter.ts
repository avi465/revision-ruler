import {
  CommitRevisionInfo,
  DateFormatMode,
  MarginDisplayOptions,
} from '../git/types';

/**
 * Formats a Unix timestamp (seconds) into relative, ISO, or locale representation.
 */
export function formatTimestamp(
  unixSeconds: number,
  mode: DateFormatMode,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  if (!unixSeconds || unixSeconds <= 0) {
    return 'unknown';
  }

  const date = new Date(unixSeconds * 1000);
  if (mode === 'iso') {
    return date.toISOString().slice(0, 10);
  }
  if (mode === 'local') {
    return date.toLocaleDateString();
  }

  const diff = Math.max(0, nowSeconds - unixSeconds);
  if (diff < 60) {
    return 'now';
  }
  const minutes = Math.floor(diff / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${days}d`;
  }
  const months = Math.floor(days / 30);
  if (months < 12) {
    return `${months}mo`;
  }
  const years = Math.floor(days / 365);
  return `${years}y`;
}

/**
 * Formats the exact date/time string for hover cards.
 */
export function formatExactDate(unixSeconds: number): string {
  if (!unixSeconds || unixSeconds <= 0) {
    return 'Unknown date';
  }
  return new Date(unixSeconds * 1000).toLocaleString();
}

/**
 * Formats compact Eclipse-style margin columns only for the fields enabled by the user.
 * Returns empty string if all margin text options are disabled (Eclipse default).
 */
export function formatMarginAnnotation(
  commit: CommitRevisionInfo,
  options: MarginDisplayOptions,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  if (!options.showRevisionId && !options.showAuthor && !options.showDate) {
    return '';
  }

  const parts: string[] = [];

  if (options.showRevisionId) {
    parts.push(commit.isUncommitted ? 'working' : commit.shortHash);
  }

  if (options.showAuthor) {
    const rawAuthor = commit.isUncommitted ? 'Local' : commit.author;
    parts.push(truncatePad(rawAuthor, options.authorMaxLength));
  }

  if (options.showDate) {
    const dateWidth = options.dateFormat === 'iso' ? 10 : 4;
    const rawDate = commit.isUncommitted
      ? '*'
      : formatTimestamp(commit.authorTime, options.dateFormat, nowSeconds);
    parts.push(rawDate.padEnd(dateWidth, ' '));
  }

  return parts.join(' ').replace(/ /g, '\u00A0');
}

/**
 * Formats compact GitLens-style end-of-line (`after`) annotation for enabled fields.
 * Uses clean separators without padding spaces so it never disturbs code alignment.
 */
export function formatEndOfLineAnnotation(
  commit: CommitRevisionInfo,
  options: MarginDisplayOptions,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  if (!options.showRevisionId && !options.showAuthor && !options.showDate) {
    return '';
  }

  const parts: string[] = [];

  if (options.showRevisionId) {
    parts.push(commit.isUncommitted ? 'working' : commit.shortHash);
  }

  if (options.showAuthor) {
    const rawAuthor = (commit.isUncommitted ? 'Uncommitted' : commit.author).trim();
    const author =
      rawAuthor.length <= options.authorMaxLength
        ? rawAuthor
        : `${rawAuthor.slice(0, Math.max(1, options.authorMaxLength - 1))}…`;
    parts.push(author);
  }

  if (options.showDate) {
    const rawDate = commit.isUncommitted
      ? 'now'
      : formatTimestamp(commit.authorTime, options.dateFormat, nowSeconds);
    parts.push(rawDate);
  }

  return parts.join(' • ');
}

function truncatePad(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) {
    return clean.padEnd(maxLen, ' ');
  }
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}
