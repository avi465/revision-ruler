import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findLineInRuns } from '../git/blameParser';
import { BlameWorkerClient } from '../git/workerClient';

describe('BlameWorkerClient integration', () => {
  let tmpRepo: string;
  let sampleFile: string;
  let firstHash: string;
  let secondHash: string;

  before(() => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-worker-test-'));
    sampleFile = path.join(tmpRepo, 'App.java');

    const runGit = (args: string[]) =>
      execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' }).trim();

    runGit(['init']);
    runGit(['config', 'user.name', 'Alice Dev']);
    runGit(['config', 'user.email', 'alice@example.com']);

    fs.writeFileSync(sampleFile, 'class App {\n}\n', 'utf8');
    runGit(['add', 'App.java']);
    runGit(['commit', '-m', 'Initial class']);
    firstHash = runGit(['rev-parse', 'HEAD']);

    runGit(['config', 'user.name', 'Bob Fixer']);
    runGit(['config', 'user.email', 'bob@example.com']);
    fs.writeFileSync(sampleFile, 'class App {\n  void run() {}\n}\n', 'utf8');
    runGit(['add', 'App.java']);
    runGit(['commit', '-m', 'Add run method']);
    secondHash = runGit(['rev-parse', 'HEAD']);
  });

  after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('loads HEAD blame in worker thread and maps realtime edits with zero git spawns', async () => {
    const client = new BlameWorkerClient();
    try {
      const blame = await client.loadHeadBlame(
        sampleFile,
        'class App {\n  void run() {}\n}\n',
        false,
        false
      );
      assert.ok(blame);
      assert.equal(blame.lineCount, 3);
      assert.equal(findLineInRuns(blame.runs, 1)?.commit.hash, firstHash);
      assert.equal(findLineInRuns(blame.runs, 2)?.commit.hash, secondHash);
      assert.equal(findLineInRuns(blame.runs, 3)?.commit.hash, firstHash);

      // Simulate inserting 2 lines before `void run() {}` in realtime
      const editedText = 'class App {\n  // new comment\n\n  void run() {}\n}\n';
      const mapped = await client.mapWorkingText(sampleFile, editedText, false);
      assert.ok(mapped);
      assert.equal(mapped.lineCount, 5);
      assert.equal(findLineInRuns(mapped.runs, 1)?.commit.hash, firstHash);
      assert.equal(findLineInRuns(mapped.runs, 2)?.commit.isUncommitted, true);
      assert.equal(findLineInRuns(mapped.runs, 3)?.commit.isUncommitted, true);
      assert.equal(findLineInRuns(mapped.runs, 4)?.commit.hash, secondHash);
      assert.equal(findLineInRuns(mapped.runs, 5)?.commit.hash, firstHash);

      const partial = await client.loadViewportBlame(sampleFile, 2, 2, false);
      assert.ok(partial);
      assert.equal(findLineInRuns(partial.runs, 2)?.commit.hash, secondHash);

      const untracked = path.join(tmpRepo, 'NewFile.java');
      fs.writeFileSync(untracked, 'class NewFile {}\n', 'utf8');
      const untrackedRes = await client.loadHeadBlame(untracked, undefined, false, false);
      assert.equal(untrackedRes, null);
    } finally {
      await client.disposeAsync();
    }
  });

  it('spawns worker lazily, shuts down when idle, and respawns cleanly on demand', async () => {
    const client = new BlameWorkerClient(120);
    try {
      assert.equal(client.isRunning(), false, 'worker must not spawn on construction');

      client.cancelFile(sampleFile);
      assert.equal(client.isRunning(), false, 'cancelFile must not spawn worker');

      await client.invalidateFile(sampleFile);
      assert.equal(client.isRunning(), false, 'invalidateFile must not spawn worker');

      const blame = await client.loadHeadBlame(sampleFile, undefined, false, false);
      assert.ok(blame);
      assert.equal(client.isRunning(), true, 'worker should be running after request');

      client.setHasActiveEditors(false);
      await new Promise((resolve) => setTimeout(resolve, 260));
      assert.equal(client.isRunning(), false, 'worker should terminate after idle timeout');

      const reloaded = await client.loadHeadBlame(sampleFile, undefined, false, false);
      assert.ok(reloaded);
      assert.equal(client.isRunning(), true, 'worker should respawn seamlessly on next request');
    } finally {
      await client.disposeAsync();
    }
  });
});
