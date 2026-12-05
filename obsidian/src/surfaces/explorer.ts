import { TFile, TFolder, type App } from "obsidian";
import { PatchGroup } from "../patch";
import type { TitleIndex } from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

// Matches Obsidian's native `ve` collator (`new Intl.Collator(void 0, { usage: "sort", sensitivity: "base", numeric: true })`)
const COLLATOR = new Intl.Collator(undefined, {
  usage: "sort",
  sensitivity: "base",
  numeric: true,
});

interface SortEntry {
  file: any;
  key: string;
}

export class ExplorerSurface implements SurfaceController {
  readonly name = "explorer";
  private patches = new PatchGroup();
  private enabled = false;
  private patchedViewProto = false;
  private patchedFileProto = false;
  private patchedFolderProto = false;
  // Tracks folders already synced (rendered child titles + sort order) since enable/reconfigure.
  // Collapsed folders are NOT scanned at startup — synced lazily on first expand!
  private syncedTitleFolders = new WeakSet<TFolder>();
  private sortedFolders = new WeakSet<TFolder>();

  // Microtask/rAF batching for incremental folder updates
  private pendingSingleMoves = new Map<TFolder, Set<any>>();
  private pendingFullSorts = new Set<TFolder>();
  private flushScheduled = false;

  constructor(
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.ensurePatched();
    this.refreshVisible(true);
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.syncedTitleFolders = new WeakSet<TFolder>();
    this.sortedFolders = new WeakSet<TFolder>();
    this.pendingSingleMoves.clear();
    this.pendingFullSorts.clear();
    this.flushScheduled = false;
    this.patches.restoreAll();
    this.patchedViewProto = false;
    this.patchedFileProto = false;
    this.patchedFolderProto = false;
    this.restoreVisible();
  }

  onLayoutChange(): void {
    if (!this.enabled) return;
    if (!this.patchedViewProto || !this.patchedFileProto || !this.patchedFolderProto) {
      const hadView = this.patchedViewProto;
      this.ensurePatched();
      if (!hadView && this.patchedViewProto) {
        this.refreshVisible(true);
      }
    }
  }

  onRefreshAll(): void {
    if (!this.enabled) return;
    this.ensurePatched();
    this.syncedTitleFolders = new WeakSet<TFolder>();
    this.sortedFolders = new WeakSet<TFolder>();
    this.refreshVisible(true);
  }

  onTitleChanged(delta: TitleDelta): void {
    if (!this.enabled) return;
    const settings = this.getSettings();
    const view = this.getExplorerView();
    if (!view || !view.fileItems) return;

    const item = view.fileItems[delta.path];
    if (settings.surfaces.explorer && item && item.rendered) {
      item.updateTitle();
    }

    if (
      settings.surfaces.explorerSort &&
      this.isAlphaSort(view.sortOrder) &&
      delta.file?.parent
    ) {
      this.queueFolderReposition(delta.file.parent, item);
    }

    // If this note is a folder note (e.g. "projects/index.md"), update parent folder too
    const folderPath = this.index.getFolderPathForNote(delta.path);
    if (folderPath) {
      const folderItem = view.fileItems[folderPath];
      if (settings.surfaces.explorer && folderItem && folderItem.rendered) {
        folderItem.updateTitle();
      }
      if (
        settings.surfaces.explorerSort &&
        this.isAlphaSort(view.sortOrder) &&
        folderItem?.file?.parent
      ) {
        this.queueFolderReposition(folderItem.file.parent, folderItem);
      }
    }
  }

  onFileRenamed(file: any, oldPath: string): void {
    if (!this.enabled) return;
    const folderNoteOld = this.index.getFolderPathForNote(oldPath);
    const folderNoteNew = this.index.getFolderPathForNote(file.path);
    if (!folderNoteOld && !folderNoteNew) return;
    const view = this.getExplorerView();
    if (!view?.fileItems) return;
    if (folderNoteOld) {
      const fi = view.fileItems[folderNoteOld];
      if (fi?.rendered) fi.updateTitle();
    }
    if (folderNoteNew) {
      const fi = view.fileItems[folderNoteNew];
      if (fi?.rendered) fi.updateTitle();
    }
  }

  onFileDeleted(path: string): void {
    if (!this.enabled) return;
    const folderPath = this.index.getFolderPathForNote(path);
    if (!folderPath) return;
    const view = this.getExplorerView();
    const fi = view?.fileItems?.[folderPath];
    if (fi?.rendered) fi.updateTitle();
  }

  private getExplorerView(): any {
    const leaves = this.app.workspace.getLeavesOfType("file-explorer");
    for (let i = 0; i < leaves.length; i++) {
      const view = (leaves[i] as any)?.view;
      if (view && view.fileItems) return view;
    }
    return null;
  }

  private ensurePatched(): void {
    const view = this.getExplorerView();
    if (!view) return;
    const self = this;

    // 1. Patch FileExplorerView.prototype.getSortedFolderItems
    if (!this.patchedViewProto) {
      const viewProto = Object.getPrototypeOf(view);
      this.patchedViewProto = this.patches.patch(
        viewProto,
        "getSortedFolderItems",
        (orig) =>
          function (this: any, folder: TFolder) {
            const settings = self.getSettings();
            if (!settings.surfaces.explorerSort || !self.isAlphaSort(this.sortOrder)) {
              return orig.call(this, folder);
            }
            if (!(folder instanceof TFolder) || !this.fileItems) {
              return orig.call(this, folder);
            }
            self.sortedFolders.add(folder);
            return self.sortFolderItems(this, folder);
          }
      );
    }

    // Locate sample FileItem and FolderItem prototypes without scanning all items
    const fileItems = view.fileItems;
    for (const path in fileItems) {
      if (!Object.prototype.hasOwnProperty.call(fileItems, path)) continue;
      const item = fileItems[path];
      if (!this.patchedFileProto && item?.file instanceof TFile) {
        const fileProto = Object.getPrototypeOf(item);
        this.patchedFileProto = this.patches.patch(
          fileProto,
          "getTitle",
          (orig) =>
            function (this: any) {
              if (
                self.getSettings().surfaces.explorer &&
                this.file instanceof TFile &&
                this.view?.fileBeingRenamed !== this.file
              ) {
                const title = self.index.get(this.file);
                if (title !== null) return title;
              }
              return orig.call(this);
            }
        );
        this.patches.patch(
          fileProto,
          "startRename",
          (orig) =>
            function (this: any) {
              if (self.getSettings().surfaces.explorer && this.file instanceof TFile) {
                this.innerEl?.setText(this.file.basename);
              }
              return orig.call(this);
            }
        );
      } else if (!this.patchedFolderProto && item?.file instanceof TFolder) {
        const folderProto = Object.getPrototypeOf(item);
        this.patchedFolderProto = this.patches.patch(
          folderProto,
          "getTitle",
          (orig) =>
            function (this: any) {
              if (
                self.getSettings().surfaces.explorer &&
                self.index.getFolderNoteName() !== null &&
                this.file instanceof TFolder &&
                this.view?.fileBeingRenamed !== this.file
              ) {
                const title = self.index.getFolderTitle(this.file);
                if (title !== null) return title;
              }
              return orig.call(this);
            }
        );
        // Lazy-sync collapsed folders on first expand (both previously-rendered child titles and sort order)
        this.patches.patch(
          folderProto,
          "setCollapsed",
          (orig) =>
            function (this: any, collapsed: boolean, animate?: boolean) {
              if (!collapsed && this.file instanceof TFolder) {
                const settings = self.getSettings();
                if (settings.surfaces.explorer && !self.syncedTitleFolders.has(this.file)) {
                  self.syncFolderTitles(this.view, this.file);
                }
                if (
                  settings.surfaces.explorerSort &&
                  self.isAlphaSort(this.view?.sortOrder) &&
                  !self.sortedFolders.has(this.file)
                ) {
                  if (typeof this.sort === "function") {
                    this.sort();
                  }
                  self.sortedFolders.add(this.file);
                }
              }
              return orig.call(this, collapsed, animate);
            }
        );
      }
      if (this.patchedFileProto && this.patchedFolderProto) break;
    }
  }

  /**
   * O(k log k) Schwartzian-transform folder sort using cached Intl.Collator.
   * Separates folders and files in one O(k) pass and precomputes display keys
   * once per child (never inside the comparator).
   */
  sortFolderItems(view: any, folder: TFolder): any[] {
    const children = folder.children;
    const len = children.length;
    const fileItems = view.fileItems;
    const asc = view.sortOrder === "alphabetical";
    const useFolderNotes = this.index.getFolderNoteName() !== null;

    const folders: SortEntry[] = [];
    const files: SortEntry[] = [];

    for (let i = 0; i < len; i++) {
      const child = children[i];
      if (child instanceof TFolder) {
        const key = useFolderNotes
          ? this.index.getFolderTitle(child) ?? child.name
          : child.name;
        folders.push({ file: child, key });
      } else {
        const key =
          child instanceof TFile ? this.index.get(child) ?? child.basename : child.name;
        files.push({ file: child, key });
      }
    }

    if (folders.length > 1) {
      folders.sort((a, b) => {
        const c = COLLATOR.compare(a.key, b.key);
        return c !== 0 ? c : COLLATOR.compare(a.file.name, b.file.name);
      });
    }

    if (files.length > 1) {
      if (asc) {
        files.sort((a, b) => {
          const c = COLLATOR.compare(a.key, b.key);
          return c !== 0 ? c : COLLATOR.compare(a.file.name, b.file.name);
        });
      } else {
        files.sort((a, b) => {
          const c = COLLATOR.compare(b.key, a.key);
          return c !== 0 ? c : COLLATOR.compare(b.file.name, a.file.name);
        });
      }
    }

    const result: any[] = [];
    for (let i = 0; i < folders.length; i++) {
      const item = fileItems[folders[i].file.path];
      if (item) result.push(item);
    }
    for (let i = 0; i < files.length; i++) {
      const item = fileItems[files[i].file.path];
      if (item) result.push(item);
    }
    return result;
  }

  /**
   * Startup / settings refresh: true O(expanded + visible) traversal!
   * Walks ONLY from root into currently expanded folders — never touches
   * collapsed folders or unrendered items regardless of vault size.
   */
  private refreshVisible(withSort: boolean): void {
    const view = this.getExplorerView();
    if (!view || !view.fileItems) return;
    const settings = this.getSettings();
    const fileItems = view.fileItems;
    const doExplorer = settings.surfaces.explorer;
    const doSort = withSort && settings.surfaces.explorerSort && this.isAlphaSort(view.sortOrder);
    const root = this.app.vault.getRoot();

    const visitFolder = (folder: TFolder) => {
      if (doExplorer) this.syncedTitleFolders.add(folder);
      const children = folder.children;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const item = fileItems[child.path];
        if (!item) continue;
        if (doExplorer && item.rendered) {
          item.updateTitle();
        }
        if (child instanceof TFolder && !item.collapsed) {
          if (doSort) {
            if (typeof item.sort === "function") item.sort();
            this.sortedFolders.add(child);
          }
          visitFolder(child);
        }
      }
    };

    visitFolder(root);

    if (doSort && view.tree?.infinityScroll?.rootEl?.vChildren) {
      view.tree.infinityScroll.rootEl.vChildren.setChildren(
        this.sortFolderItems(view, root)
      );
      this.sortedFolders.add(root);
      if (typeof view.tree.applySearchFilter === "function") {
        view.tree.applySearchFilter();
      }
      view.tree.infinityScroll.compute();
    }
  }

  /**
   * Syncs previously-rendered children inside a folder (plus any already-expanded
   * nested subfolders) when that folder is expanded for the first time since enable.
   */
  private syncFolderTitles(view: any, folder: TFolder): void {
    const fileItems = view?.fileItems;
    if (!fileItems) return;
    this.syncedTitleFolders.add(folder);
    const children = folder.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const item = fileItems[child.path];
      if (!item) continue;
      if (item.rendered) {
        item.updateTitle();
      }
      if (child instanceof TFolder && !item.collapsed && !this.syncedTitleFolders.has(child)) {
        this.syncFolderTitles(view, child);
      }
    }
  }

  private restoreVisible(): void {
    const view = this.getExplorerView();
    if (!view || !view.fileItems) return;
    const fileItems = view.fileItems;
    for (const path in fileItems) {
      if (!Object.prototype.hasOwnProperty.call(fileItems, path)) continue;
      const item = fileItems[path];
      if (item && item.rendered) {
        item.updateTitle();
      }
    }
    if (typeof view.requestSort === "function") {
      view.requestSort();
    }
  }

  private isAlphaSort(sortOrder: string): boolean {
    return sortOrder === "alphabetical" || sortOrder === "alphabeticalReverse";
  }

  private queueFolderReposition(folder: TFolder, item: any): void {
    if (!item) {
      this.pendingFullSorts.add(folder);
    } else if (!this.pendingFullSorts.has(folder)) {
      let set = this.pendingSingleMoves.get(folder);
      if (!set) {
        set = new Set();
        this.pendingSingleMoves.set(folder, set);
      }
      set.add(item);
      // If more than 4 items moved in the same folder in one tick, do one full sort of that folder
      if (set.size > 4) {
        this.pendingSingleMoves.delete(folder);
        this.pendingFullSorts.add(folder);
      }
    }

    if (!this.flushScheduled) {
      this.flushScheduled = true;
      const schedule =
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame
          : (fn: () => void) => queueMicrotask(fn);
      schedule(() => this.flushFolderSorts());
    }
  }

  private flushFolderSorts(): void {
    this.flushScheduled = false;
    if (!this.enabled) return;
    const view = this.getExplorerView();
    if (!view || !view.fileItems || !this.isAlphaSort(view.sortOrder)) {
      this.pendingSingleMoves.clear();
      this.pendingFullSorts.clear();
      return;
    }

    let touchedVisible = false;

    for (const [folder, items] of this.pendingSingleMoves) {
      const container = this.getFolderContainer(view, folder);
      if (!container) continue;
      if (!folder.isRoot() && container.collapsed) {
        this.sortedFolders.delete(folder);
        continue;
      }
      if (!this.sortedFolders.has(folder)) {
        const sorted = this.sortFolderItems(view, folder);
        container.vChildren?.setChildren(sorted);
        this.sortedFolders.add(folder);
        touchedVisible = true;
        continue;
      }
      for (const item of items) {
        if (this.repositionSingleItem(view, container, item)) {
          touchedVisible = true;
        }
      }
    }
    this.pendingSingleMoves.clear();

    for (const folder of this.pendingFullSorts) {
      const container = this.getFolderContainer(view, folder);
      if (!container) continue;
      if (!folder.isRoot() && container.collapsed) {
        this.sortedFolders.delete(folder);
        continue;
      }
      const sorted = this.sortFolderItems(view, folder);
      container.vChildren?.setChildren(sorted);
      this.sortedFolders.add(folder);
      touchedVisible = true;
    }
    this.pendingFullSorts.clear();

    if (touchedVisible && view.tree?.infinityScroll) {
      view.tree.infinityScroll.compute();
    }
  }

  private getFolderContainer(view: any, folder: TFolder): any {
    if (folder.isRoot()) {
      return view.tree?.infinityScroll?.rootEl ?? null;
    }
    return view.fileItems?.[folder.path] ?? null;
  }

  /**
   * Incremental O(log k) binary-search reposition of ONE changed item inside
   * its already-sorted parent folder's `vChildren.children`.
   */
  private repositionSingleItem(view: any, container: any, item: any): boolean {
    const vChildren = container?.vChildren;
    const list: any[] | undefined = vChildren?.children;
    if (!Array.isArray(list) || list.length <= 1) return false;

    const currentIdx = list.indexOf(item);
    if (currentIdx === -1) {
      vChildren.setChildren(this.sortFolderItems(view, item.file.parent));
      return true;
    }

    const isFolder = item.file instanceof TFolder;
    const asc = isFolder || view.sortOrder === "alphabetical";
    const itemKey = this.getItemSortKey(item);
    const itemName = item.file.name;

    // Binary-search boundary between folders (prefix) and files (suffix)
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].file instanceof TFolder) lo = mid + 1;
      else hi = mid;
    }
    const firstFileIdx = lo;

    // Remove item temporarily (or find insertion index excluding currentIdx)
    const rangeStart = isFolder ? 0 : firstFileIdx;
    const rangeEnd = isFolder ? firstFileIdx : list.length;

    // Check if already in valid sorted position relative to neighbors -> O(1) early exit!
    const prevOk =
      currentIdx === rangeStart ||
      this.compareItemToKey(list[currentIdx - 1], itemKey, itemName, asc) <= 0;
    const nextOk =
      currentIdx + 1 === rangeEnd ||
      this.compareItemToKey(list[currentIdx + 1], itemKey, itemName, asc) >= 0;
    if (prevOk && nextOk) {
      return false;
    }

    // Copy & splice out item, then binary search new slot in [rangeStart, rangeEnd - 1]
    const next = list.slice();
    next.splice(currentIdx, 1);

    let bLo = rangeStart;
    let bHi = rangeEnd - 1;
    while (bLo < bHi) {
      const mid = (bLo + bHi) >>> 1;
      if (this.compareItemToKey(next[mid], itemKey, itemName, asc) < 0) {
        bLo = mid + 1;
      } else {
        bHi = mid;
      }
    }

    next.splice(bLo, 0, item);
    vChildren.setChildren(next);
    return true;
  }

  private getItemSortKey(item: any): string {
    const f = item.file;
    if (f instanceof TFolder) {
      return this.index.getFolderNoteName() !== null
        ? this.index.getFolderTitle(f) ?? f.name
        : f.name;
    }
    return f instanceof TFile ? this.index.get(f) ?? f.basename : f.name;
  }

  private compareItemToKey(
    other: any,
    key: string,
    name: string,
    asc: boolean
  ): number {
    const otherKey = this.getItemSortKey(other);
    let c = COLLATOR.compare(otherKey, key);
    if (c === 0) c = COLLATOR.compare(other.file.name, name);
    return asc ? c : -c;
  }
}
