import { ColorMode, CommitRevisionInfo, FileBlameResult } from '../git/types';

export interface RevisionColor {
  /** Hex color for gutter bar & overview ruler, e.g. #6e94c4 */
  solidHex: string;
  /** Subtle RGBA tint for optional margin badge background */
  tintRgba: string;
  r: number;
  g: number;
  b: number;
}

const UNCOMMITTED_COLOR: RevisionColor = rgbToRevisionColor(110, 178, 148);

/**
 * Muted, Eclipse-faithful palette ordered so adjacent indices jump across
 * distinct hues without looking neon or overpowering the code editor.
 */
const ECLIPSE_MUTED_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [110, 148, 196], // Soft Steel Blue
  [201, 145, 102], // Soft Warm Amber
  [126, 176, 134], // Soft Sage Green
  [196, 122, 122], // Soft Terracotta Red
  [158, 132, 189], // Soft Lavender
  [104, 173, 168], // Soft Teal
  [194, 172, 104], // Soft Sand Gold
  [189, 128, 158], // Soft Dusty Rose
  [112, 169, 199], // Soft Sky
  [156, 173, 108], // Soft Olive
  [130, 142, 201], // Soft Periwinkle
  [199, 134, 145], // Soft Coral Rose
  [116, 166, 184], // Soft Slate Cyan
  [176, 128, 174], // Soft Mauve
  [189, 152, 112], // Soft Ochre
  [116, 176, 152], // Soft Seafoam
  [146, 136, 194], // Soft Wisteria
  [189, 126, 134], // Soft Brick
  [108, 156, 189], // Soft Cerulean
  [144, 168, 118], // Soft Moss
  [168, 128, 184], // Soft Orchid
  [194, 138, 114], // Soft Clay
  [106, 158, 154], // Soft Deep Teal
  [124, 132, 189], // Soft Indigo
];

const HEATMAP_BUCKETS = 24;
const COMBINED_AGE_BUCKETS = 5;

export interface FileColorContext {
  authorIndices: Map<string, number>;
  commitIndices: Map<string, number>;
  /** Rank ratio [0..1] per commit timestamp so clusters never squish into one color */
  dateRankRatio: Map<string, number>;
}

/**
 * Precomputes per-file color indices so adjacent authors and commit clusters
 * in the file receive maximally separated, collision-free colors.
 */
export function buildFileColorContext(blame: FileBlameResult): FileColorContext {
  const authorKeys: string[] = [];
  const seenAuthors = new Set<string>();
  const committed: CommitRevisionInfo[] = [];

  for (const commit of blame.commits.values()) {
    if (commit.isUncommitted) {
      continue;
    }
    committed.push(commit);
    const aKey = getAuthorKey(commit);
    if (!seenAuthors.has(aKey)) {
      seenAuthors.add(aKey);
      authorKeys.push(aKey);
    }
  }

  committed.sort((a, b) => a.authorTime - b.authorTime || a.hash.localeCompare(b.hash));

  const authorIndices = new Map<string, number>();
  authorKeys.sort();
  authorKeys.forEach((k, idx) => authorIndices.set(k, idx));

  const commitIndices = new Map<string, number>();
  const dateRankRatio = new Map<string, number>();
  const totalCommits = committed.length;

  committed.forEach((c, idx) => {
    commitIndices.set(c.hash, idx);
    const ratio = totalCommits <= 1 ? 1 : idx / (totalCommits - 1);
    dateRankRatio.set(c.hash, ratio);
  });

  return { authorIndices, commitIndices, dateRankRatio };
}

/**
 * Computes the Eclipse-style color for a commit under the selected coloring mode.
 */
export function getRevisionColor(
  commit: CommitRevisionInfo,
  mode: ColorMode,
  minTime: number,
  maxTime: number,
  context?: FileColorContext
): RevisionColor {
  if (commit.isUncommitted) {
    return UNCOMMITTED_COLOR;
  }

  switch (mode) {
    case 'date': {
      const rankRatio = context?.dateRankRatio.get(commit.hash);
      return getAgeHeatmapColor(commit.authorTime, minTime, maxTime, rankRatio);
    }
    case 'combined': {
      const authorIdx = context?.authorIndices.get(getAuthorKey(commit));
      const rankRatio = context?.dateRankRatio.get(commit.hash);
      return getCombinedAuthorDateColor(commit, minTime, maxTime, authorIdx, rankRatio);
    }
    case 'commit': {
      const commitIdx = context?.commitIndices.get(commit.hash);
      if (commitIdx !== undefined) {
        return getPaletteColorByIndex(commitIdx);
      }
      return getHashedColor(commit.hash);
    }
    case 'author':
    default: {
      const authorIdx = context?.authorIndices.get(getAuthorKey(commit));
      if (authorIdx !== undefined) {
        return getPaletteColorByIndex(authorIdx);
      }
      return getHashedColor(getAuthorKey(commit));
    }
  }
}

export function getPaletteColorByIndex(index: number): RevisionColor {
  const safeIdx = Math.abs(index) % ECLIPSE_MUTED_PALETTE.length;
  const [r, g, b] = ECLIPSE_MUTED_PALETTE[safeIdx];
  return rgbToRevisionColor(r, g, b);
}

/**
 * Returns the primary palette hex colors for pre-warming gutter decoration types.
 */
export function getWarmupPaletteHexes(): string[] {
  return ECLIPSE_MUTED_PALETTE.map(([r, g, b]) => rgbToRevisionColor(r, g, b).solidHex);
}

const COMBINED_HUE_COUNT = 16;

/**
 * Eclipse "Combined (Author + Date)" mode:
 * Each author gets a muted hue (quantized to 16 distinct hues so decoration types stay bounded),
 * and commit age gently shades saturation/lightness.
 */
export function getCombinedAuthorDateColor(
  commit: CommitRevisionInfo,
  minTime: number,
  maxTime: number,
  authorIndex?: number,
  rankRatioOverride?: number
): RevisionColor {
  const hueBucket =
    authorIndex !== undefined
      ? Math.abs(authorIndex) % COMBINED_HUE_COUNT
      : fnv1a(getAuthorKey(commit)) % COMBINED_HUE_COUNT;
  const hue = (hueBucket * 137.508) % 360;

  const span = maxTime - minTime;
  const timeRatio =
    span <= 0 ? 1 : Math.max(0, Math.min(1, (commit.authorTime - minTime) / span));
  const rawRatio =
    rankRatioOverride !== undefined ? rankRatioOverride * 0.7 + timeRatio * 0.3 : timeRatio;

  const bucket = Math.min(
    COMBINED_AGE_BUCKETS - 1,
    Math.floor(rawRatio * COMBINED_AGE_BUCKETS)
  );
  const ratio = bucket / Math.max(1, COMBINED_AGE_BUCKETS - 1);

  const saturation = 0.24 + ratio * 0.28; // calm 24% -> 52%
  const lightness = 0.68 - ratio * 0.16;  // gentle 68% -> 52%
  const [r, g, b] = hslToRgb(hue, saturation, lightness);
  return rgbToRevisionColor(r, g, b);
}

/**
 * Muted cool-to-warm age heatmap across 24 distinct steps.
 */
export function getAgeHeatmapColor(
  authorTime: number,
  minTime: number,
  maxTime: number,
  rankRatioOverride?: number
): RevisionColor {
  const span = maxTime - minTime;
  const timeRatio =
    span <= 0 ? 1 : Math.max(0, Math.min(1, (authorTime - minTime) / span));
  const rawRatio =
    rankRatioOverride !== undefined ? rankRatioOverride * 0.7 + timeRatio * 0.3 : timeRatio;

  const bucket = Math.min(HEATMAP_BUCKETS - 1, Math.floor(rawRatio * HEATMAP_BUCKETS));
  const ratio = bucket / Math.max(1, HEATMAP_BUCKETS - 1);

  // GitLens-inspired age heatmap: Cool steel blue (79, 123, 182) -> Warm gold (201, 166, 91) -> Warm orange-coral (230, 126, 69)
  let r: number;
  let g: number;
  let b: number;
  if (ratio < 0.5) {
    const t = ratio * 2;
    r = Math.round(79 + (201 - 79) * t);
    g = Math.round(123 + (166 - 123) * t);
    b = Math.round(182 + (91 - 182) * t);
  } else {
    const t = (ratio - 0.5) * 2;
    r = Math.round(201 + (230 - 201) * t);
    g = Math.round(166 + (126 - 166) * t);
    b = Math.round(91 + (69 - 91) * t);
  }

  return rgbToRevisionColor(r, g, b);
}

export function getHashedColor(key: string): RevisionColor {
  const hash = fnv1a(key);
  const [r, g, b] = ECLIPSE_MUTED_PALETTE[hash % ECLIPSE_MUTED_PALETTE.length];
  return rgbToRevisionColor(r, g, b);
}

export type GutterSegmentShape = 'single' | 'top' | 'middle' | 'bottom';

/**
 * GitLens-style slim gutter heatmap SVG bar:
 * - Positioned flush on the right edge of the glyph margin (`x=82, width=16`, ~3px wide),
 *   sitting immediately adjacent to the line numbers without obstructing breakpoints or shifting code indent.
 * - Connected seamlessly across lines of the same commit (`top` -> `middle` -> `bottom`).
 * - Crisp 4-unit boundary separation between distinct commit hunks.
 */
export function buildGutterBarSvgDataUri(
  hexColor: string,
  isUncommitted: boolean,
  shape: GutterSegmentShape = 'middle'
): string {
  let y = 0;
  let height = 100;
  if (shape === 'single') {
    y = 4;
    height = 92;
  } else if (shape === 'top') {
    y = 4;
    height = 96;
  } else if (shape === 'bottom') {
    y = 0;
    height = 96;
  }

  const body = isUncommitted
    ? `<rect x="82" y="${y}" width="16" height="${Math.round(height * 0.42)}" fill="${hexColor}" fill-opacity="0.90"/><rect x="82" y="${y + Math.round(height * 0.58)}" width="16" height="${Math.round(height * 0.42)}" fill="${hexColor}" fill-opacity="0.90"/>`
    : `<rect x="82" y="${y}" width="16" height="${height}" fill="${hexColor}" fill-opacity="0.90"/>`;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100" preserveAspectRatio="none">` +
    body +
    `</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function getAuthorKey(commit: CommitRevisionInfo): string {
  return (commit.authorEmail || commit.author || commit.hash).toLowerCase();
}

function rgbToRevisionColor(r: number, g: number, b: number): RevisionColor {
  const solidHex = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  return {
    solidHex,
    tintRgba: `rgba(${r}, ${g}, ${b}, 0.10)`,
    r,
    g,
    b,
  };
}

function toHex(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

function fnv1a(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;

  let rPrime = 0;
  let gPrime = 0;
  let bPrime = 0;

  if (h < 60) {
    rPrime = c;
    gPrime = x;
  } else if (h < 120) {
    rPrime = x;
    gPrime = c;
  } else if (h < 180) {
    gPrime = c;
    bPrime = x;
  } else if (h < 240) {
    gPrime = x;
    bPrime = c;
  } else if (h < 300) {
    rPrime = x;
    bPrime = c;
  } else {
    rPrime = c;
    bPrime = x;
  }

  return [
    Math.round((rPrime + m) * 255),
    Math.round((gPrime + m) * 255),
    Math.round((bPrime + m) * 255),
  ];
}
