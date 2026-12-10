# Changelog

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
