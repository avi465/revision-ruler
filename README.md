# Revision Ruler

**Fast, Eclipse-style Git revision ruler right beside your line numbers** — color-coded by author, commit age, or commit cluster, with instant hover cards, right-click line actions, and a dedicated background worker thread for realtime editing.

## Features

- **Sleek GitLens-Style Gutter Bar**: Thin, color-coded vertical bar rendered cleanly in the gutter right beside the line numbers — zero impact on editor indentation or spacing.
- **Instant Hover Cards**: Hover any line (including right beside the gutter bar) to inspect the commit hash, author, timestamp, commit summary, and one-click actions:
  - **Show Commit Diff** (opens full commit metadata + patch)
  - **Open at Revision** (opens the file at that exact commit and jumps to the line)
  - **Compare** (side-by-side diff against working copy)
  - **Copy Hash**
- **4 Eclipse Coloring Modes**:
  - **Color by Author** (default): Distinct color per author.
  - **Color by Author & Date (Combined)**: Distinct hue per author shaded by commit age.
  - **Color by Date (Age Heatmap)**: Cool-to-warm age gradient from oldest to newest revisions.
  - **Color by Commit**: Distinct color per commit cluster.
- **Fast GitLens-Style Engine**:
  - Resolves `HEAD` directly from `.git` metadata and runs a single `git blame --porcelain` in a pre-warmed background `worker_threads` worker.
  - Caches blame in memory for 0ms instant toggling and maps live edits via a fast Myers line diff (~1–3 ms, zero `git` spawns while typing).
- **Dynamic Right-Click Context Menus**:
  - Right-click any **line number** or **code line** → **Team: Show Revision Information** / **Hide Revision Information**.
  - Toggle optional Eclipse margin columns (**Revision IDs**, **Author Name**, **Commit Date**) from **Team: Revision Information → Show in Ruler Margin**.
- **Status Bar Summary**: Displays `$(git-commit) <shortHash> • <author> (<date>)` for the active cursor line.

## Settings (Eclipse Essentials)

| Setting | Default | Description |
| --- | --- | --- |
| `eclipseRevisionInfo.colorMode` | `"author"` | Coloring mode (`author`, `combined`, `date`, `commit`). |
| `eclipseRevisionInfo.showRevisionId` | `false` | Show short commit hash in the ruler margin. |
| `eclipseRevisionInfo.showAuthor` | `false` | Show author name in the ruler margin. |
| `eclipseRevisionInfo.showDate` | `false` | Show commit date in the ruler margin. |

## Commands

- **Team: Toggle Show Revision Information** (also in the editor title bar `$(git-commit)`)
- **Team: Switch Revision Coloring Mode**
- **Team: Refresh Revision Information**
- **Show Commit Diff** / **Open File at This Revision** / **Compare with This Revision** / **Copy Commit Hash**

## License

[MIT](LICENSE)
