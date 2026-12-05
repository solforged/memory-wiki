export type InlineTitleEditMode = "filename" | "frontmatter";

export interface FastTitleSettings {
  /** Ordered frontmatter keys to inspect (supports dot paths like "meta.title"). */
  propertyKeys: string[];
  /** Fall back to the first H1 heading when no frontmatter property matches. */
  fallbackToH1: boolean;
  /** Optional index note filename (e.g. "index.md") used to title parent folders in File Explorer. */
  folderNoteFilename: string;
  /** What editing the inline title or view header edits. */
  inlineTitleEditMode: InlineTitleEditMode;
  /** Per-surface toggles. */
  surfaces: {
    explorer: boolean;
    explorerSort: boolean;
    tabs: boolean;
    viewHeader: boolean;
    inlineTitle: boolean;
    windowTitle: boolean;
    quickSwitcher: boolean;
    linkSuggest: boolean;
    search: boolean;
    backlinks: boolean;
    outgoingLinks: boolean;
    bookmarks: boolean;
    graph: boolean;
    canvas: boolean;
    readingLinks: boolean;
    livePreviewLinks: boolean;
  };
}

export const DEFAULT_SETTINGS: FastTitleSettings = {
  propertyKeys: ["title"],
  fallbackToH1: false,
  folderNoteFilename: "",
  inlineTitleEditMode: "filename",
  surfaces: {
    explorer: true,
    explorerSort: true,
    tabs: true,
    viewHeader: true,
    inlineTitle: true,
    windowTitle: true,
    quickSwitcher: true,
    linkSuggest: true,
    search: true,
    backlinks: true,
    outgoingLinks: true,
    bookmarks: true,
    graph: true,
    canvas: true,
    readingLinks: true,
    livePreviewLinks: true,
  },
};

export interface TitleDelta {
  file: any; // TFile
  path: string;
  oldTitle: string | null;
  newTitle: string | null;
}

export interface SearchIndex {
  readonly version: number;
  readonly count: number;
  readonly files: any[]; // TFile[]
  readonly titles: string[];
  readonly masks: Uint32Array;
}

export interface SurfaceController {
  readonly name: string;
  enable(): void;
  disable(): void;
  onTitleChanged?(delta: TitleDelta): void;
  onFileRenamed?(file: any, oldPath: string): void;
  onFileDeleted?(path: string): void;
  onLayoutChange?(): void;
  onRefreshAll?(): void;
}
