import { BlameRun, CommitRevisionInfo } from './types';

const MAX_MYERS_EDIT_DISTANCE = 2000;

/**
 * Computes a 1-based line mapping from `currentLines` -> `headLines` using:
 * 1) O(N) common prefix & suffix trimming
 * 2) Integer line interning
 * 3) Myers O((M+N)*D) diff on the changed middle slice
 *
 * Returns an Int32Array of length `currentLines.length`:
 * - `mapping[i] > 0`: 1-based line number in `headLines` (unchanged line)
 * - `mapping[i] === 0`: added or modified line in `currentLines`
 */
export function computeLineMapping(
  headLines: readonly string[],
  currentLines: readonly string[]
): Int32Array {
  const n = headLines.length;
  const m = currentLines.length;
  const mapping = new Int32Array(m);

  // 1. Trim identical prefix
  let prefix = 0;
  const minLen = n < m ? n : m;
  while (prefix < minLen && headLines[prefix] === currentLines[prefix]) {
    mapping[prefix] = prefix + 1;
    prefix++;
  }

  // 2. Trim identical suffix
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    headLines[n - 1 - suffix] === currentLines[m - 1 - suffix]
  ) {
    mapping[m - 1 - suffix] = n - suffix;
    suffix++;
  }

  const midHeadLen = n - prefix - suffix;
  const midCurLen = m - prefix - suffix;

  if (midHeadLen === 0 || midCurLen === 0) {
    return mapping;
  }

  // 3. Intern middle slice lines to 32-bit integers for fast comparison
  const internTable = new Map<string, number>();
  let nextId = 1;
  const a = new Int32Array(midHeadLen);
  const b = new Int32Array(midCurLen);

  for (let i = 0; i < midHeadLen; i++) {
    const s = headLines[prefix + i];
    let id = internTable.get(s);
    if (id === undefined) {
      id = nextId++;
      internTable.set(s, id);
    }
    a[i] = id;
  }

  for (let j = 0; j < midCurLen; j++) {
    const s = currentLines[prefix + j];
    let id = internTable.get(s);
    if (id === undefined) {
      id = nextId++;
      internTable.set(s, id);
    }
    b[j] = id;
  }

  // 4. Myers forward diff with trace for backtracking
  const maxD = Math.min(midHeadLen + midCurLen, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  v[offset + 1] = 0;

  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    // Store only the active diagonal band [-d, d] instead of the entire 2*maxD+1 buffer.
    trace.push(d > 0 ? v.slice(offset - d, offset + d + 1) : new Int32Array(0));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < midHeadLen && y < midCurLen && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;

      if (x >= midHeadLen && y >= midCurLen) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) {
      break;
    }
  }

  if (foundD === -1) {
    // Diff exceeded MAX_MYERS_EDIT_DISTANCE (massive rewrite): leave middle slice unmapped (0)
    return mapping;
  }

  // 5. Backtrack snakes to mark exact matching lines
  let x = midHeadLen;
  let y = midCurLen;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const prevOffset = d;
    const k = x - y;

    let prevK: number;
    if (k === -d || (k !== d && prevV[prevOffset + k - 1] < prevV[prevOffset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }

    const prevX = prevV[prevOffset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      mapping[prefix + y] = prefix + x + 1;
    }

    x = prevX;
    y = prevY;
  }

  // Final d=0 snake
  while (x > 0 && y > 0) {
    x--;
    y--;
    mapping[prefix + y] = prefix + x + 1;
  }

  return mapping;
}

/**
 * Splits text into lines identically across CRLF/LF without allocating giant regexes.
 */
export function splitLinesFast(text: string): string[] {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 0 && line.charCodeAt(line.length - 1) === 13) {
      lines[i] = line.slice(0, line.length - 1);
    }
  }
  // Remove trailing empty line produced by final newline so line count matches git blame
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Maps cached `HEAD` `BlameRun[]` onto the current working buffer in O(N + K) time
 * using the `Int32Array` line mapping. Added/modified lines (`mapping[i] === 0`) are
 * assigned `uncommittedCommit`.
 */
export function mapBlameRunsToWorking(
  headRuns: readonly BlameRun[],
  mapping: Int32Array,
  uncommittedCommit: CommitRevisionInfo
): BlameRun[] {
  const mappedRuns: BlameRun[] = [];
  if (mapping.length === 0) {
    return mappedRuns;
  }

  // Two-pointer / binary-search lookup into headRuns
  let runIdx = 0;
  const numRuns = headRuns.length;

  const findCommitAtHeadLine = (
    headLine: number
  ): { commit: CommitRevisionInfo; origLine: number } | undefined => {
    if (numRuns === 0) {
      return undefined;
    }
    if (
      runIdx < numRuns &&
      headLine >= headRuns[runIdx].startLine &&
      headLine <= headRuns[runIdx].endLine
    ) {
      const r = headRuns[runIdx];
      return { commit: r.commit, origLine: r.origStartLine + (headLine - r.startLine) };
    }
    // Advance sequentially if monotonic (common case)
    if (runIdx < numRuns && headLine > headRuns[runIdx].endLine) {
      while (runIdx < numRuns && headRuns[runIdx].endLine < headLine) {
        runIdx++;
      }
      if (runIdx < numRuns && headLine >= headRuns[runIdx].startLine) {
        const r = headRuns[runIdx];
        return { commit: r.commit, origLine: r.origStartLine + (headLine - r.startLine) };
      }
    }
    // Binary search fallback for out-of-order moves
    let lo = 0;
    let hi = numRuns - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const r = headRuns[mid];
      if (headLine < r.startLine) {
        hi = mid - 1;
      } else if (headLine > r.endLine) {
        lo = mid + 1;
      } else {
        runIdx = mid;
        return { commit: r.commit, origLine: r.origStartLine + (headLine - r.startLine) };
      }
    }
    return undefined;
  };

  for (let i = 0; i < mapping.length; i++) {
    const curLine = i + 1;
    const headLine = mapping[i];

    let commit = uncommittedCommit;
    let origLine = curLine;

    if (headLine > 0) {
      const hit = findCommitAtHeadLine(headLine);
      if (hit) {
        commit = hit.commit;
        origLine = hit.origLine;
      }
    }

    const last = mappedRuns.length > 0 ? mappedRuns[mappedRuns.length - 1] : undefined;
    if (last && last.commit.hash === commit.hash && last.endLine + 1 === curLine) {
      last.endLine = curLine;
    } else {
      mappedRuns.push({
        startLine: curLine,
        endLine: curLine,
        origStartLine: origLine,
        commit,
      });
    }
  }

  return mappedRuns;
}
