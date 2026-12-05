import { MarkdownView, TFile, type App, type WorkspaceLeaf } from "obsidian";
import { PatchGroup } from "../patch";
import type { TitleIndex } from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

/**
 * Aligns Tabs (including Deferred tabs without un-deferring them!),
 * View Header titles, Inline Titles (Live Preview & Reading View),
 * and the Window Title via native prototype hooks + one delegated focusin
 * listener per window (zero fake DOM nodes, zero MutationObservers).
 */
export class ViewsSurface implements SurfaceController {
  readonly name = "views";
  private patches = new PatchGroup();
  private enabled = false;
  private patchedLeaf = false;
  private patchedMarkdown = false;
  private attachedDocs = new WeakSet<Document>();
  private docCleanup: Array<() => void> = [];

  constructor(
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.ensurePatched();
    this.attachWindowFocusListeners();
    this.refreshAllOpenLeaves();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.patches.restoreAll();
    this.patchedLeaf = false;
    this.patchedMarkdown = false;
    for (let i = 0; i < this.docCleanup.length; i++) {
      this.docCleanup[i]();
    }
    this.docCleanup.length = 0;
    this.attachedDocs = new WeakSet<Document>();
    this.refreshAllOpenLeaves(true);
  }

  onLayoutChange(): void {
    if (!this.enabled) return;
    if (!this.patchedLeaf || !this.patchedMarkdown) {
      const hadMd = this.patchedMarkdown;
      this.ensurePatched();
      if (!hadMd && this.patchedMarkdown) {
        this.refreshAllOpenLeaves();
      }
    }
    this.attachWindowFocusListeners();
  }

  onRefreshAll(): void {
    if (!this.enabled) return;
    this.ensurePatched();
    this.refreshAllOpenLeaves();
  }

  onTitleChanged(delta: TitleDelta): void {
    if (!this.enabled) return;
    const settings = this.getSettings();
    const s = settings.surfaces;
    if (!s.tabs && !s.viewHeader && !s.inlineTitle && !s.windowTitle) return;

    let touchedActive = false;
    const activeLeaf = (this.app.workspace as any).activeLeaf;

    this.app.workspace.iterateAllLeaves((leaf: any) => {
      const leafPath = this.getLeafFilePath(leaf);
      if (leafPath !== delta.path) return;
      this.updateLeaf(leaf, false);
      if (leaf === activeLeaf) touchedActive = true;
    });

    if (touchedActive && s.windowTitle) {
      (this.app.workspace as any).updateTitle?.();
    }
  }

  private getLeafFilePath(leaf: any): string | null {
    const view = leaf?.view;
    if (!view) return null;
    if (view.file instanceof TFile) return view.file.path;
    if (leaf.isDeferred && view.viewType === "markdown") {
      const p = view.state?.file;
      return typeof p === "string" ? p : null;
    }
    return null;
  }

  private resolveTitleForFile(file: TFile | null | undefined): string | null {
    if (!file || file.extension !== "md") return null;
    return this.index.get(file);
  }

  private ensurePatched(): void {
    const self = this;

    // 1. Patch WorkspaceLeaf.prototype.getDisplayText + Workspace.prototype.updateTitle
    if (!this.patchedLeaf) {
      let sampleLeaf: any = null;
      this.app.workspace.iterateAllLeaves((leaf) => {
        if (!sampleLeaf) sampleLeaf = leaf;
      });
      if (sampleLeaf) {
        const leafProto = Object.getPrototypeOf(sampleLeaf);
        this.patchedLeaf = this.patches.patch(
          leafProto,
          "getDisplayText",
          (orig) =>
            function (this: any) {
              if (self.getSettings().surfaces.tabs) {
                const view = this.view;
                if (view?.file instanceof TFile && view.file.extension === "md") {
                  const title = self.index.get(view.file);
                  if (title !== null) return title;
                } else if (this.isDeferred && view?.viewType === "markdown") {
                  const filePath = view.state?.file;
                  if (typeof filePath === "string") {
                    const title = self.index.getByPath(filePath);
                    if (title !== null) return title;
                  }
                }
              }
              return orig.call(this);
            }
        );

        const wsProto = Object.getPrototypeOf(this.app.workspace);
        this.patches.patch(
          wsProto,
          "updateTitle",
          (orig) =>
            function (this: any) {
              const s = self.getSettings().surfaces;
              // If tabs === windowTitle, native updateTitle reads leaf.getDisplayText() accurately!
              if (s.windowTitle === s.tabs) {
                return orig.call(this);
              }
              const leaf = this.getMostRecentLeaf?.(this.rootSplit);
              if (!leaf) return orig.call(this);
              if (s.windowTitle) {
                const p = self.getLeafFilePath(leaf);
                const title = p ? self.index.getByPath(p) : null;
                if (title !== null && typeof this.app?.getAppTitle === "function") {
                  document.title = this.app.getAppTitle(title.trim());
                  return;
                }
                return orig.call(this);
              } else {
                // tabs is on, windowTitle is off -> show raw basename in window title
                const view = leaf.view;
                const base =
                  view?.file instanceof TFile
                    ? view.file.basename
                    : leaf.isDeferred && typeof view?.title === "string"
                      ? view.title
                      : null;
                if (base !== null && typeof this.app?.getAppTitle === "function") {
                  document.title = this.app.getAppTitle(base.trim());
                  return;
                }
                return orig.call(this);
              }
            }
        );
      }
    }

    // 2. Patch MarkdownView / EditableFileView / FileView prototypes
    if (!this.patchedMarkdown) {
      const mdLeaf = this.app.workspace.getLeavesOfType("markdown")[0];
      const mv: any = mdLeaf?.view;
      if (mv && mv instanceof MarkdownView) {
        const mvProto = Object.getPrototypeOf(mv);
        const efvProto = Object.getPrototypeOf(mvProto);
        const fvProto = Object.getPrototypeOf(efvProto);

        // FileView.loadFile -> updates titleEl
        this.patches.patch(
          fvProto,
          "loadFile",
          (orig) =>
            async function (this: any, file: TFile) {
              const res = await orig.call(this, file);
              if (
                self.getSettings().surfaces.viewHeader &&
                this.file instanceof TFile &&
                this.titleEl &&
                this.titleEl !== this.titleEl.ownerDocument?.activeElement
              ) {
                const title = self.resolveTitleForFile(this.file);
                if (title !== null) this.titleEl.setText(title);
              }
              return res;
            }
        );

        // FileView.onRename -> keep view header aligned after rename
        this.patches.patch(
          fvProto,
          "onRename",
          (orig) =>
            async function (this: any, file: any) {
              const res = await orig.call(this, file);
              if (
                self.getSettings().surfaces.viewHeader &&
                file === this.file &&
                this.titleEl
              ) {
                const title = self.resolveTitleForFile(this.file);
                if (title !== null) this.titleEl.setText(title);
              }
              return res;
            }
        );

        // MarkdownView.onLoadFile -> updates inlineTitleEl synchronously before paint (zero flicker!)
        this.patches.patch(
          mvProto,
          "onLoadFile",
          (orig) =>
            async function (this: any, file: TFile) {
              const p = orig.call(this, file);
              if (
                self.getSettings().surfaces.inlineTitle &&
                file instanceof TFile &&
                this.inlineTitleEl &&
                this.inlineTitleEl !== this.inlineTitleEl.ownerDocument?.activeElement
              ) {
                const title = self.resolveTitleForFile(file);
                if (title !== null) this.inlineTitleEl.setText(title);
              }
              const res = await p;
              if (
                self.getSettings().surfaces.inlineTitle &&
                this.file instanceof TFile &&
                this.inlineTitleEl &&
                this.inlineTitleEl !== this.inlineTitleEl.ownerDocument?.activeElement
              ) {
                const title = self.resolveTitleForFile(this.file);
                if (title !== null && this.inlineTitleEl.textContent !== title) {
                  this.inlineTitleEl.setText(title);
                }
              }
              return res;
            }
        );

        // MarkdownView.onRename -> keep inline title aligned after rename
        this.patches.patch(
          mvProto,
          "onRename",
          (orig) =>
            async function (this: any, file: any) {
              const res = await orig.call(this, file);
              if (
                self.getSettings().surfaces.inlineTitle &&
                file === this.file &&
                this.inlineTitleEl
              ) {
                const title = self.resolveTitleForFile(this.file);
                if (title !== null) this.inlineTitleEl.setText(title);
              }
              return res;
            }
        );

        // EditableFileView.saveTitle -> handles frontmatter edit mode & prevents accidental rename
        this.patches.patch(
          efvProto,
          "saveTitle",
          (orig) =>
            async function (this: any, el: HTMLElement) {
              const settings = self.getSettings();
              const isInline = el === this.inlineTitleEl;
              const isHeader = el === this.titleEl;
              if (
                (isInline && settings.surfaces.inlineTitle) ||
                (isHeader && settings.surfaces.viewHeader)
              ) {
                if (
                  settings.inlineTitleEditMode === "frontmatter" &&
                  this.file instanceof TFile &&
                  this.file.extension === "md" &&
                  this.file === this.fileBeingRenamed
                ) {
                  const nextText = (el.textContent ?? "").trim();
                  const curTitle = self.index.get(this.file) ?? this.file.basename;
                  if (nextText && nextText !== curTitle) {
                    const key = settings.propertyKeys[0]?.trim() || "title";
                    if (key.indexOf(".") === -1) {
                      await self.app.fileManager.processFrontMatter(
                        this.file,
                        (fm: Record<string, any>) => {
                          fm[key] = nextText;
                        }
                      );
                    }
                  }
                  return true;
                }
              }
              return orig.call(this, el);
            }
        );

        // In frontmatter edit mode, suppress filename-illegal-char tooltip on inline/header edit
        this.patches.patch(
          efvProto,
          "onTitleChange",
          (orig) =>
            function (this: any, el: HTMLElement) {
              const settings = self.getSettings();
              if (
                settings.inlineTitleEditMode === "frontmatter" &&
                this.file instanceof TFile &&
                this.file.extension === "md" &&
                ((el === this.inlineTitleEl && settings.surfaces.inlineTitle) ||
                  (el === this.titleEl && settings.surfaces.viewHeader))
              ) {
                return;
              }
              return orig.call(this, el);
            }
        );

        // Restore frontmatter title after blur on view header titleEl
        this.patches.patch(
          efvProto,
          "onTitleBlur",
          (orig) =>
            async function (this: any) {
              const res = await orig.call(this);
              if (
                self.getSettings().surfaces.viewHeader &&
                this.file instanceof TFile &&
                this.titleEl
              ) {
                const title = self.resolveTitleForFile(this.file);
                if (title !== null) this.titleEl.setText(title);
              }
              return res;
            }
        );

        // Restore frontmatter title after blur on inlineTitleEl
        this.patches.patch(
          mvProto,
          "onInlineTitleBlur",
          (orig) =>
            async function (this: any) {
              const res = await orig.call(this);
              if (
                self.getSettings().surfaces.inlineTitle &&
                this.file instanceof TFile &&
                this.inlineTitleEl
              ) {
                const title = self.resolveTitleForFile(this.file);
                if (title !== null) this.inlineTitleEl.setText(title);
              }
              return res;
            }
        );

        this.patchedMarkdown = true;
      }
    }
  }

  /**
   * Single delegated capture listener per window document:
   * When in "filename" edit mode and the user focuses `.inline-title` or
   * `.view-header-title`, swaps displayed text back to `file.basename` BEFORE
   * Obsidian's selection logic runs so clicking/blurring can NEVER accidentally
   * rename a file to its frontmatter title.
   */
  private attachWindowFocusListeners(): void {
    const docs = new Set<Document>();
    const mainDoc = (this.app.workspace as any).containerEl?.ownerDocument;
    if (mainDoc) docs.add(mainDoc);
    this.app.workspace.iterateAllLeaves((leaf: any) => {
      const d = leaf?.containerEl?.ownerDocument;
      if (d) docs.add(d);
    });

    for (const doc of docs) {
      if (this.attachedDocs.has(doc)) continue;
      this.attachedDocs.add(doc);

      const onFocusIn = (evt: FocusEvent) => {
        const settings = this.getSettings();
        if (settings.inlineTitleEditMode !== "filename") return;
        const target = evt.target as HTMLElement | null;
        if (!target || typeof target.classList === "undefined") return;
        const isInline =
          settings.surfaces.inlineTitle && target.classList.contains("inline-title");
        const isHeader =
          settings.surfaces.viewHeader && target.classList.contains("view-header-title");
        if (!isInline && !isHeader) return;

        // Find the owning MarkdownView among currently open leaves (usually 1-10 leaves)
        const leaves = this.app.workspace.getLeavesOfType("markdown");
        for (let i = 0; i < leaves.length; i++) {
          const view: any = leaves[i].view;
          if (!view?.file) continue;
          if (
            (isInline && view.inlineTitleEl === target) ||
            (isHeader && view.titleEl === target)
          ) {
            if (target.textContent !== view.file.basename) {
              target.setText(view.file.basename);
            }
            break;
          }
        }
      };

      doc.addEventListener("focusin", onFocusIn, true);
      this.docCleanup.push(() => doc.removeEventListener("focusin", onFocusIn, true));
    }
  }

  private refreshAllOpenLeaves(restoreRaw = false): void {
    this.app.workspace.iterateAllLeaves((leaf: any) => {
      this.updateLeaf(leaf, restoreRaw);
    });
    (this.app.workspace as any).updateTitle?.();
  }

  private updateLeaf(leaf: WorkspaceLeaf & any, restoreRaw: boolean): void {
    const settings = this.getSettings().surfaces;
    const view = leaf?.view;
    if (!view) return;

    const isDeferredMd = Boolean(leaf.isDeferred && view.viewType === "markdown");
    const isMdFile = view.file instanceof TFile && view.file.extension === "md";
    if (!isDeferredMd && !isMdFile) return;

    // Tab header (works for both active and deferred leaves without un-deferring!)
    if (typeof leaf.updateHeader === "function") {
      leaf.updateHeader();
    }

    if (!isMdFile) return;
    const title = restoreRaw ? null : this.index.get(view.file);
    const display = title ?? view.file.basename;

    // View header titleEl
    if (view.titleEl) {
      const activeEl = view.titleEl.ownerDocument?.activeElement;
      if (view.titleEl !== activeEl) {
        view.titleEl.setText(settings.viewHeader && !restoreRaw ? display : view.file.basename);
      }
    }

    // Inline title (MarkdownView)
    if (view.inlineTitleEl) {
      const activeEl = view.inlineTitleEl.ownerDocument?.activeElement;
      if (view.inlineTitleEl !== activeEl) {
        view.inlineTitleEl.setText(
          settings.inlineTitle && !restoreRaw ? display : view.file.basename
        );
      }
    }
  }
}
