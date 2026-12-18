# Changelog

## 1.1.0

Performance, memory, and UI responsiveness update for **Revision Ruler**.

### Changes
- **Gutter-Margin-Only Rendering**: Removed the in-editor `before:` (`besideLineNumber`) bar mode and simplified settings. Revision bars now render exclusively in the outer glyph margin right before line numbers via `gutterIconPath` with zero impact on editor indentation.
- **Instant Editor Title Icon**: Changed the `editor/title` button condition from `editorTextFocus` to `resourceScheme == file && !isInDiffEditor` so the icon appears immediately on file tabs and stays visible regardless of focus.
- **Optional End-of-Line Annotations**: Optional Revision ID, Author, and Date columns now render cleanly at end-of-line (`after`) when enabled (off by default).
- **Simplified Settings**: Removed redundant configuration keys in favor of the streamlined Eclipse essentials (`colorMode`, `showRevisionId`, `showAuthor`, `showDate`).

### Performance & Memory
- **Lazy Worker Spawn & Idle Shutdown**: The background `worker_threads` worker now spawns only on first use and terminates automatically after 30s idle with no active editors, reclaiming its V8 isolate RAM.
- **Scoped Prefetch & Cancellation**: Background prefetch runs only after Revision Information is enabled and an editor is active. Disabling or closing a file aborts in-flight `git blame` subprocesses and invalidates the worker cache to release memory.
- **Zero-IPC Live Editing**: Uses `applyEditToRuns` directly on `event.contentChanges` while typing (falling back to the worker Myers diff on undo/redo).
- **Banded Myers Trace**: Stores only the active diagonal band `[-d, d]` per edit step instead of copying the full `2*maxD+1` buffer.
- **Single Spawn on Normal Files**: Raised the `-L` viewport fast-path threshold from `150` to `2500` lines so normal/medium files spawn one `git blame` instead of two.
- **Larger Decoration Pool & Async Repo Lookup**: Bumped `MAX_POOLED_GLYPH_TYPES` from `256` to `384` (preventing thrashing in `combined` mode) and switched repo-root detection to async `fs.promises.access`.

## 1.0.0

Initial Marketplace release of **Revision Ruler**.

### Features
- **Eclipse-Style Revision Ruler**: Slim color-coded vertical revision bars directly beside line numbers, connected per commit hunk with crisp boundaries between commits.
- **4 Coloring Modes**:
  - Color by Author
  - Color by Author & Date (Combined)
  - Color by Date (Age Heatmap)
  - Color by Commit
- **Worker-Thread & Pure-JS Realtime Diff Engine**: Offloads `git blame` and Myers line-diff mapping to a background `worker_threads` worker so toggling, scrolling, and typing stay responsive with zero `git` spawns while editing.
- **Rich Hover Cards & Inspection Commands**: Hover any revision bar to view commit hash, author, date, summary, and actions (`Show Commit Diff`, `Open File at This Revision`, `Compare with This Revision`, `Copy Commit Hash`).
- **Dynamic Right-Click Context Menus**: Available on both line numbers (`editor/lineNumber/context`) and code lines (`editor/context`) with dynamic `✓` / `Show` / `Hide` toggles.
- **Optional Margin Columns & Status Bar**: Independently toggle Revision IDs, Author Name, Commit Date, Same-Commit Highlight, and Code-Line Hover.
