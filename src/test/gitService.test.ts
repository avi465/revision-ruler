import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findLineInRuns } from '../git/blameParser';
import { GitService } from '../git/gitService';

describe('GitService integration', () => {
  let tmpRepo: string;
  let sampleFile: string;
  let firstHash: string;
  let secondHash: string;

  before(() => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-rev-test-'));
    sampleFile = path.join(tmpRepo, 'hello.ts');

    const runGit = (args: string[]) =>
      execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' }).trim();

    runGit(['init']);
    runGit(['config', 'user.name', 'Alice Dev']);
    runGit(['config', 'user.email', 'alice@example.com']);

    fs.writeFileSync(sampleFile, 'const a = 1;\nconst b = 2;\n', 'utf8');
    runGit(['add', 'hello.ts']);
    runGit(['commit', '-m', 'Initial commit\n\nWith detailed body']);
    firstHash = runGit(['rev-parse', 'HEAD']);

    runGit(['config', 'user.name', 'Bob Fixer']);
    runGit(['config', 'user.email', 'bob@example.com']);
    fs.writeFileSync(sampleFile, 'const a = 1;\nconst b = 42;\n', 'utf8');
    runGit(['add', 'hello.ts']);
    runGit(['commit', '-m', 'Update b to 42']);
    secondHash = runGit(['rev-parse', 'HEAD']);
  });

  after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  it('loads RLE blame in a single git invocation and hits mtime cache on repeat calls', async () => {
    const service = new GitService();

    const blame = await service.getBlameForFile(sampleFile);
    assert.ok(blame);
    assert.equal(blame.lineCount, 2);

    // Repeat call returns cached object identity while mtime is unchanged
    const cachedBlame = await service.getBlameForFile(sampleFile);
    assert.equal(cachedBlame, blame);

    const line1Commit = findLineInRuns(blame.runs, 1)?.commit;
    assert.ok(line1Commit);
    assert.equal(line1Commit.hash, firstHash);
    assert.equal(line1Commit.summary, 'Initial commit');

    const line2Commit = findLineInRuns(blame.runs, 2)?.commit;
    assert.equal(line2Commit?.hash, secondHash);
    assert.equal(line2Commit?.author, 'Bob Fixer');

    const oldContent = await service.getFileAtRevision(tmpRepo, firstHash, 'hello.ts');
    assert.equal(oldContent.replace(/\r\n/g, '\n'), 'const a = 1;\nconst b = 2;\n');

    const diff = await service.getCommitDiff(tmpRepo, secondHash);
    assert.ok(diff.includes('Update b to 42'));
    assert.ok(diff.includes('-const b = 2;'));
    assert.ok(diff.includes('+const b = 42;'));
  });

  it('handles dirty unsaved buffer contents via --contents -', async () => {
    const service = new GitService();
    const blame = await service.getBlameForFile(sampleFile, {
      dirtyContent: 'const a = 1;\nconst b = 42;\nconst c = 99;\n',
      forceRefresh: true,
    });

    assert.ok(blame);
    assert.equal(blame.lineCount, 3);
    assert.equal(findLineInRuns(blame.runs, 3)?.commit.isUncommitted, true);
  });

  it('respects AbortSignal cancellation cleanly', async () => {
    const service = new GitService();
    const controller = new AbortController();
    controller.abort();

    const result = await service.getBlameForFile(sampleFile, {
      forceRefresh: true,
      signal: controller.signal,
    });
    assert.equal(result, null);
  });

  it('supports viewport lineRange (-L) and returns null for untracked files', async () => {
    const service = new GitService();
    const partial = await service.getBlameForFile(sampleFile, {
      lineRange: { start: 2, end: 2 },
    });
    assert.ok(partial);
    assert.equal(partial.runs.length, 1);
    assert.equal(findLineInRuns(partial.runs, 2)?.commit.hash, secondHash);

    const untrackedFile = path.join(tmpRepo, 'untracked.ts');
    fs.writeFileSync(untrackedFile, 'const z = 0;\n', 'utf8');
    const untrackedResult = await service.getBlameForFile(untrackedFile);
    assert.equal(untrackedResult, null);
  });
});
