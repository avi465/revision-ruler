import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyEditToRuns,
  findLineInRuns,
  lowerBoundRun,
  parseBatchCommitMessages,
  parsePorcelainBlame,
  parsePorcelainBlameWithLines,
  UNCOMMITTED_HASH,
} from '../git/blameParser';

describe('parsePorcelainBlame', () => {
  it('merges contiguous commit lines into RLE BlameRun intervals and resolves via binary search', () => {
    const hashA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const hashB = 'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4b5a6f1e2';

    const sample = [
      `${hashA} 1 1 2`,
      'author Alice Dev',
      'author-mail <alice@example.com>',
      'author-time 1700000000',
      'author-tz +0000',
      'committer Alice Dev',
      'committer-mail <alice@example.com>',
      'committer-time 1700000000',
      'committer-tz +0000',
      'summary Initial implementation',
      'filename src/index.ts',
      '\tconst x = 1;',
      `${hashA} 2 2`,
      '\tconst y = 2;',
      `${hashB} 5 3 1`,
      'author Bob Reviewer',
      'author-mail <bob@example.com>',
      'author-time 1705000000',
      'author-tz +0530',
      'committer Bob Reviewer',
      'committer-mail <bob@example.com>',
      'committer-time 1705000000',
      'committer-tz +0530',
      'summary Fix off-by-one bug',
      `previous ${hashA} src/old.ts`,
      'filename src/index.ts',
      '\treturn x + y;',
      `${UNCOMMITTED_HASH} 4 4 1`,
      'author Not Committed Yet',
      'author-mail <not.committed.yet>',
      'author-time 1710000000',
      'author-tz +0000',
      'committer Not Committed Yet',
      'committer-mail <not.committed.yet>',
      'committer-time 1710000000',
      'committer-tz +0000',
      'summary Version of src/index.ts from working tree',
      'filename src/index.ts',
      '\t// wip edit',
    ].join('\n');

    const result = parsePorcelainBlame(sample, '/repo', 'src/index.ts');

    assert.equal(result.lineCount, 4);
    assert.equal(result.runs.length, 3); // lines 1-2 merged into 1 run, line 3, line 4
    assert.equal(result.runs[0].startLine, 1);
    assert.equal(result.runs[0].endLine, 2);
    assert.equal(result.commits.size, 3);
    assert.equal(result.minAuthorTime, 1700000000);
    assert.equal(result.maxAuthorTime, 1705000000);

    const line1 = findLineInRuns(result.runs, 1);
    assert.ok(line1);
    assert.equal(line1.commit.author, 'Alice Dev');
    assert.equal(line1.commit.authorEmail, 'alice@example.com');
    assert.equal(line1.commit.shortHash, 'a1b2c3d');
    assert.equal(line1.commit.summary, 'Initial implementation');

    const line2 = findLineInRuns(result.runs, 2);
    assert.ok(line2);
    assert.equal(line2.commit.hash, hashA);
    assert.equal(line2.originalLine, 2);

    const line3 = findLineInRuns(result.runs, 3);
    assert.ok(line3);
    assert.equal(line3.originalLine, 5);
    assert.equal(line3.commit.previousHash, hashA);
    assert.equal(line3.commit.previousFilename, 'src/old.ts');

    const line4 = findLineInRuns(result.runs, 4);
    assert.ok(line4);
    assert.equal(line4.commit.isUncommitted, true);
    assert.equal(line4.commit.shortHash, 'working');
    assert.equal(line4.commit.author, 'Uncommitted');

    assert.equal(lowerBoundRun(result.runs, 3), 1);
    assert.equal(findLineInRuns(result.runs, 99), undefined);
  });

  it('extracts source lines cleanly in parsePorcelainBlameWithLines without extra git show', () => {
    const hashA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const sample = [
      `${hashA} 1 1 3`,
      'author Alice Dev',
      'author-mail <alice@example.com>',
      'author-time 1700000000',
      'author-tz +0000',
      'committer Alice Dev',
      'committer-mail <alice@example.com>',
      'committer-time 1700000000',
      'committer-tz +0000',
      'summary Init',
      'filename src/index.ts',
      '\tline one',
      `${hashA} 2 2`,
      '\t',
      `${hashA} 3 3`,
      '\tline three',
    ].join('\n');

    const { blame, lines } = parsePorcelainBlameWithLines(sample, '/repo', 'src/index.ts');
    assert.equal(blame.lineCount, 3);
    assert.deepEqual(lines, ['line one', '', 'line three']);
  });

  it('splits and shifts RLE runs cleanly during live edits via applyEditToRuns', () => {
    const hashA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const commitA = {
      hash: hashA,
      shortHash: 'a1b2c3d',
      isUncommitted: false,
      isBoundary: false,
      author: 'Alice',
      authorEmail: 'a@x.com',
      authorTime: 1000,
      authorTz: '+0000',
      committer: 'Alice',
      committerEmail: 'a@x.com',
      committerTime: 1000,
      summary: 'init',
      fullMessage: 'init',
    };
    const uncommitted = {
      ...commitA,
      hash: UNCOMMITTED_HASH,
      shortHash: 'working',
      isUncommitted: true,
      author: 'Uncommitted',
    };

    const runs = [{ startLine: 1, endLine: 5, origStartLine: 1, commit: commitA }];
    // Insert 2 new lines at line 3
    const updated = applyEditToRuns(runs, 3, 3, 2, uncommitted);

    assert.equal(updated.length, 3);
    assert.deepEqual(
      updated.map((r) => [r.startLine, r.endLine, r.commit.isUncommitted]),
      [
        [1, 2, false],
        [3, 5, true],
        [6, 7, false],
      ]
    );
    assert.equal(findLineInRuns(updated, 6)?.originalLine, 4);

    // Pure line append after line 2 (startLine = 3, oldEndLine = 2, delta = +1)
    const appended = applyEditToRuns(runs, 3, 2, 0, uncommitted);
    assert.deepEqual(
      appended.map((r) => [r.startLine, r.endLine, r.commit.isUncommitted]),
      [
        [1, 2, false],
        [3, 3, true],
        [4, 6, false],
      ]
    );
  });
});

describe('parseBatchCommitMessages', () => {
  it('parses multi-line commit messages delimited by RS and US control chars', () => {
    const hash1 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const hash2 = 'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4b5a6f1e2';
    const raw =
      `${hash1}\x1fFirst line\n\nBody details here\x1e\n` +
      `${hash2}\x1fSecond commit\x1e`;

    const parsed = parseBatchCommitMessages(raw);
    assert.equal(parsed.size, 2);
    assert.equal(parsed.get(hash1), 'First line\n\nBody details here');
    assert.equal(parsed.get(hash2), 'Second commit');
  });
});
