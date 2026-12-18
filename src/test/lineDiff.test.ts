import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findLineInRuns, UNCOMMITTED_HASH } from '../git/blameParser';
import {
  computeLineMapping,
  mapBlameRunsToWorking,
  splitLinesFast,
} from '../git/lineDiff';
import { BlameRun, CommitRevisionInfo } from '../git/types';

function makeCommit(hashSuffix: string, isUncommitted = false): CommitRevisionInfo {
  const hash = isUncommitted ? UNCOMMITTED_HASH : hashSuffix.padEnd(40, 'a');
  return {
    hash,
    shortHash: isUncommitted ? 'working' : hash.slice(0, 7),
    isUncommitted,
    isBoundary: false,
    author: 'Dev',
    authorEmail: 'dev@example.com',
    authorTime: 1700000000,
    authorTz: '+0000',
    committer: 'Dev',
    committerEmail: 'dev@example.com',
    committerTime: 1700000000,
    summary: 'commit',
    fullMessage: 'commit',
  };
}

describe('lineDiff', () => {
  it('splits LF and CRLF lines identically matching git line counts', () => {
    assert.deepEqual(splitLinesFast('a\nb\n'), ['a', 'b']);
    assert.deepEqual(splitLinesFast('a\r\nb\r\n'), ['a', 'b']);
    assert.deepEqual(splitLinesFast('a\nb\n\n'), ['a', 'b', '']);
    assert.deepEqual(splitLinesFast('a\nb'), ['a', 'b']);
    assert.deepEqual(splitLinesFast(''), []);
  });

  it('maps unchanged lines across insertions, deletions, and replacements accurately', () => {
    const head = ['line1', 'line2', 'line3', 'line4', 'line5'];
    const current = ['line1', 'insertedA', 'insertedB', 'line2', 'modified4', 'line5'];

    const mapping = computeLineMapping(head, current);
    assert.deepEqual(Array.from(mapping), [1, 0, 0, 2, 0, 5]);
  });

  it('maps cached HEAD BlameRun intervals onto working copy with uncommitted runs for edits', () => {
    const c1 = makeCommit('1111111');
    const c2 = makeCommit('2222222');
    const uncommitted = makeCommit('0', true);

    const headRuns: BlameRun[] = [
      { startLine: 1, endLine: 2, origStartLine: 1, commit: c1 },
      { startLine: 3, endLine: 5, origStartLine: 3, commit: c2 },
    ];

    const head = ['a', 'b', 'c', 'd', 'e'];
    const current = ['a', 'new1', 'b', 'c', 'd_mod', 'e'];
    const mapping = computeLineMapping(head, current);
    const mapped = mapBlameRunsToWorking(headRuns, mapping, uncommitted);

    assert.deepEqual(
      mapped.map((r) => [r.startLine, r.endLine, r.commit.shortHash, r.commit.isUncommitted]),
      [
        [1, 1, '1111111', false],
        [2, 2, 'working', true],
        [3, 3, '1111111', false],
        [4, 4, '2222222', false],
        [5, 5, 'working', true],
        [6, 6, '2222222', false],
      ]
    );
  });

  it('accurately backtracks banded Myers trace across scattered multi-hunk edits', () => {
    const head = Array.from({ length: 120 }, (_, i) => `line_${i}`);
    const current = [...head];
    // Multiple scattered edits to force a non-trivial edit distance d
    current[10] = 'mod_10';
    current.splice(35, 0, 'ins_a', 'ins_b', 'ins_c');
    current.splice(70, 2);
    current[100] = 'mod_100';

    const mapping = computeLineMapping(head, current);
    assert.equal(mapping.length, current.length);
    for (let i = 0; i < mapping.length; i++) {
      if (mapping[i] > 0) {
        assert.equal(current[i], head[mapping[i] - 1]);
      }
    }
    assert.equal(mapping[10], 0);
    assert.equal(mapping[35], 0);
    assert.equal(mapping[36], 0);
    assert.equal(mapping[37], 0);
    assert.equal(mapping[100], 0);
    assert.equal(mapping[101], 101);
  });

  it('preserves adjacent committed lines across Enter, full-line delete, and manual revert', () => {
    const c1 = makeCommit('1111111');
    const c2 = makeCommit('2222222');
    const uncommitted = makeCommit('0', true);

    const headRuns: BlameRun[] = [
      { startLine: 1, endLine: 2, origStartLine: 1, commit: c1 },
      { startLine: 3, endLine: 4, origStartLine: 3, commit: c2 },
    ];
    const head = ['const a = 1;', 'const b = 2;', 'const c = 3;', 'const d = 4;'];

    // Enter at end of line 2 -> only new blank line 3 is uncommitted
    const enterAfter = ['const a = 1;', 'const b = 2;', '', 'const c = 3;', 'const d = 4;'];
    const mappedAfter = mapBlameRunsToWorking(
      headRuns,
      computeLineMapping(head, enterAfter),
      uncommitted
    );
    assert.deepEqual(
      mappedAfter.map((r) => [r.startLine, r.endLine, r.commit.isUncommitted]),
      [
        [1, 2, false],
        [3, 3, true],
        [4, 5, false],
      ]
    );

    // Enter at start of line 1 -> only new blank line 1 is uncommitted; old lines 1..4 shift to 2..5
    const enterBeforeFirst = ['', 'const a = 1;', 'const b = 2;', 'const c = 3;', 'const d = 4;'];
    const mappedBeforeFirst = mapBlameRunsToWorking(
      headRuns,
      computeLineMapping(head, enterBeforeFirst),
      uncommitted
    );
    assert.equal(findLineInRuns(mappedBeforeFirst, 1)?.commit.isUncommitted, true);
    assert.equal(findLineInRuns(mappedBeforeFirst, 2)?.commit.hash, c1.hash);
    assert.equal(findLineInRuns(mappedBeforeFirst, 4)?.commit.hash, c2.hash);
    assert.deepEqual(
      Array.from(computeLineMapping(head, enterBeforeFirst)),
      [0, 1, 2, 3, 4]
    );

    // Full-line delete of line 2 -> shifted line 3 (now line 2) stays committed with zero uncommitted lines
    const deleted = ['const a = 1;', 'const c = 3;', 'const d = 4;'];
    const mappedDeleted = mapBlameRunsToWorking(
      headRuns,
      computeLineMapping(head, deleted),
      uncommitted
    );
    assert.deepEqual(
      mappedDeleted.map((r) => [r.startLine, r.endLine, r.commit.shortHash, r.commit.isUncommitted]),
      [
        [1, 1, '1111111', false],
        [2, 3, '2222222', false],
      ]
    );

    // Manual Backspace back to exact HEAD content -> zero uncommitted lines
    const revertedMapping = computeLineMapping(head, [...head]);
    assert.deepEqual(Array.from(revertedMapping), [1, 2, 3, 4]);
  });
});
