# Revision Ruler

**Fast, Eclipse-style Git revision ruler right beside your line numbers** — color-coded by author, commit age, or commit cluster, with instant hover cards, right-click line actions, and a dedicated background worker thread for realtime editing.

## Features

- **Slim Eclipse-Style Revision Bar**: Clean, muted color strips rendered beside the line numbers, seamlessly connected per commit hunk with crisp breaks between different commits.
- **Hover Directly on the Revision Bar**: Point at any colored bar to inspect the commit hash, author, timestamp, commit summary, and one-click actions:
  - **Show Commit Diff** (opens full commit metadata + patch)
  - **Open at Revision** (opens the file at that exact commit and jumps to the line)
  - **Compare** (side-by-side diff against working copy)
  - **Copy Hash**
- **4 Eclipse Coloring Modes**:
  - **Color by Author** (default): Distinct muted color per author.
  - **Color by Author & Date (Combined)**: Distinct hue per author shaded by commit age.
  - **Color by Date (Age Heatmap)**: Cool-to-warm age gradient from oldest to newest revisions.
  - **Color by Commit**: Distinct color per commit cluster.
- **Realtime Worker-Thread Diff Engine**:
  - Runs `git blame HEAD` once in a background `worker_threads` worker thread — keeping VS Code's Extension Host main thread completely responsive.
  - Maps live edits in memory via a fast Myers line diff (~1–3 ms, zero `git` spawns while typing) and delegates uncommitted lines cleanly to VS Code's built-in SCM diff bar.
- **Dynamic Right-Click Context Menus**:
  - Right-click any **line number** or **code line** → **Team: Show Revision Information** / **Hide Revision Information**.
  - Toggle margin columns (**Revision IDs**, **Author Name**, **Commit Date**), **Highlight Same Commit Lines**, and **Show Revision Hover on Code Lines** directly from **Team: Revision Information → Show in Ruler Margin**.
- **Status Bar Summary**: Displays `$(git-commit) <shortHash> • <author> (<date>)` for the active cursor line.

## Key Settings

| Setting | Default | Description |
| --- | --- | --- |
| `eclipseRevisionInfo.colorMode` | `"author"` | Coloring mode (`author`, `combined`, `date`, `commit`). |
| `eclipseRevisionInfo.rulerPosition` | `"besideLineNumber"` | Place the bar beside line numbers (`besideLineNumber`) or in outer glyph margin (`glyphMargin`). |
| `eclipseRevisionInfo.uncommittedStyle` | `"none"` | Hide our bar on uncommitted lines (`none`) so VS Code's diff bar handles them, or show `solid` / `subtle`. |
| `eclipseRevisionInfo.showRevisionId` | `false` | Show short commit hash in the margin. |
| `eclipseRevisionInfo.showAuthor` | `false` | Show author name in the margin. |
| `eclipseRevisionInfo.showDate` | `false` | Show commit date in the margin. |
| `eclipseRevisionInfo.showLineHover` | `false` | Also show revision hover over code text (bar hover is always active). |
| `eclipseRevisionInfo.highlightSameCommit` | `false` | Subtly outline all lines belonging to the cursor's commit. |
| `eclipseRevisionInfo.ignoreWhitespace` | `false` | Ignore whitespace-only changes (`git blame -w`). |
| `eclipseRevisionInfo.autoEnable` | `false` | Automatically show Revision Ruler when opening Git-tracked files. |

## Commands

- **Team: Toggle Show Revision Information** (also in the editor title bar `$(git-commit)`)
- **Team: Switch Revision Coloring Mode**
- **Team: Refresh Revision Information**
- **Show Commit Diff** / **Open File at This Revision** / **Compare with This Revision** / **Copy Commit Hash**

## License

[MIT](LICENSE)
