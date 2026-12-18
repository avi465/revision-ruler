import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildFileColorContext,
  buildGutterBarSvgDataUri,
  getAgeHeatmapColor,
  getCombinedAuthorDateColor,
  getRevisionColor,
} from '../decorations/colorPalette';
import {
  formatEndOfLineAnnotation,
  formatMarginAnnotation,
  formatTimestamp,
} from '../decorations/formatter';
import { CommitRevisionInfo, FileBlameResult } from '../git/types';

function makeCommit(overrides: Partial<CommitRevisionInfo> = {}): CommitRevisionInfo {
  return {
    hash: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    shortHash: 'a1b2c3d',
    isUncommitted: false,
    isBoundary: false,
    author: 'Alice Developer',
    authorEmail: 'alice@example.com',
    authorTime: 1700000000,
    authorTz: '+0000',
    committer: 'Alice Developer',
    committerEmail: 'alice@example.com',
    committerTime: 1700000000,
    summary: 'Add revision decorator',
    fullMessage: 'Add revision decorator',
    ...overrides,
  };
}

describe('colorPalette', () => {
  it('assigns collision-free distinct colors across commits and authors in a file', () => {
    const commits = new Map<string, CommitRevisionInfo>();
    for (let i = 0; i < 10; i++) {
      const hash = `${i}`.repeat(40);
      commits.set(
        hash,
        makeCommit({
          hash,
          shortHash: hash.slice(0, 7),
          author: `Dev ${i}`,
          authorEmail: `dev${i}@example.com`,
          authorTime: 1700000000 + i * 3600,
        })
      );
    }

    const blame: FileBlameResult = {
      repoRoot: '/repo',
      relativePath: 'file.ts',
      runs: [],
      lineCount: 0,
      commits,
      minAuthorTime: 1700000000,
      maxAuthorTime: 1700000000 + 9 * 3600,
    };

    const ctx = buildFileColorContext(blame);
    const commitColors = new Set<string>();
    const authorColors = new Set<string>();

    for (const commit of commits.values()) {
      commitColors.add(
        getRevisionColor(commit, 'commit', blame.minAuthorTime, blame.maxAuthorTime, ctx)
          .solidHex
      );
      authorColors.add(
        getRevisionColor(commit, 'author', blame.minAuthorTime, blame.maxAuthorTime, ctx)
          .solidHex
      );
    }

    assert.equal(commitColors.size, 10, 'every commit should get a unique color');
    assert.equal(authorColors.size, 10, 'every author should get a unique color');
  });

  it('produces distinct brightness/saturation for older vs newer commits in combined mode', () => {
    const older = makeCommit({ authorEmail: 'alice@example.com', authorTime: 1000 });
    const newer = makeCommit({ authorEmail: 'alice@example.com', authorTime: 2000 });

    const cOld = getCombinedAuthorDateColor(older, 1000, 2000);
    const cNew = getCombinedAuthorDateColor(newer, 1000, 2000);

    assert.notEqual(cOld.solidHex, cNew.solidHex);
  });

  it('produces cool-to-warm heatmap colors by commit age', () => {
    const oldest = getAgeHeatmapColor(1000, 1000, 2000);
    const newest = getAgeHeatmapColor(2000, 1000, 2000);

    assert.ok(oldest.b > oldest.r, 'oldest commit should lean cool blue');
    assert.ok(newest.r > newest.b, 'newest commit should lean warm orange/red');
  });

  it('builds slim GitLens-style gutter SVG data URIs aligned beside line numbers', () => {
    const single = decodeURIComponent(buildGutterBarSvgDataUri('#6e94c4', false, 'single'));
    const top = decodeURIComponent(buildGutterBarSvgDataUri('#6e94c4', false, 'top'));
    const middle = decodeURIComponent(buildGutterBarSvgDataUri('#6e94c4', false, 'middle'));
    const bottom = decodeURIComponent(buildGutterBarSvgDataUri('#6e94c4', false, 'bottom'));

    assert.ok(single.includes('viewBox="0 0 100 100"'));
    assert.ok(single.includes('x="82" y="4" width="16" height="92"'));
    assert.ok(top.includes('x="82" y="4" width="16" height="96"'));
    assert.ok(middle.includes('x="82" y="0" width="16" height="100"'));
    assert.ok(bottom.includes('x="82" y="0" width="16" height="96"'));
    assert.ok(single.includes('fill-opacity="0.90"'));
  });
});

describe('formatter', () => {
  it('formats relative timestamps accurately', () => {
    const now = 1700000000;
    assert.equal(formatTimestamp(now - 20, 'relative', now), 'now');
    assert.equal(formatTimestamp(now - 5 * 60, 'relative', now), '5m');
    assert.equal(formatTimestamp(now - 3 * 3600, 'relative', now), '3h');
    assert.equal(formatTimestamp(now - 10 * 86400, 'relative', now), '10d');
    assert.equal(formatTimestamp(now - 90 * 86400, 'relative', now), '3mo');
    assert.equal(formatTimestamp(now - 400 * 86400, 'relative', now), '1y');
  });

  it('returns empty string when all margin fields are disabled (Eclipse default)', () => {
    const commit = makeCommit();
    const text = formatMarginAnnotation(commit, {
      showRevisionId: false,
      showAuthor: false,
      showDate: false,
      authorMaxLength: 10,
      dateFormat: 'relative',
    });
    assert.equal(text, '');
  });

  it('formats enabled margin fields compactly with non-breaking spaces', () => {
    const now = 1700000000;
    const commit = makeCommit({ author: 'Alice', authorTime: now - 7200 });
    const text = formatMarginAnnotation(
      commit,
      {
        showRevisionId: true,
        showAuthor: true,
        showDate: true,
        authorMaxLength: 8,
        dateFormat: 'relative',
      },
      now
    );
    assert.ok(text.includes('a1b2c3d'));
    assert.ok(text.includes('Alice'));
    assert.ok(text.includes('2h'));
    assert.ok(!text.includes(' '), 'spaces should be replaced with NBSP');
  });

  it('formats GitLens-style end-of-line annotations cleanly without padding spaces', () => {
    const now = 1700000000;
    const commit = makeCommit({ author: 'Alice Dev', authorTime: now - 7200 });
    const text = formatEndOfLineAnnotation(
      commit,
      {
        showRevisionId: true,
        showAuthor: true,
        showDate: true,
        authorMaxLength: 16,
        dateFormat: 'relative',
      },
      now
    );
    assert.equal(text, 'a1b2c3d • Alice Dev • 2h');
  });

  it('keeps identical fixed column widths between committed and uncommitted margin labels', () => {
    const now = 1700000000;
    const opts = {
      showRevisionId: true,
      showAuthor: true,
      showDate: true,
      authorMaxLength: 16,
      dateFormat: 'relative' as const,
    };
    const committed = formatMarginAnnotation(
      makeCommit({ author: 'Alice', authorTime: now - 7200 }),
      opts,
      now
    );
    const longAuthor = formatMarginAnnotation(
      makeCommit({ author: 'A Very Long Developer Name', authorTime: now - 300 * 86400 }),
      opts,
      now
    );
    const uncommitted = formatMarginAnnotation(
      makeCommit({ isUncommitted: true, shortHash: 'working', author: 'Uncommitted' }),
      opts,
      now
    );

    assert.equal(committed.length, uncommitted.length);
    assert.equal(longAuthor.length, uncommitted.length);
  });
});
