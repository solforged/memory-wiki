import { TFolder, type App, type EventRef } from "obsidian";
import { PatchGroup } from "../patch";
import type { TitleIndex } from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

/**
 * Aligns Bookmarks sidebar, Bookmark Add/Edit modal placeholder, and Quick
 * Switcher bookmark matches via ONE native hook on
 * `BookmarksPlugin.prototype.getItemTitle` — zero MutationObservers, zero timers.
 */
export class BookmarksSurface implements SurfaceController {
  readonly name = "bookmarks";
  private patches = new PatchGroup();
  private enabled = false;
  private bookmarkedPaths = new Set<string>();
  private eventRef: EventRef | null = null;
  private pluginInstance: any = null;

  constructor(
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.ensurePatched();
    this.rebuildPathSet();
    this.refreshView();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    if (this.eventRef && this.pluginInstance?.offref) {
      this.pluginInstance.offref(this.eventRef);
    }
    this.eventRef = null;
    this.patches.restoreAll();
    this.bookmarkedPaths.clear();
    this.refreshView();
    this.pluginInstance = null;
  }

  onLayoutChange(): void {
    if (!this.enabled) return;
    if (!this.pluginInstance) {
      this.ensurePatched();
      if (this.pluginInstance) {
        this.rebuildPathSet();
        this.refreshView();
      }
    }
  }

  onRefreshAll(): void {
    if (!this.enabled) return;
    this.ensurePatched();
    this.rebuildPathSet();
    this.refreshView();
  }

  onTitleChanged(delta: TitleDelta): void {
    if (!this.enabled || !this.getSettings().surfaces.bookmarks) return;
    const isDirect = this.bookmarkedPaths.has(delta.path);
    const folderPath = this.index.getFolderPathForNote(delta.path);
    const isFolder = folderPath !== null && this.bookmarkedPaths.has(folderPath);
    if (!isDirect && !isFolder) return;
    this.refreshView(isDirect ? delta.path : folderPath);
  }

  private getBookmarksPlugin(): any {
    return (this.app as any).internalPlugins?.getEnabledPluginById?.("bookmarks") ?? null;
  }

  private ensurePatched(): void {
    const bm = this.getBookmarksPlugin();
    if (!bm) return;
    this.pluginInstance = bm;

    const proto = Object.getPrototypeOf(bm);
    const self = this;

    this.patches.patch(
      proto,
      "getItemTitle",
      (orig) =>
        function (this: any, item: any) {
          if (self.getSettings().surfaces.bookmarks && item && !item.title) {
            if (item.type === "file" && typeof item.path === "string") {
              const title = self.index.getByPath(item.path);
              if (title !== null) {
                return item.subpath ? title + item.subpath : title;
              }
            } else if (
              item.type === "folder" &&
              typeof item.path === "string" &&
              self.index.getFolderNoteName() !== null
            ) {
              const folder = self.app.vault.getAbstractFileByPath(item.path);
              if (folder instanceof TFolder) {
                const title = self.index.getFolderTitle(folder);
                if (title !== null) return title;
              }
            }
          }
          return orig.call(this, item);
        }
    );

    if (typeof bm.on === "function" && !this.eventRef) {
      this.eventRef = bm.on("changed", () => this.rebuildPathSet());
    }
  }

  private rebuildPathSet(): void {
    this.bookmarkedPaths.clear();
    const bm = this.pluginInstance ?? this.getBookmarksPlugin();
    if (!bm?.items) return;
    const walk = (items: any[]) => {
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if ((it.type === "file" || it.type === "folder") && typeof it.path === "string") {
          this.bookmarkedPaths.add(it.path);
        } else if (it.type === "group" && Array.isArray(it.items)) {
          walk(it.items);
        }
      }
    };
    walk(bm.items);
  }

  private refreshView(onlyPath: string | null = null): void {
    const bm = this.pluginInstance ?? this.getBookmarksPlugin();
    const leaves = this.app.workspace.getLeavesOfType("bookmarks");
    for (let i = 0; i < leaves.length; i++) {
      const view = (leaves[i] as any).view;
      const itemDoms: WeakMap<any, any> | Map<any, any> | undefined = view?.itemDoms;
      if (itemDoms && bm?.items) {
        const walk = (items: any[]) => {
          for (let j = 0; j < items.length; j++) {
            const it = items[j];
            if (it.type === "group" && Array.isArray(it.items)) {
              walk(it.items);
            } else if (!onlyPath || it.path === onlyPath) {
              const dom = itemDoms.get(it);
              if (typeof dom?.update === "function") dom.update();
            }
          }
        };
        walk(bm.items);
      } else if (typeof view?.update === "function") {
        view.update();
      }
    }
  }
}
