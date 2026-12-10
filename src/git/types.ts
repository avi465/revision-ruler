export type ColorMode = 'author' | 'combined' | 'date' | 'commit';

export type RulerPosition = 'glyphMargin' | 'besideLineNumber';

export type UncommittedStyle = 'solid' | 'subtle' | 'none';

export type DateFormatMode = 'relative' | 'iso' | 'local';

export interface MarginDisplayOptions {
  showRevisionId: boolean;
  showAuthor: boolean;
  showDate: boolean;
  authorMaxLength: number;
  dateFormat: DateFormatMode;
}

export interface CommitRevisionInfo {
  /** Full commit hash. */
  hash: string;
  /** Short 7-character commit hash (or 'working' for uncommitted). */
  shortHash: string;
  isUncommitted: boolean;
  isBoundary: boolean;
  author: string;
  authorEmail: string;
  authorTime: number; // Unix seconds
  authorTz: string;
  committer: string;
  committerEmail: string;
  committerTime: number; // Unix seconds
  summary: string;
  /** Full commit message body when lazily loaded; defaults to summary. */
  fullMessage: string;
  fullMessageLoaded?: boolean;
  previousHash?: string;
  previousFilename?: string;
  filename?: string;
}

export interface LineBlameInfo {
  /** 1-based line number in the current file. */
  line: number;
  /** 1-based original line number in that commit. */
  originalLine: number;
  commit: CommitRevisionInfo;
}

/**
 * Run-length encoded contiguous lines sharing the same commit.
 * Sorted by `startLine` ascending and non-overlapping for O(log K) binary search.
 */
export interface BlameRun {
  startLine: number; // 1-based inclusive
  endLine: number;   // 1-based inclusive
  origStartLine: number;
  commit: CommitRevisionInfo;
}

export interface FileBlameResult {
  repoRoot: string;
  relativePath: string;
  /** Sorted, non-overlapping RLE intervals */
  runs: BlameRun[];
  /** Total lines covered by blame */
  lineCount: number;
  commits: Map<string, CommitRevisionInfo>;
  minAuthorTime: number;
  maxAuthorTime: number;
}
