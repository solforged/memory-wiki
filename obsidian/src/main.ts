import { Plugin, TFile, type CachedMetadata } from "obsidian";
import { FastTitleSettingTab } from "./settings";
import { TitleIndex } from "./title-index";
import { ExplorerSurface } from "./surfaces/explorer";
import { ViewsSurface } from "./surfaces/views";
import { SwitcherSurface } from "./surfaces/switcher";
import { SearchSurface } from "./surfaces/search";
import { BookmarksSurface } from "./surfaces/bookmarks";
import { GraphCanvasSurface } from "./surfaces/graph";
import { LinksSurface } from "./surfaces/links";
import {
  DEFAULT_SETTINGS,
  type FastTitleSettings,
  type SurfaceController,
  type TitleDelta,
} from "./types";

function mergeSettings(raw: Partial<FastTitleSettings> | null | undefined): FastTitleSettings {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_SETTINGS,
      propertyKeys: [...DEFAULT_SETTINGS.propertyKeys],
      surfaces: { ...DEFAULT_SETTINGS.surfaces },
    };
  }
  return {
    propertyKeys:
      Array.isArray(raw.propertyKeys) && raw.propertyKeys.length > 0
        ? raw.propertyKeys.filter((k) => typeof k === "string" && k.trim().length > 0)
        : [...DEFAULT_SETTINGS.propertyKeys],
    fallbackToH1: Boolean(raw.fallbackToH1),
    folderNoteFilename:
      typeof raw.folderNoteFilename === "string" ? raw.folderNoteFilename : "",
    inlineTitleEditMode:
      raw.inlineTitleEditMode === "frontmatter" ? "frontmatter" : "filename",
    surfaces: {
      ...DEFAULT_SETTINGS.surfaces,
      ...(raw.surfaces && typeof raw.surfaces === "object" ? raw.surfaces : {}),
    },
  };
}

export default class FastFrontmatterTitlePlugin extends Plugin {
  settings: FastTitleSettings = mergeSettings(null);
  index!: TitleIndex;
  private surfaces: SurfaceController[] = [];
  private loadDurationMs = 0;
  private layoutReadyDurationMs = 0;

  async onload(): Promise<void> {
    const t0 = performance.now();
    this.settings = mergeSettings(await this.loadData());
    this.index = new TitleIndex(this.app, this.settings);

    const getSettings = () => this.settings;

    this.surfaces = [
      new ExplorerSurface(this.app, this.index, getSettings),
      new ViewsSurface(this.app, this.index, getSettings),
      new SwitcherSurface(this.app, this.index, getSettings),
      new SearchSurface(this.app, this.index, getSettings),
      new BookmarksSurface(this.app, this.index, getSettings),
      new GraphCanvasSurface(this.app, this.index, getSettings),
      new LinksSurface(this, this.app, this.index, getSettings),
    ];

    this.addSettingTab(new FastTitleSettingTab(this.app, this));

    // Register core metadata & vault event hooks
    this.registerEvent(
      this.app.metadataCache.on(
        "changed",
        (file: TFile, _data: string, cache: CachedMetadata) => {
          const delta = this.index.onMetadataChanged(file, cache);
          if (delta !== null) {
            this.dispatchTitleDelta(delta);
          }
        }
      )
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.index.onFileRenamed(file, oldPath);
        for (let i = 0; i < this.surfaces.length; i++) {
          this.surfaces[i].onFileRenamed?.(file, oldPath);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.index.onFileDeleted(file.path);
        for (let i = 0; i < this.surfaces.length; i++) {
          this.surfaces[i].onFileDeleted?.(file.path);
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        for (let i = 0; i < this.surfaces.length; i++) {
          this.surfaces[i].onLayoutChange?.();
        }
      })
    );

    this.app.workspace.onLayoutReady(() => {
      const r0 = performance.now();
      for (let i = 0; i < this.surfaces.length; i++) {
        this.surfaces[i].enable();
      }
      this.layoutReadyDurationMs = performance.now() - r0;
    });

    this.loadDurationMs = performance.now() - t0;
  }

  onunload(): void {
    for (let i = this.surfaces.length - 1; i >= 0; i--) {
      try {
        this.surfaces[i].disable();
      } catch (err) {
        console.error(`[fast-frontmatter-title] failed disabling ${this.surfaces[i].name}:`, err);
      }
    }
    this.surfaces.length = 0;
    this.index?.clear();
  }

  async applySettingsChange(reindex: boolean): Promise<void> {
    await this.saveData(this.settings);
    if (reindex) {
      this.index.reconfigure(this.settings);
    }
    for (let i = 0; i < this.surfaces.length; i++) {
      this.surfaces[i].onRefreshAll?.();
    }
  }

  getDiagnostics(): {
    loadDurationMs: number;
    layoutReadyDurationMs: number;
    surfaces: string[];
  } {
    return {
      loadDurationMs: this.loadDurationMs,
      layoutReadyDurationMs: this.layoutReadyDurationMs,
      surfaces: this.surfaces.map((s) => s.name),
    };
  }

  private dispatchTitleDelta(delta: TitleDelta): void {
    for (let i = 0; i < this.surfaces.length; i++) {
      this.surfaces[i].onTitleChanged?.(delta);
    }
  }
}
