import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { parentPort } from 'worker_threads';
import {
  parsePorcelainBlame,
  parsePorcelainBlameWithLines,
  UNCOMMITTED_HASH,
} from '../git/blameParser';
import {
  computeLineMapping,
  mapBlameRunsToWorking,
  splitLinesFast,
} from '../git/lineDiff';
import { CommitRevisionInfo, FileBlameResult } from '../git/types';

const execFileAsync = promisify(execFile);
const MAX_BUFFER_BYTES = 20 * 1024 * 1024;
const MAX_WORKER_CACHE = 40;

export type WorkerRequest =
  | {
      type: 'loadHeadBlame';
      id: number;
      filePath: string;
      currentText?: string;
      ignoreWhitespace: boolean;
      forceRefresh?: boolean;
    }
  | {
      type: 'loadViewportBlame';
      id: number;
      filePath: string;
      startLine: number;
      endLine: number;
      ignoreWhitespace: boolean;
    }
  | {
      type: 'mapWorkingText';
      id: number;
      filePath: string;
      currentText: string;
      ignoreWhitespace: boolean;
    }
  | {
      type: 'invalidate';
      id: number;
      filePath?: string;
    }
  | {
      type: 'cancel';
      id: number;
      filePath?: string;
    };

export type WorkerResponse = {
  id: number;
  result: FileBlameResult | null;
  error?: string;
};

interface WorkerCacheEntry {
  repoRoot: string;
  relativePath: string;
  headHash: string;
  ignoreWhitespace: boolean;
  headLines: string[];
  headBlame: FileBlameResult;
}

const repoRootCache = new Map<string, string | null>();
const fileCache = new Map<string, WorkerCacheEntry>();
const inflightByFile = new Map<string, Set<AbortController>>();

if (parentPort) {
  parentPort.on('message', (msg: WorkerRequest) => {
    if (msg.type === 'cancel') {
      abortInflight(msg.filePath);
      return;
    }
    void handleMessage(msg).then((res) => {
      parentPort?.postMessage(res);
    });
  });
}

function registerAbort(normalizedPath: string, controller: AbortController): void {
  let set = inflightByFile.get(normalizedPath);
  if (!set) {
    set = new Set();
    inflightByFile.set(normalizedPath, set);
  }
  set.add(controller);
}

function unregisterAbort(normalizedPath: string, controller: AbortController): void {
  const set = inflightByFile.get(normalizedPath);
  if (!set) {
    return;
  }
  set.delete(controller);
  if (set.size === 0) {
    inflightByFile.delete(normalizedPath);
  }
}

function abortInflight(filePath?: string): void {
  if (filePath) {
    const normalized = path.normalize(filePath);
    const set = inflightByFile.get(normalized);
    if (!set) {
      return;
    }
    inflightByFile.delete(normalized);
    for (const controller of set) {
      controller.abort();
    }
    return;
  }

  for (const set of inflightByFile.values()) {
    for (const controller of set) {
      controller.abort();
    }
  }
  inflightByFile.clear();
}

async function handleMessage(msg: WorkerRequest): Promise<WorkerResponse> {
  try {
    if (msg.type === 'invalidate') {
      abortInflight(msg.filePath);
      if (msg.filePath) {
        fileCache.delete(path.normalize(msg.filePath));
      } else {
        fileCache.clear();
      }
      return { id: msg.id, result: null };
    }

    if (msg.type === 'loadHeadBlame') {
      const normalizedPath = path.normalize(msg.filePath);
      const controller = new AbortController();
      registerAbort(normalizedPath, controller);
      try {
        const result = await loadHeadBlame(
          msg.filePath,
          msg.currentText,
          msg.ignoreWhitespace,
          msg.forceRefresh,
          controller.signal
        );
        return { id: msg.id, result };
      } finally {
        unregisterAbort(normalizedPath, controller);
      }
    }

    if (msg.type === 'loadViewportBlame') {
      const normalizedPath = path.normalize(msg.filePath);
      const controller = new AbortController();
      registerAbort(normalizedPath, controller);
      try {
        const result = await loadViewportBlame(
          msg.filePath,
          msg.startLine,
          msg.endLine,
          msg.ignoreWhitespace,
          controller.signal
        );
        return { id: msg.id, result };
      } finally {
        unregisterAbort(normalizedPath, controller);
      }
    }

    if (msg.type === 'mapWorkingText') {
      const result = await mapWorkingText(
        msg.filePath,
        msg.currentText,
        msg.ignoreWhitespace
      );
      return { id: msg.id, result };
    }

    return { id: (msg as { id: number }).id, result: null };
  } catch (err) {
    return {
      id: msg.id,
      result: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function loadHeadBlame(
  filePath: string,
  currentText: string | undefined,
  ignoreWhitespace: boolean,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<FileBlameResult | null> {
  if (signal?.aborted) {
    return null;
  }
  const normalizedPath = path.normalize(filePath);
  const repoRoot = await getRepoRoot(normalizedPath);
  if (!repoRoot || signal?.aborted) {
    return null;
  }

  const headHash = await resolveHeadHashFast(repoRoot);
  if (!headHash || signal?.aborted) {
    return null;
  }

  let entry = fileCache.get(normalizedPath);
  if (
    forceRefresh ||
    !entry ||
    entry.headHash !== headHash ||
    entry.ignoreWhitespace !== ignoreWhitespace
  ) {
    const relativePath = path.relative(repoRoot, normalizedPath).split(path.sep).join('/');
    const blameArgs = ['blame', '--porcelain'];
    if (ignoreWhitespace) {
      blameArgs.push('-w');
    }
    blameArgs.push(headHash, '--', relativePath);

    let rawBlame: string;
    try {
      const { stdout } = await execFileAsync('git', blameArgs, {
        cwd: repoRoot,
        maxBuffer: MAX_BUFFER_BYTES,
        signal,
      });
      rawBlame = stdout;
    } catch {
      return null;
    }

    if (signal?.aborted) {
      return null;
    }

    const parsed = parsePorcelainBlameWithLines(rawBlame, repoRoot, relativePath);

    entry = {
      repoRoot,
      relativePath,
      headHash,
      ignoreWhitespace,
      headLines: parsed.lines,
      headBlame: parsed.blame,
    };
    setBounded(fileCache, normalizedPath, entry, MAX_WORKER_CACHE);
  }

  if (signal?.aborted) {
    return null;
  }

  const workingText =
    currentText !== undefined
      ? currentText
      : await readWorkingTextFallback(normalizedPath);

  if (signal?.aborted) {
    return null;
  }

  return mapEntryToText(entry, workingText);
}

export async function loadViewportBlame(
  filePath: string,
  startLine: number,
  endLine: number,
  ignoreWhitespace: boolean,
  signal?: AbortSignal
): Promise<FileBlameResult | null> {
  if (signal?.aborted) {
    return null;
  }
  const normalizedPath = path.normalize(filePath);
  const repoRoot = await getRepoRoot(normalizedPath);
  if (!repoRoot || signal?.aborted) {
    return null;
  }

  const headHash = await resolveHeadHashFast(repoRoot);
  if (!headHash || signal?.aborted) {
    return null;
  }

  const cached = fileCache.get(normalizedPath);
  if (cached && cached.headHash === headHash && cached.ignoreWhitespace === ignoreWhitespace) {
    return cached.headBlame;
  }

  const safeStart = Math.max(1, Math.floor(startLine));
  const safeEnd = Math.max(safeStart, Math.floor(endLine));
  const relativePath = path.relative(repoRoot, normalizedPath).split(path.sep).join('/');
  const blameArgs = ['blame', '--porcelain', '-L', `${safeStart},${safeEnd}`];
  if (ignoreWhitespace) {
    blameArgs.push('-w');
  }
  blameArgs.push(headHash, '--', relativePath);

  try {
    const { stdout } = await execFileAsync('git', blameArgs, {
      cwd: repoRoot,
      maxBuffer: MAX_BUFFER_BYTES,
      signal,
    });
    if (signal?.aborted) {
      return null;
    }
    return parsePorcelainBlame(stdout, repoRoot, relativePath);
  } catch {
    return null;
  }
}

export async function mapWorkingText(
  filePath: string,
  currentText: string,
  ignoreWhitespace: boolean
): Promise<FileBlameResult | null> {
  const normalizedPath = path.normalize(filePath);
  const entry = fileCache.get(normalizedPath);
  if (!entry || entry.ignoreWhitespace !== ignoreWhitespace) {
    return loadHeadBlame(normalizedPath, currentText, ignoreWhitespace, false);
  }
  return mapEntryToText(entry, currentText);
}

function mapEntryToText(
  entry: WorkerCacheEntry,
  workingText: string | undefined
): FileBlameResult {
  if (workingText === undefined) {
    return entry.headBlame;
  }

  const workingLines = splitLinesFast(workingText);
  if (linesEqual(workingLines, entry.headLines)) {
    return entry.headBlame;
  }

  const mapping = computeLineMapping(entry.headLines, workingLines);
  const uncommittedCommit = createUncommittedCommit();
  const mappedRuns = mapBlameRunsToWorking(entry.headBlame.runs, mapping, uncommittedCommit);

  return {
    repoRoot: entry.headBlame.repoRoot,
    relativePath: entry.headBlame.relativePath,
    runs: mappedRuns,
    lineCount: workingLines.length,
    commits: entry.headBlame.commits,
    minAuthorTime: entry.headBlame.minAuthorTime,
    maxAuthorTime: entry.headBlame.maxAuthorTime,
  };
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Resolves `HEAD` commit hash via `.git/HEAD` filesystem reads (~0.1ms) instead of
 * spawning `git rev-parse HEAD` (~60ms on Windows), falling back to git CLI only for
 * worktrees or packed refs not found directly.
 */
async function resolveHeadHashFast(repoRoot: string): Promise<string | null> {
  try {
    const dotGit = path.join(repoRoot, '.git');
    let gitDir = dotGit;
    const stat = await fs.promises.stat(dotGit);
    if (stat.isFile()) {
      const gitFile = (await fs.promises.readFile(dotGit, 'utf8')).trim();
      if (gitFile.startsWith('gitdir:')) {
        gitDir = path.resolve(repoRoot, gitFile.slice(7).trim());
      }
    }

    const headContent = (await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(headContent)) {
      return headContent;
    }
    if (headContent.startsWith('ref:')) {
      const refName = headContent.slice(4).trim();
      const refFile = path.join(gitDir, ...refName.split('/'));
      try {
        const refHash = (await fs.promises.readFile(refFile, 'utf8')).trim();
        if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(refHash)) {
          return refHash;
        }
      } catch {
        // Check packed-refs below
      }
      try {
        const packed = await fs.promises.readFile(path.join(gitDir, 'packed-refs'), 'utf8');
        for (const line of packed.split('\n')) {
          if (!line || line.startsWith('#') || line.startsWith('^')) {
            continue;
          }
          const spaceIdx = line.indexOf(' ');
          if (spaceIdx > 0 && line.slice(spaceIdx + 1).trim() === refName) {
            return line.slice(0, spaceIdx).trim();
          }
        }
      } catch {
        // Fall back to git rev-parse HEAD
      }
    }
  } catch {
    // Fall back to git rev-parse HEAD
  }

  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function getRepoRoot(filePath: string): Promise<string | null> {
  const dir = path.dirname(filePath);
  if (repoRootCache.has(dir)) {
    return repoRootCache.get(dir) ?? null;
  }

  let current = dir;
  while (true) {
    try {
      await fs.promises.access(path.join(current, '.git'));
      repoRootCache.set(dir, current);
      return current;
    } catch {
      // Keep walking upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    const root = path.normalize(stdout.trim());
    repoRootCache.set(dir, root);
    return root;
  } catch {
    repoRootCache.set(dir, null);
    return null;
  }
}

async function readWorkingTextFallback(filePath: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function createUncommittedCommit(): CommitRevisionInfo {
  return {
    hash: UNCOMMITTED_HASH,
    shortHash: 'working',
    isUncommitted: true,
    isBoundary: false,
    author: 'Uncommitted',
    authorEmail: '',
    authorTime: Math.floor(Date.now() / 1000),
    authorTz: '',
    committer: '',
    committerEmail: '',
    committerTime: 0,
    summary: 'Uncommitted local changes',
    fullMessage: 'Uncommitted local changes',
    fullMessageLoaded: true,
  };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}
