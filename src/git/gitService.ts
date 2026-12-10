import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { parsePorcelainBlame } from './blameParser';
import { FileBlameResult } from './types';

const execFileAsync = promisify(execFile);

const MAX_BUFFER_BYTES = 20 * 1024 * 1024;
const MAX_BLAME_CACHE_ENTRIES = 60;

export interface BlameQueryOptions {
  dirtyContent?: string;
  forceRefresh?: boolean;
  ignoreWhitespace?: boolean;
  lineRange?: { start: number; end: number };
  signal?: AbortSignal;
}

interface CachedBlameEntry {
  blame: FileBlameResult;
  mtimeMs: number;
  ignoreWhitespace: boolean;
}

export class GitService {
  private readonly repoRootCache = new Map<string, string | null>();
  private readonly blameCache = new Map<string, CachedBlameEntry>();

  public invalidateFile(filePath: string): void {
    this.blameCache.delete(path.normalize(filePath));
  }

  public clearCache(): void {
    this.blameCache.clear();
  }

  /**
   * Finds the Git repository root using an instant filesystem walk first (0ms),
   * falling back to `git rev-parse --show-toplevel` only if needed (e.g. linked worktrees).
   */
  public async getRepoRoot(filePath: string): Promise<string | null> {
    const dir = path.dirname(path.normalize(filePath));
    if (this.repoRootCache.has(dir)) {
      return this.repoRootCache.get(dir) ?? null;
    }

    const fastRoot = findGitRootFast(dir);
    if (fastRoot) {
      this.repoRootCache.set(dir, fastRoot);
      return fastRoot;
    }

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--show-toplevel'],
        { cwd: dir, maxBuffer: MAX_BUFFER_BYTES }
      );
      const root = path.normalize(stdout.trim());
      this.repoRootCache.set(dir, root);
      return root;
    } catch {
      this.repoRootCache.set(dir, null);
      return null;
    }
  }

  /**
   * Runs `git blame --porcelain` once and caches by mtimeMs.
   */
  public async getBlameForFile(
    filePath: string,
    options: BlameQueryOptions = {}
  ): Promise<FileBlameResult | null> {
    const {
      dirtyContent,
      forceRefresh = false,
      ignoreWhitespace = false,
      lineRange,
      signal,
    } = options;

    const normalizedPath = path.normalize(filePath);
    const isFullFileQuery = !lineRange && dirtyContent === undefined;

    if (!forceRefresh && isFullFileQuery) {
      const cached = this.blameCache.get(normalizedPath);
      if (cached && cached.ignoreWhitespace === ignoreWhitespace) {
        const mtime = getFileMtimeMs(normalizedPath);
        if (mtime !== -1 && mtime === cached.mtimeMs) {
          return cached.blame;
        }
      }
    }

    const repoRoot = await this.getRepoRoot(normalizedPath);
    if (!repoRoot || signal?.aborted) {
      return null;
    }

    const relativePath = toGitPath(path.relative(repoRoot, normalizedPath));
    const args = ['blame', '--porcelain'];
    if (ignoreWhitespace) {
      args.push('-w');
    }
    if (lineRange) {
      args.push('-L', `${lineRange.start},${lineRange.end}`);
    }
    if (dirtyContent !== undefined) {
      args.push('--contents', '-', '--', relativePath);
    } else {
      args.push('--', relativePath);
    }

    let rawBlame: string;
    try {
      rawBlame = await runGitWithOptionalStdin(args, repoRoot, dirtyContent, signal);
    } catch (err) {
      if (signal?.aborted) {
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /no such path/i.test(msg) ||
        /outside repository/i.test(msg) ||
        /does not have any commits/i.test(msg)
      ) {
        return null;
      }
      throw err;
    }

    if (signal?.aborted) {
      return null;
    }

    const result = parsePorcelainBlame(rawBlame, repoRoot, relativePath);

    if (isFullFileQuery) {
      const mtimeMs = getFileMtimeMs(normalizedPath);
      setBounded(
        this.blameCache,
        normalizedPath,
        { blame: result, mtimeMs, ignoreWhitespace },
        MAX_BLAME_CACHE_ENTRIES
      );
    }

    return result;
  }

  /**
   * Returns the unified diff & commit header for a given commit hash (only invoked on click).
   */
  public async getCommitDiff(repoRoot: string, commitHash: string): Promise<string> {
    const { stdout } = await execFileAsync(
      'git',
      ['show', '--stat=100', '--patch', '--format=fuller', commitHash],
      { cwd: repoRoot, maxBuffer: MAX_BUFFER_BYTES }
    );
    return stdout;
  }

  /**
   * Returns the file content at a specific commit hash (only invoked on click).
   */
  public async getFileAtRevision(
    repoRoot: string,
    commitHash: string,
    relativePath: string
  ): Promise<string> {
    const gitPath = toGitPath(relativePath);
    const { stdout } = await execFileAsync(
      'git',
      ['show', `${commitHash}:${gitPath}`],
      { cwd: repoRoot, maxBuffer: MAX_BUFFER_BYTES }
    );
    return stdout;
  }
}

function getFileMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function findGitRootFast(startDir: string): string | null {
  let current = startDir;
  while (true) {
    const gitPath = path.join(current, '.git');
    try {
      if (fs.existsSync(gitPath)) {
        return current;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function toGitPath(relPath: string): string {
  return relPath.split(path.sep).join('/');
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

function runGitWithOptionalStdin(
  args: string[],
  cwd: string,
  stdinText?: string,
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }

    const child = spawn('git', args, { cwd });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const onAbort = () => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error('Aborted'));
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (settled) {
        return;
      }
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || `git exited with code ${code}`));
      }
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText, 'utf8');
    }
    child.stdin.end();
  });
}
