import type { App, CachedMetadata, TAbstractFile, TFile, TFolder } from "obsidian";
import type { FastTitleSettings, SearchIndex, TitleDelta } from "./types";

export const NON_ASCII_BIT = 1 << 27;

/**
 * Compute a 32-bit character presence bitmask for fast ASCII fuzzy prefiltering:
 * - bits 0..25: ASCII a-z (case-folded)
 * - bit 26: ASCII 0-9
 * - bit 27 (NON_ASCII_BIT): string contains any code unit > 127
 */
export function computeTitleMask(str: string): number {
  let mask = 0;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    let c = str.charCodeAt(i);
    if (c > 127) {
      mask |= NON_ASCII_BIT;
    } else if (c >= 65 && c <= 90) {
      mask |= 1 << (c - 65);
    } else if (c >= 97 && c <= 122) {
      mask |= 1 << (c - 97);
    } else if (c >= 48 && c <= 57) {
      mask |= 1 << 26;
    }
  }
  return mask >>> 0;
}

/**
 * Compute query mask for prefiltering. Returns 0 if the query contains any
 * non-ASCII character (so callers skip the bitmask and run full fuzzy matching).
 */
export function computeQueryMask(query: string): number {
  let mask = 0;
  const len = query.length;
  for (let i = 0; i < len; i++) {
    const c = query.charCodeAt(i);
    if (c > 127) return 0;
    if (c >= 65 && c <= 90) {
      mask |= 1 << (c - 65);
    } else if (c >= 97 && c <= 122) {
      mask |= 1 << (c - 97);
    } else if (c >= 48 && c <= 57) {
      mask |= 1 << 26;
    }
  }
  return mask >>> 0;
}

type ExtractorFn = (cache: CachedMetadata | null | undefined) => string | null;

function coerceValue(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      const item = val[i];
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) return trimmed;
      } else if (typeof item === "number") {
        return String(item);
      }
    }
  }
  return null;
}

function readH1(cache: CachedMetadata | null | undefined): string | null {
  const headings = cache?.headings;
  if (!headings) return null;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].level === 1) {
      const t = headings[i].heading.trim();
      if (t.length > 0) return t;
    }
  }
  return null;
}

/**
 * Pre-compile the frontmatter title extractor once per settings update.
 * Common case (single flat key like "title", no H1 fallback) is a single
 * monomorphic property lookup with zero allocations and zero exceptions.
 */
export function compileExtractor(
  propertyKeys: string[],
  fallbackToH1: boolean
): ExtractorFn {
  const cleanKeys = propertyKeys
    .map((k) => k.trim())
    .filter((k) => k.length > 0);

  if (cleanKeys.length === 0) {
    return fallbackToH1 ? readH1 : () => null;
  }

  // Ultra-fast path: single flat property key, no dot notation
  if (cleanKeys.length === 1 && cleanKeys[0].indexOf(".") === -1) {
    const key = cleanKeys[0];
    if (!fallbackToH1) {
      return (cache) => {
        const fm = cache?.frontmatter;
        if (!fm) return null;
        const raw = fm[key];
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          return trimmed.length > 0 ? trimmed : null;
        }
        return raw === undefined || raw === null ? null : coerceValue(raw);
      };
    }
    return (cache) => {
      const fm = cache?.frontmatter;
      if (fm) {
        const raw = fm[key];
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (trimmed.length > 0) return trimmed;
        } else if (raw !== undefined && raw !== null) {
          const coerced = coerceValue(raw);
          if (coerced !== null) return coerced;
        }
      }
      return readH1(cache);
    };
  }

  // Pre-split any dotted paths once at compile time
  const compiledPaths: (string | string[])[] = cleanKeys.map((k) =>
    k.indexOf(".") === -1 ? k : k.split(".")
  );

  return (cache) => {
    const fm = cache?.frontmatter;
    if (fm) {
      for (let i = 0; i < compiledPaths.length; i++) {
        const spec = compiledPaths[i];
        let val: unknown;
        if (typeof spec === "string") {
          val = fm[spec];
        } else {
          let cur: any = fm;
          for (let j = 0; j < spec.length; j++) {
            if (cur === null || cur === undefined || typeof cur !== "object") {
              cur = undefined;
              break;
            }
            cur = cur[spec[j]];
          }
          val = cur;
        }
        if (val !== undefined && val !== null) {
          const coerced = coerceValue(val);
          if (coerced !== null) return coerced;
        }
      }
    }
    return fallbackToH1 ? readH1(cache) : null;
  };
}

/**
 * Shared O(1) lazy title index with:
 * - Zero startup vault scan (populates entries lazily on first read).
 * - Strict title-delta gating on metadataCache "changed" events.
 * - Optional lazy bitmask-accelerated parallel arrays for Quick Switcher.
 */
export class TitleIndex {
  private byPath = new Map<string, string | null>();
  private extract: ExtractorFn;
  private folderNoteName: string | null = null;

  // Lazily built compact search arrays (only initialized on first Quick Switcher query)
  private searchVersion = 0;
  private searchBuilt = false;
  private searchCount = 0;
  private searchFiles: TFile[] = [];
  private searchTitles: string[] = [];
  private searchMasks: Uint32Array = new Uint32Array(0);
  private searchPathToSlot = new Map<string, number>();

  constructor(private app: App, settings: FastTitleSettings) {
    this.extract = compileExtractor(settings.propertyKeys, settings.fallbackToH1);
    this.folderNoteName = normalizeFolderNote(settings.folderNoteFilename);
  }

  reconfigure(settings: FastTitleSettings): void {
    this.extract = compileExtractor(settings.propertyKeys, settings.fallbackToH1);
    this.folderNoteName = normalizeFolderNote(settings.folderNoteFilename);
    this.clear();
  }

  clear(): void {
    this.byPath.clear();
    this.invalidateSearchIndex();
  }

  getFolderNoteName(): string | null {
    return this.folderNoteName;
  }

  /**
   * Look up frontmatter title for a TFile. O(1) cached; lazily reads
   * metadataCache on first access. Returns null if no custom title applies.
   */
  get(file: TFile | null | undefined): string | null {
    if (!file || file.extension !== "md") return null;
    const path = file.path;
    const cached = this.byPath.get(path);
    if (cached !== undefined) return cached;
    const title = this.extract(this.app.metadataCache.getFileCache(file));
    this.byPath.set(path, title);
    return title;
  }

  /**
   * Look up frontmatter title by vault path string (useful for DeferredView,
   * GraphNode.id, and Bookmarks where we may not have a TFile handy).
   */
  getByPath(path: string | null | undefined): string | null {
    if (!path || !path.endsWith(".md")) return null;
    const cached = this.byPath.get(path);
    if (cached !== undefined) return cached;
    const title = this.extract(this.app.metadataCache.getCache(path));
    this.byPath.set(path, title);
    return title;
  }

  /**
   * Display name for a TFile: frontmatter title or basename fallback.
   */
  getDisplayName(file: TFile): string {
    return this.get(file) ?? file.basename;
  }

  /**
   * Optional folder title via configured folder note (e.g. "index.md").
   */
  getFolderTitle(folder: TFolder): string | null {
    const noteName = this.folderNoteName;
    if (!noteName || folder.isRoot()) return null;
    const notePath = folder.path + "/" + noteName;
    return this.getByPath(notePath);
  }

  /**
   * If `path` is a folder note (e.g. "projects/index.md"), returns parent folder path.
   */
  getFolderPathForNote(path: string): string | null {
    const noteName = this.folderNoteName;
    if (!noteName) return null;
    const slash = path.lastIndexOf("/");
    if (slash <= 0) return null;
    if (path.length - slash - 1 !== noteName.length) return null;
    if (!path.endsWith(noteName)) return null;
    return path.slice(0, slash);
  }

  /**
   * Title-delta gate called on `metadataCache.on("changed", file, _data, cache)`.
   * Returns null immediately if the resolved title did not change (99%+ of edits).
   */
  onMetadataChanged(
    file: TFile,
    cache: CachedMetadata | null | undefined
  ): TitleDelta | null {
    if (file.extension !== "md") return null;
    const path = file.path;
    const next = this.extract(cache ?? this.app.metadataCache.getFileCache(file));
    const prev = this.byPath.get(path);

    if (prev === next) {
      // Unchanged title: zero downstream UI work.
      return null;
    }

    this.byPath.set(path, next);

    if (this.searchBuilt) {
      this.syncSearchSlot(file, next);
      this.searchVersion++;
    }

    // If we had never seen this file before and it still has no title, nothing to update.
    if (prev === undefined && next === null) {
      return null;
    }

    return {
      file,
      path,
      oldTitle: prev ?? null,
      newTitle: next,
    };
  }

  onFileRenamed(file: TAbstractFile, oldPath: string): void {
    const prev = this.byPath.get(oldPath);
    if (prev !== undefined) {
      this.byPath.delete(oldPath);
      this.byPath.set(file.path, prev);
    }
    if (this.searchBuilt) {
      this.searchVersion++;
      const slot = this.searchPathToSlot.get(oldPath);
      if (slot !== undefined) {
        this.searchPathToSlot.delete(oldPath);
        const title = this.searchTitles[slot];
        if ((file as TFile).extension === "md" && title && title !== (file as TFile).basename) {
          this.searchFiles[slot] = file as TFile;
          this.searchPathToSlot.set(file.path, slot);
        } else {
          this.removeSearchSlot(slot);
        }
      } else if ((file as TFile).extension === "md") {
        const title = this.get(file as TFile);
        if (title !== null && title !== (file as TFile).basename) {
          this.syncSearchSlot(file as TFile, title);
        }
      }
    }
  }

  onFileDeleted(path: string): void {
    this.byPath.delete(path);
    if (this.searchBuilt) {
      this.searchVersion++;
      const slot = this.searchPathToSlot.get(path);
      if (slot !== undefined) {
        this.searchPathToSlot.delete(path);
        this.removeSearchSlot(slot);
      }
    }
  }

  /**
   * Returns the compact parallel arrays of titled markdown files for Quick Switcher.
   * Built lazily on first call, then maintained in O(1) incrementally.
   */
  getSearchIndex(): SearchIndex {
    if (!this.searchBuilt) {
      this.buildSearchIndex();
    }
    return {
      version: this.searchVersion,
      count: this.searchCount,
      files: this.searchFiles,
      titles: this.searchTitles,
      masks: this.searchMasks,
    };
  }

  private invalidateSearchIndex(): void {
    this.searchVersion++;
    this.searchBuilt = false;
    this.searchCount = 0;
    this.searchFiles.length = 0;
    this.searchTitles.length = 0;
    this.searchMasks = new Uint32Array(0);
    this.searchPathToSlot.clear();
  }

  private buildSearchIndex(): void {
    const mdFiles = this.app.vault.getMarkdownFiles();
    const len = mdFiles.length;
    const files: TFile[] = [];
    const titles: string[] = [];
    const masksTmp = new Uint32Array(len);
    const pathToSlot = new Map<string, number>();
    const metaCache = this.app.metadataCache;
    let count = 0;

    for (let i = 0; i < len; i++) {
      const file = mdFiles[i];
      const path = file.path;
      let title = this.byPath.get(path);
      if (title === undefined) {
        title = this.extract(metaCache.getFileCache(file));
        this.byPath.set(path, title);
      }
      if (title !== null && title !== file.basename) {
        files.push(file);
        titles.push(title);
        masksTmp[count] = computeTitleMask(title);
        pathToSlot.set(path, count);
        count++;
      }
    }

    // Reserve small headroom for incremental additions without resizing immediately
    const cap = Math.max(count + 32, 64);
    const masks = new Uint32Array(cap);
    masks.set(masksTmp.subarray(0, count));

    this.searchFiles = files;
    this.searchTitles = titles;
    this.searchMasks = masks;
    this.searchPathToSlot = pathToSlot;
    this.searchCount = count;
    this.searchBuilt = true;
  }

  private syncSearchSlot(file: TFile, title: string | null): void {
    const path = file.path;
    const existing = this.searchPathToSlot.get(path);
    const keep = title !== null && title !== file.basename;

    if (!keep) {
      if (existing !== undefined) {
        this.searchPathToSlot.delete(path);
        this.removeSearchSlot(existing);
      }
      return;
    }

    const mask = computeTitleMask(title);
    if (existing !== undefined) {
      this.searchFiles[existing] = file;
      this.searchTitles[existing] = title;
      this.searchMasks[existing] = mask;
      return;
    }

    const slot = this.searchCount++;
    if (slot >= this.searchMasks.length) {
      const nextMasks = new Uint32Array(Math.max(this.searchMasks.length * 2, 64));
      nextMasks.set(this.searchMasks);
      this.searchMasks = nextMasks;
    }
    this.searchFiles[slot] = file;
    this.searchTitles[slot] = title;
    this.searchMasks[slot] = mask;
    this.searchPathToSlot.set(path, slot);
  }

  private removeSearchSlot(slot: number): void {
    const last = --this.searchCount;
    if (slot !== last) {
      const movedFile = this.searchFiles[last];
      this.searchFiles[slot] = movedFile;
      this.searchTitles[slot] = this.searchTitles[last];
      this.searchMasks[slot] = this.searchMasks[last];
      this.searchPathToSlot.set(movedFile.path, slot);
    }
    this.searchFiles.length = this.searchCount;
    this.searchTitles.length = this.searchCount;
  }
}

function normalizeFolderNote(raw: string): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) return null;
  return trimmed.endsWith(".md") ? trimmed : trimmed + ".md";
}
