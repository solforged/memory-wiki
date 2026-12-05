# Fast Frontmatter Title (Obsidian plugin prototype)

High-performance Obsidian plugin that aligns UI titles with YAML frontmatter (without renaming files on disk), engineered to eliminate the bottlenecks found in existing plugins.

## Why existing plugins feel slow

Auditing and benchmarking `obsidian-front-matter-title` (`snezhig`), `meaningful-name` (`hacpaka`), `property-over-file-name` (`davidvkimball`), and `frontmatter-alias-display` (`notmuhammad`) against Obsidian `1.15.1` internals revealed six root causes:

1. **Hardcoded startup delays & eager full-vault scans:** `obsidian-front-matter-title` and `meaningful-name` sleep 4,000 ms (1s boot delay + 3s hardcoded timer) before touching the UI, then eagerly mutate every `fileItem` in the vault (even unrendered items inside collapsed folders). `property-over-file-name` also calls `leaf.setViewState()` on deferred tabs, defeating Obsidian's lazy tab loading.
2. **Scroll-triggered `MutationObserver` storms:** `obsidian-front-matter-title` attaches a `MutationObserver` on the File Explorer container; Obsidian's `infinityScroll` virtualizer adds `.nav-file` nodes on every scroll frame, re-triggering full-vault loops (~1.1M DOM writes across 60 scroll frames at 10k notes). `property-over-file-name` attaches a `subtree: true` `MutationObserver` directly on `document.body`.
3. **Per-item object wrapping & double DOM writes:** Creating per-item mutators (`new ExplorerFileItemMutator` + bound closures) breaks V8 hidden classes and rewrites `innerEl.setText()` twice per item (`basename`, then `title`).
4. **No title-delta gating on normal edits:** Typing in a note body fires `metadataCache.changed` / `editor-change` even when the frontmatter title is unchanged. `property-over-file-name` registers duplicate listeners that re-scan every explorer item asynchronously per edit; `frontmatter-alias-display` rebuilds all explorer DOM nodes on every keystroke.
5. **Uncached `localeCompare` + vault-wide re-sorts:** Calling `resolve()` and `localeCompare()` inside `Array.sort()` allocates hundreds of thousands of `CacheItem` wrappers and re-sorts every folder in the vault on a single title edit.
6. **Unfiltered Quick Switcher rescans:** Scanning all markdown files with `prepareFuzzySearch` and sorting thousands of invisible results on every keystroke.

## Architecture

- **Zero-scan lazy `TitleIndex` (`src/title-index.ts`):** Pre-compiled monomorphic property extractor (zero exceptions, zero DI/EventDispatcher overhead), lazy `Map<string, string | null>`, and strict **title-delta gating** on `metadataCache.on("changed", file, _data, cache)` (unchanged body edits return in <100 ns with zero UI work).
- **File Explorer (`src/surfaces/explorer.ts`):** Patches `FileItem.prototype.getTitle`, `startRename`, `FolderItem.prototype.getTitle`/`setCollapsed`, and `FileExplorerView.prototype.getSortedFolderItems` directly. Zero `MutationObserver`, zero per-item wrappers. Startup traverses only expanded folders and `item.rendered === true` rows (true O(visible + expanded)); collapsed folders sort lazily on first expand. Single-title edits reposition the one changed item in O(log k) via binary search inside its parent folder instead of re-sorting the vault.
- **Tabs, Deferred Tabs, View Header, Inline Title, Window Title (`src/surfaces/views.ts`):** Patches `WorkspaceLeaf.prototype.getDisplayText` (reading `view.state.file` for deferred tabs without un-deferring them), `Workspace.prototype.updateTitle`, and `FileView`/`EditableFileView`/`MarkdownView` lifecycle hooks with one delegated `focusin` capture listener per window (zero fake DOM nodes). Supports safe filename-swap on focus or direct frontmatter title editing.
- **Quick Switcher & `[[` Link Suggest (`src/surfaces/switcher.ts`):** Lazily builds compact parallel arrays (`files`, `titles`, `masks: Uint32Array`) on first Quick Switcher query. Uses a 32-bit ASCII character bitmask prefilter (with `NON_ASCII_BIT` preserving 100% recall for accented/Unicode titles), prefix-chained in-place candidate narrowing across keystrokes, and a bounded top-K min-heap. Hooks `MetadataCache.prototype.getLinkSuggestions` natively for `[[` autocomplete.
- **Search, Backlinks, Unlinked Mentions, Outgoing Links (`src/surfaces/search.ts`):** Single global patch on `SearchDOM.prototype.addResult` (zero per-pane wrappers or GC timers) + O(1) `resultDomLookup.get(file)` on title delta.
- **Bookmarks (`src/surfaces/bookmarks.ts`):** Single patch on `BookmarksPlugin.prototype.getItemTitle` (covers sidebar, Add/Edit modal placeholder, and Quick Switcher bookmarks) gated by a `Set<string>` of bookmarked paths.
- **Graph & Canvas (`src/surfaces/graph.ts`):** 0 ms startup when closed; lazily patches `GraphNode.prototype.getDisplayText` and `CanvasFileNode.prototype.render` on first open.
- **Internal Links (`src/surfaces/links.ts`):** Non-destructive alignment for unaliased wikilinks/markdown links in Reading View (`registerMarkdownPostProcessor`) and Live Preview (CM6 `ViewPlugin` scanning only `view.visibleRanges`, leaving explicit aliases untouched).

## Build, test, and benchmark

```sh
cd obsidian
npm run build                        # bundles main.js (~52 KB minified) in ~3 ms
npm test                             # runs unit tests against the Obsidian 1.15.1 harness
npm run bench -- 1000 5000 10000     # benchmarks fast-frontmatter-title (set FFT_BASELINES_DIR to compare baselines)
```

## Installing in a vault

Symlink or copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/fast-frontmatter-title/`, disable Restricted Mode in **Settings → Community plugins**, and enable **Fast Frontmatter Title**.
