import { BlameRun, CommitRevisionInfo, FileBlameResult, LineBlameInfo } from './types';

export const UNCOMMITTED_HASH = '0000000000000000000000000000000000000000';

export interface ParsedPorcelainWithLines {
  blame: FileBlameResult;
  lines: string[];
}

/**
 * Zero-regex, single-pass `git blame --porcelain` parser that directly produces
 * run-length encoded `BlameRun[]` intervals instead of one object per line.
 */
export function parsePorcelainBlame(
  rawOutput: string,
  repoRoot: string,
  relativePath: string
): FileBlameResult {
  return parsePorcelainScan(
    rawOutput,
    repoRoot,
    relativePath,
    [],
    new Map<string, CommitRevisionInfo>(),
    0
  );
}

/**
 * Parses `git blame --porcelain` while also extracting the exact source lines
 * from `\t<line>` records so callers avoid spawning a separate `git show`.
 */
export function parsePorcelainBlameWithLines(
  rawOutput: string,
  repoRoot: string,
  relativePath: string
): ParsedPorcelainWithLines {
  const lines: string[] = [];
  const blame = parsePorcelainScan(
    rawOutput,
    repoRoot,
    relativePath,
    [],
    new Map<string, CommitRevisionInfo>(),
    0,
    lines
  );
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === undefined) {
      lines[i] = '';
    }
  }
  return { blame, lines };
}

function parsePorcelainScan(
  rawOutput: string,
  repoRoot: string,
  relativePath: string,
  runs: BlameRun[],
  commitsMap: Map<string, CommitRevisionInfo>,
  maxFinalLine: number,
  collectedLines?: string[]
): FileBlameResult {
  const len = rawOutput.length;
  let pos = 0;

  while (pos < len) {
    let eol = rawOutput.indexOf('\n', pos);
    if (eol === -1) {
      eol = len;
    }
    const lineEnd = eol > pos && rawOutput.charCodeAt(eol - 1) === 13 ? eol - 1 : eol;
    const lineStart = pos;
    pos = eol + 1;

    if (lineEnd <= lineStart) {
      continue;
    }

    const sp1 = rawOutput.indexOf(' ', lineStart);
    if (sp1 === -1 || sp1 >= lineEnd) {
      continue;
    }
    const hashLen = sp1 - lineStart;
    if ((hashLen !== 40 && hashLen !== 64) || !isHexSlice(rawOutput, lineStart, sp1)) {
      continue;
    }

    const sp2 = rawOutput.indexOf(' ', sp1 + 1);
    if (sp2 === -1 || sp2 >= lineEnd) {
      continue;
    }
    const sp3 = rawOutput.indexOf(' ', sp2 + 1);
    const finalLineEnd = sp3 !== -1 && sp3 < lineEnd ? sp3 : lineEnd;

    const hash = rawOutput.slice(lineStart, sp1);
    const originalLine = parseFastPositiveInt(rawOutput, sp1 + 1, sp2);
    const finalLine = parseFastPositiveInt(rawOutput, sp2 + 1, finalLineEnd);
    if (originalLine <= 0 || finalLine <= 0) {
      continue;
    }
    if (finalLine > maxFinalLine) {
      maxFinalLine = finalLine;
    }

    const isUncommitted = isAllZeros(hash);

    let commit = commitsMap.get(hash);
    if (!commit) {
      commit = {
        hash,
        shortHash: isUncommitted ? 'working' : hash.slice(0, 7),
        isUncommitted,
        isBoundary: false,
        author: isUncommitted ? 'Uncommitted' : 'Unknown',
        authorEmail: '',
        authorTime: Math.floor(Date.now() / 1000),
        authorTz: '',
        committer: '',
        committerEmail: '',
        committerTime: 0,
        summary: isUncommitted ? 'Uncommitted local changes' : '',
        fullMessage: isUncommitted ? 'Uncommitted local changes' : '',
      };
      commitsMap.set(hash, commit);
    }

    // Consume metadata lines until the source line (starts with '\t')
    while (pos < len) {
      let metaEol = rawOutput.indexOf('\n', pos);
      if (metaEol === -1) {
        metaEol = len;
      }
      const metaEnd =
        metaEol > pos && rawOutput.charCodeAt(metaEol - 1) === 13 ? metaEol - 1 : metaEol;
      const metaStart = pos;
      pos = metaEol + 1;

      if (metaStart < metaEnd && rawOutput.charCodeAt(metaStart) === 9) {
        // '\t' -> reached source line, hunk done
        if (collectedLines) {
          collectedLines[finalLine - 1] = rawOutput.slice(metaStart + 1, metaEnd);
        }
        break;
      }

      const spaceIdx = rawOutput.indexOf(' ', metaStart);
      const keyEnd = spaceIdx !== -1 && spaceIdx < metaEnd ? spaceIdx : metaEnd;
      const key = rawOutput.slice(metaStart, keyEnd);
      const valStart = spaceIdx !== -1 && spaceIdx < metaEnd ? spaceIdx + 1 : metaEnd;
      const value = rawOutput.slice(valStart, metaEnd);

      switch (key) {
        case 'author':
          commit.author = isUncommitted ? 'Uncommitted' : value;
          break;
        case 'author-mail':
          commit.authorEmail = stripAngleBrackets(value);
          break;
        case 'author-time':
          commit.authorTime = Number.parseInt(value, 10) || commit.authorTime;
          break;
        case 'author-tz':
          commit.authorTz = value;
          break;
        case 'committer':
          commit.committer = value;
          break;
        case 'committer-mail':
          commit.committerEmail = stripAngleBrackets(value);
          break;
        case 'committer-time':
          commit.committerTime = Number.parseInt(value, 10) || 0;
          break;
        case 'summary':
          commit.summary = isUncommitted ? 'Uncommitted local changes' : value;
          if (!commit.fullMessage) {
            commit.fullMessage = commit.summary;
          }
          break;
        case 'previous': {
          const prevSpace = value.indexOf(' ');
          if (prevSpace !== -1) {
            commit.previousHash = value.slice(0, prevSpace);
            commit.previousFilename = value.slice(prevSpace + 1);
          }
          break;
        }
        case 'filename':
          commit.filename = value;
          break;
        case 'boundary':
          commit.isBoundary = true;
          break;
      }
    }

    // Run-length merge if contiguous with previous run of same commit
    const lastRun = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (
      lastRun &&
      lastRun.commit.hash === hash &&
      finalLine === lastRun.endLine + 1
    ) {
      lastRun.endLine = finalLine;
    } else {
      runs.push({
        startLine: finalLine,
        endLine: finalLine,
        origStartLine: originalLine,
        commit,
      });
    }
  }

  // Ensure sorted order when `-L` or out-of-order hunks occur
  if (runs.length > 1 && !isSortedRuns(runs)) {
    runs.sort((a, b) => a.startLine - b.startLine);
  }

  let minAuthorTime = Number.POSITIVE_INFINITY;
  let maxAuthorTime = 0;

  for (const commit of commitsMap.values()) {
    if (commit.isUncommitted) {
      continue;
    }
    if (commit.authorTime < minAuthorTime) {
      minAuthorTime = commit.authorTime;
    }
    if (commit.authorTime > maxAuthorTime) {
      maxAuthorTime = commit.authorTime;
    }
  }

  if (!Number.isFinite(minAuthorTime)) {
    const now = Math.floor(Date.now() / 1000);
    minAuthorTime = now;
    maxAuthorTime = now;
  }

  return {
    repoRoot,
    relativePath,
    runs,
    lineCount: maxFinalLine,
    commits: commitsMap,
    minAuthorTime,
    maxAuthorTime,
  };
}

/**
 * Binary search O(log K) for a 1-based line number inside sorted RLE `BlameRun[]`.
 */
export function findLineInRuns(
  runs: readonly BlameRun[],
  line: number
): LineBlameInfo | undefined {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const run = runs[mid];
    if (line < run.startLine) {
      hi = mid - 1;
    } else if (line > run.endLine) {
      lo = mid + 1;
    } else {
      return {
        line,
        originalLine: run.origStartLine + (line - run.startLine),
        commit: run.commit,
      };
    }
  }
  return undefined;
}

/**
 * Returns the index of the first run whose `endLine >= targetLine` (O(log K)).
 */
export function lowerBoundRun(runs: readonly BlameRun[], targetLine: number): number {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs[mid].endLine < targetLine) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Updates RLE `BlameRun[]` in place for a single document edit in O(K) time
 * (K = number of commit runs, typically < 100), avoiding per-line Map rebuilds.
 */
export function applyEditToRuns(
  runs: BlameRun[],
  startLine: number,
  oldEndLine: number,
  newLinesAdded: number,
  uncommittedCommit: CommitRevisionInfo
): BlameRun[] {
  const oldSpan = oldEndLine - startLine;
  const delta = newLinesAdded - oldSpan;
  const newEndLine = startLine + newLinesAdded;
  const result: BlameRun[] = [];
  let insertedUncommitted = false;

  const pushMerged = (run: BlameRun) => {
    if (run.endLine < run.startLine) {
      return;
    }
    const prev = result.length > 0 ? result[result.length - 1] : undefined;
    if (
      prev &&
      prev.commit.hash === run.commit.hash &&
      prev.endLine + 1 === run.startLine
    ) {
      prev.endLine = run.endLine;
    } else {
      result.push(run);
    }
  };

  for (const run of runs) {
    if (run.endLine < startLine) {
      pushMerged({ ...run });
      continue;
    }

    if (run.startLine > oldEndLine) {
      if (!insertedUncommitted) {
        pushMerged({
          startLine,
          endLine: newEndLine,
          origStartLine: startLine,
          commit: uncommittedCommit,
        });
        insertedUncommitted = true;
      }
      pushMerged({
        startLine: run.startLine + delta,
        endLine: run.endLine + delta,
        origStartLine: run.origStartLine,
        commit: run.commit,
      });
      continue;
    }

    // Run overlaps [startLine, oldEndLine]
    if (run.startLine < startLine) {
      pushMerged({
        startLine: run.startLine,
        endLine: startLine - 1,
        origStartLine: run.origStartLine,
        commit: run.commit,
      });
    }

    if (!insertedUncommitted) {
      pushMerged({
        startLine,
        endLine: newEndLine,
        origStartLine: startLine,
        commit: uncommittedCommit,
      });
      insertedUncommitted = true;
    }

    if (run.endLine > oldEndLine) {
      const consumed = oldEndLine - run.startLine + 1;
      pushMerged({
        startLine: oldEndLine + 1 + delta,
        endLine: run.endLine + delta,
        origStartLine: run.origStartLine + consumed,
        commit: run.commit,
      });
    }
  }

  if (!insertedUncommitted) {
    pushMerged({
      startLine,
      endLine: newEndLine,
      origStartLine: startLine,
      commit: uncommittedCommit,
    });
  }

  return result;
}

/**
 * Parses batch full-message output produced by:
 * `git show -s --format=%H%x1f%B%x1e <hashes...>`
 */
export function parseBatchCommitMessages(rawOutput: string): Map<string, string> {
  const messages = new Map<string, string>();
  const records = rawOutput.split('\x1e');

  for (const record of records) {
    const trimmed = record.trim();
    if (!trimmed) {
      continue;
    }
    const sepIdx = trimmed.indexOf('\x1f');
    if (sepIdx === -1) {
      continue;
    }
    const hash = trimmed.slice(0, sepIdx).trim();
    const message = trimmed.slice(sepIdx + 1).trim();
    if (hash && message) {
      messages.set(hash, message);
    }
  }

  return messages;
}

function isSortedRuns(runs: readonly BlameRun[]): boolean {
  for (let i = 1; i < runs.length; i++) {
    if (runs[i].startLine < runs[i - 1].startLine) {
      return false;
    }
  }
  return true;
}

function isHexSlice(str: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    const isDigit = c >= 48 && c <= 57;
    const isLowerHex = c >= 97 && c <= 102;
    if (!isDigit && !isLowerHex) {
      return false;
    }
  }
  return true;
}

function isAllZeros(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) !== 48) {
      return false;
    }
  }
  return str.length > 0;
}

function parseFastPositiveInt(str: string, start: number, end: number): number {
  let num = 0;
  for (let i = start; i < end; i++) {
    const d = str.charCodeAt(i) - 48;
    if (d < 0 || d > 9) {
      return -1;
    }
    num = num * 10 + d;
  }
  return num;
}

function stripAngleBrackets(email: string): string {
  return email.replace(/^<|>$/g, '').trim();
}
