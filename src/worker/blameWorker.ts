import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { parentPort } from 'worker_threads';
import { parsePorcelainBlame, UNCOMMITTED_HASH } from '../git/blameParser';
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
  headNormalizedText: string;
  headLines: string[];
  headBlame: FileBlameResult;
}

const repoRootCache = new Map<string, string | null>();
const fileCache = new Map<string, WorkerCacheEntry>();

if (parentPort) {
  parentPort.on('message', (msg: WorkerRequest) => {
    void handleMessage(msg).then((res) => {
      parentPort?.postMessage(res);
    });
  });
}

async function handleMessage(msg: WorkerRequest): Promise<WorkerResponse> {
  try {
    if (msg.type === 'invalidate') {
      if (msg.filePath) {
        fileCache.delete(path.normalize(msg.filePath));
      } else {
        fileCache.clear();
      }
      return { id: msg.id, result: null };
    }

    if (msg.type === 'loadHeadBlame') {
      const result = await loadHeadBlame(
        msg.filePath,
        msg.currentText,
        msg.ignoreWhitespace,
        msg.forceRefresh
      );
      return { id: msg.id, result };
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
  forceRefresh = false
): Promise<FileBlameResult | null> {
  const normalizedPath = path.normalize(filePath);
  const repoRoot = await getRepoRoot(normalizedPath);
  if (!repoRoot) {
    return null;
  }

  let headHash: string;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    headHash = stdout.trim();
  } catch {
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
    let rawHeadContent: string;
    const [blameSettled, showSettled] = await Promise.allSettled([
      execFileAsync('git', blameArgs, { cwd: repoRoot, maxBuffer: MAX_BUFFER_BYTES }),
      execFileAsync('git', ['show', `${headHash}:${relativePath}`], {
        cwd: repoRoot,
        maxBuffer: MAX_BUFFER_BYTES,
      }),
    ]);

    if (blameSettled.status !== 'fulfilled' || showSettled.status !== 'fulfilled') {
      return null;
    }
    rawBlame = blameSettled.value.stdout;
    rawHeadContent = showSettled.value.stdout;

    const headBlame = parsePorcelainBlame(rawBlame, repoRoot, relativePath);
    const headNormalizedText = normalizeLf(rawHeadContent);
    const headLines = splitLinesFast(headNormalizedText);

    entry = {
      repoRoot,
      relativePath,
      headHash,
      ignoreWhitespace,
      headNormalizedText,
      headLines,
      headBlame,
    };
    setBounded(fileCache, normalizedPath, entry, MAX_WORKER_CACHE);
  }

  const workingText =
    currentText !== undefined
      ? currentText
      : await readWorkingTextFallback(normalizedPath);

  return mapEntryToText(entry, workingText);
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

  const normalizedWorking = normalizeLf(workingText);
  if (normalizedWorking === entry.headNormalizedText) {
    return entry.headBlame;
  }

  const workingLines = splitLinesFast(normalizedWorking);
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

async function getRepoRoot(filePath: string): Promise<string | null> {
  const dir = path.dirname(filePath);
  if (repoRootCache.has(dir)) {
    return repoRootCache.get(dir) ?? null;
  }

  let current = dir;
  while (true) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) {
        repoRootCache.set(dir, current);
        return current;
      }
    } catch {
      break;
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

function normalizeLf(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n');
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
