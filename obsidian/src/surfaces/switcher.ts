import {
  prepareFuzzySearch,
  sortSearchResults,
  TFile,
  type App,
} from "obsidian";
import { PatchGroup } from "../patch";
import {
  computeQueryMask,
  NON_ASCII_BIT,
  type TitleIndex,
} from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

function stripMd(path: string): string {
  return path.endsWith(".md") ? path.slice(0, -3) : path;
}

export class SwitcherSurface implements SurfaceController {
  readonly name = "switcher";
  private patches = new PatchGroup();
  private enabled = false;

  // Prefix-chained candidate narrowing state (monotone subsequence pruning)
  private lastVersion = -1;
  private lastQueryLower = "";
  private lastSlots = new Int32Array(0);
  private lastSlotCount = 0;

  constructor(
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.patchQuickSwitcher();
    this.patchLinkSuggest();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.patches.restoreAll();
    this.invalidateEditorSuggestCache();
  }

  onTitleChanged(_delta: TitleDelta): void {
    if (!this.enabled) return;
    if (this.getSettings().surfaces.linkSuggest) {
      this.invalidateEditorSuggestCache();
    }
  }

  onFileRenamed(): void {
    if (this.enabled && this.getSettings().surfaces.linkSuggest) {
      this.invalidateEditorSuggestCache();
    }
  }

  onFileDeleted(): void {
    if (this.enabled && this.getSettings().surfaces.linkSuggest) {
      this.invalidateEditorSuggestCache();
    }
  }

  onRefreshAll(): void {
    if (this.enabled && this.getSettings().surfaces.linkSuggest) {
      this.invalidateEditorSuggestCache();
    }
  }

  private patchQuickSwitcher(): void {
    const switcherPlugin = (this.app as any).internalPlugins?.getPluginById?.("switcher");
    const ModalCtor = switcherPlugin?.instance?.QuickSwitcherModal;
    if (!ModalCtor?.prototype) return;

    const self = this;

    // 1. Patch getSuggestions: bitmask-prefiltered search over ONLY titled files
    this.patches.patch(
      ModalCtor.prototype,
      "getSuggestions",
      (orig) =>
        function (this: any, rawQuery: string) {
          const results = orig.call(this, rawQuery);
          if (!self.getSettings().surfaces.quickSwitcher) return results;

          const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
          if (!query) return results;
          const limit = typeof this.limit === "number" && this.limit > 0 ? this.limit : 20;

          if (Array.isArray(results)) {
            return self.mergeTitleMatches(query, results, limit);
          }
          if (results && typeof results.then === "function") {
            return results.then((items: any[]) =>
              self.mergeTitleMatches(query, items, limit)
            );
          }
          return results;
        }
    );

    // 2. Patch renderSuggestion: runs ONLY for the <=20 visible suggestion rows
    this.patches.patch(
      ModalCtor.prototype,
      "renderSuggestion",
      (orig) =>
        function (this: any, item: any, el: HTMLElement) {
          const res = orig.call(this, item, el);
          if (!self.getSettings().surfaces.quickSwitcher) return res;
          if (!item || item.type !== "file" || !(item.file instanceof TFile)) {
            return res;
          }

          const title = self.index.get(item.file);
          if (title === null || title === item.file.basename) return res;

          const contentEl = el.querySelector(".suggestion-content") as HTMLElement | null;
          if (!contentEl) return res;
          const existingTitleEl = contentEl.querySelector(".suggestion-title") as HTMLElement | null;
          if (!existingTitleEl) return res;

          if (!item.match) {
            // Empty query (recent files): replace title text and show path as note
            existingTitleEl.setText(title);
            contentEl.createDiv({
              cls: "suggestion-note",
              text: stripMd(item.file.path),
            });
          } else {
            // Filename/path matched: demote highlighted filename to .suggestion-note
            // and insert frontmatter title as primary .suggestion-title
            existingTitleEl.className = "suggestion-note";
            const newTitleEl = contentEl.ownerDocument.createElement("div");
            newTitleEl.className = "suggestion-title";
            newTitleEl.textContent = title;
            contentEl.insertBefore(newTitleEl, existingTitleEl);
          }
          return res;
        }
    );
  }

  /**
   * Bitmask-prefiltered + prefix-narrowed + top-K bounded title search merged
   * into Quick Switcher results.
   *
   * 1. Prefix-chained narrowing: if `query` extends `lastQuery` (e.g. "ar" -> "arc"),
   *    only scans the integer slots that matched `lastQuery`.
   * 2. 32-bit ASCII char bitmask rejects ~90-98% of non-matching titles in 1 bitwise AND
   *    (while `NON_ASCII_BIT` preserves 100% recall on accented/Unicode titles).
   * 3. Bounded top-K min-heap (K = max(limit * 2, 50)) avoids allocating & sorting
   *    thousands of invisible suggestions when typing short queries like "a" or "ar".
   */
  mergeTitleMatches(query: string, native: any[], limit = 20): any[] {
    const idx = this.index.getSearchIndex();
    const count = idx.count;
    if (count === 0) return native;

    const { version, files, titles, masks } = idx;
    const qMask = computeQueryMask(query);
    const useMask = qMask !== 0;
    const qLower = query.toLowerCase();
    const fuzzy = prepareFuzzySearch(query);
    const metaCache: any = this.app.metadataCache;
    const hasIgnore = typeof metaCache.isUserIgnored === "function";

    // Determine whether we can narrow from the previous keystroke's matched slots
    const canNarrow =
      useMask &&
      this.lastVersion === version &&
      this.lastQueryLower.length > 0 &&
      qLower.length > this.lastQueryLower.length &&
      qLower.startsWith(this.lastQueryLower);

    // Ensure scratch slot buffer is large enough to record matched slots for next keystroke
    const scanCount = canNarrow ? this.lastSlotCount : count;
    if (this.lastSlots.length < count) {
      this.lastSlots = new Int32Array(Math.max(count, 64));
    }
    const slots = this.lastSlots;
    let nextSlotCount = 0;

    // Top-K min-heap of best title matches (keeps K >= 50 so top-20 is exact with ample headroom)
    const K = Math.max(limit * 2, 50);
    const heapScores = new Float64Array(K);
    const heapItems: any[] = [];
    let heapSize = 0;

    // Score floor from native results if native already has >= K scored items
    let floor = -Infinity;
    if (native.length >= K) {
      const kItem = native[K - 1];
      if (kItem?.match && typeof kItem.match.score === "number") {
        floor = kItem.match.score;
      }
    }

    for (let j = 0; j < scanCount; j++) {
      const i = canNarrow ? slots[j] : j;
      if (useMask) {
        const m = masks[i];
        if ((m & qMask) !== qMask && (m & NON_ASCII_BIT) === 0) continue;
      }

      const title = titles[i];
      const match = fuzzy(title);
      if (!match) continue;

      // Record slot in-place (nextSlotCount <= j always holds) before top-K cutoff
      slots[nextSlotCount++] = i;

      let score = match.score;
      // Fast reject before allocating object or checking isUserIgnored
      if (score < floor) continue;

      const file = files[i];
      const downranked = hasIgnore ? metaCache.isUserIgnored(file.path) : false;
      if (downranked) {
        score -= 10;
        match.score = score;
        if (score < floor) continue;
      }

      const entry = {
        type: "alias",
        file,
        alias: title,
        match,
        downranked,
      };

      if (heapSize < K) {
        // Sift up in min-heap
        let pos = heapSize++;
        while (pos > 0) {
          const parent = (pos - 1) >>> 1;
          if (heapScores[parent] <= score) break;
          heapScores[pos] = heapScores[parent];
          heapItems[pos] = heapItems[parent];
          pos = parent;
        }
        heapScores[pos] = score;
        heapItems[pos] = entry;
        if (heapSize === K && heapScores[0] > floor) {
          floor = heapScores[0];
        }
      } else if (score > heapScores[0]) {
        // Replace min root & sift down
        let pos = 0;
        const half = K >>> 1;
        while (pos < half) {
          let child = (pos << 1) + 1;
          const right = child + 1;
          if (right < K && heapScores[right] < heapScores[child]) {
            child = right;
          }
          if (score <= heapScores[child]) break;
          heapScores[pos] = heapScores[child];
          heapItems[pos] = heapItems[child];
          pos = child;
        }
        heapScores[pos] = score;
        heapItems[pos] = entry;
        if (heapScores[0] > floor) {
          floor = heapScores[0];
        }
      }
    }

    // Save matched slots for next keystroke narrowing (already compacted in-place)
    if (useMask) {
      this.lastVersion = version;
      this.lastQueryLower = qLower;
      this.lastSlotCount = nextSlotCount;
    } else {
      this.lastQueryLower = "";
      this.lastSlotCount = 0;
    }

    if (heapSize === 0) return native;

    // Deduplicate top-K title hits against top-K native hits (O(K), NOT O(10,000)!)
    const bestByFile = new Map<any, any>();
    for (let i = 0; i < heapSize; i++) {
      const it = heapItems[i];
      bestByFile.set(it.file, it);
    }

    const nativeCap = Math.min(native.length, K);
    const merged: any[] = [];
    for (let i = 0; i < nativeCap; i++) {
      const item = native[i];
      if (item && (item.type === "file" || item.type === "alias") && item.file) {
        const titleHit = bestByFile.get(item.file);
        if (titleHit) {
          if (
            item.match &&
            titleHit.match &&
            item.match.score > titleHit.match.score
          ) {
            bestByFile.set(item.file, item);
          }
          continue;
        }
      }
      merged.push(item);
    }

    for (const item of bestByFile.values()) {
      merged.push(item);
    }

    sortSearchResults(merged);
    return merged;
  }

  /**
   * Hooks MetadataCache.prototype.getLinkSuggestions so `[[` editor link
   * autocomplete natively searches, highlights, and inserts frontmatter titles
   * (respecting both wikilinks and `useMarkdownLinks: true`).
   */
  private patchLinkSuggest(): void {
    const metaProto = Object.getPrototypeOf(this.app.metadataCache);
    const target =
      metaProto && typeof metaProto.getLinkSuggestions === "function"
        ? metaProto
        : this.app.metadataCache;
    if (!target || typeof (target as any).getLinkSuggestions !== "function") return;
    const self = this;

    this.patches.patch(
      target,
      "getLinkSuggestions",
      (orig) =>
        function (this: any) {
          const list: any[] = orig.call(this);
          if (!self.getSettings().surfaces.linkSuggest || !Array.isArray(list)) {
            return list;
          }

          const idx = self.index.getSearchIndex();
          const { count, files, titles } = idx;
          if (count === 0) return list;

          for (let i = 0; i < count; i++) {
            const file = files[i];
            const title = titles[i];
            const fm = this.getFileCache(file)?.frontmatter;
            // Avoid duplicating if the note's aliases already contain this exact title
            const aliases = fm?.aliases ?? fm?.alias;
            if (aliases === title) continue;
            if (Array.isArray(aliases) && aliases.includes(title)) continue;
            list.push({
              file,
              path: stripMd(file.path),
              alias: title,
            });
          }

          return list;
        }
    );

    this.invalidateEditorSuggestCache();
  }

  private invalidateEditorSuggestCache(): void {
    const suggests = (this.app.workspace as any).editorSuggest?.suggests;
    if (!Array.isArray(suggests)) return;
    for (let i = 0; i < suggests.length; i++) {
      const mgr = suggests[i]?.suggestManager;
      if (mgr && "fileSuggestions" in mgr) {
        mgr.fileSuggestions = null;
      }
    }
  }
}
