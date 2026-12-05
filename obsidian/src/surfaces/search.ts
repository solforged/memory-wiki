import { TFile, type App } from "obsidian";
import { PatchGroup } from "../patch";
import type { TitleIndex } from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

type SearchDomKind = "search" | "backlink" | "outgoing";

/**
 * Aligns Global Search, Backlinks (sidebar + in-document), Unlinked Mentions,
 * Embedded Queries, and Outgoing Links via ONE global prototype patch on
 * `SearchDOM.prototype.addResult` (zero per-instance wrappers, zero MutationObservers,
 * zero 10s GC timers, zero 50ms metadata-change debounce storms).
 */
export class SearchSurface implements SurfaceController {
  readonly name = "search";
  private patches = new PatchGroup();
  private enabled = false;
  private patchedSearchDom = false;
  private domKindCache = new WeakMap<object, SearchDomKind>();
  private patchedOutgoingVChildren = new WeakSet<object>();

  constructor(
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.ensurePatched();
    this.refreshOpenDoms(false);
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.patches.restoreAll();
    this.patchedSearchDom = false;
    this.patchedOutgoingVChildren = new WeakSet<object>();
    this.refreshOpenDoms(true);
  }

  onLayoutChange(): void {
    if (!this.enabled) return;
    const wasPatched = this.patchedSearchDom;
    this.ensurePatched();
    if (!wasPatched && this.patchedSearchDom) {
      this.refreshOpenDoms(false);
    }
  }

  onRefreshAll(): void {
    if (!this.enabled) return;
    this.ensurePatched();
    this.refreshOpenDoms(false);
  }

  /**
   * O(1) per open Search/Backlinks/Outgoing pane via `resultDomLookup.get(file)`.
   */
  onTitleChanged(delta: TitleDelta): void {
    if (!this.enabled) return;
    const settings = this.getSettings().surfaces;
    if (!settings.search && !settings.backlinks && !settings.outgoingLinks) return;

    const file = delta.file;
    this.forEachSearchDom((dom, kind) => {
      if (!this.isKindEnabled(kind)) return;
      const item = dom.resultDomLookup?.get(file);
      if (item) {
        this.applySearchResultTitle(item, file, false);
      }
    });

    if (settings.outgoingLinks) {
      const leaves = this.app.workspace.getLeavesOfType("outgoing-link");
      for (let i = 0; i < leaves.length; i++) {
        const ol = (leaves[i] as any).view?.outgoingLink;
        const children = ol?.outgoingLinkDom?.vChildren?.children;
        if (!Array.isArray(children)) continue;
        for (let j = 0; j < children.length; j++) {
          this.applyOutgoingItemTitle(children[j], false);
        }
      }
    }
  }

  private ensurePatched(): void {
    const self = this;

    if (!this.patchedSearchDom) {
      let sampleDom: any = null;
      this.forEachSearchDom((dom) => {
        if (!sampleDom) sampleDom = dom;
      });
      if (sampleDom) {
        const proto = Object.getPrototypeOf(sampleDom);
        this.patchedSearchDom = this.patches.patch(
          proto,
          "addResult",
          (orig) =>
            function (this: any, file: any, result: any, content: any, showTitle?: boolean) {
              const item = orig.call(this, file, result, content, showTitle);
              if (item && file instanceof TFile && file.extension === "md") {
                const kind = self.classifyDom(this);
                if (self.isKindEnabled(kind)) {
                  self.applySearchResultTitle(item, file, false);
                }
              }
              return item;
            }
        );
      }
    }

    // Wrap OutgoingLink's outgoingLinkDom.vChildren.addChild on open outgoing-link panes
    const outgoingLeaves = this.app.workspace.getLeavesOfType("outgoing-link");
    for (let i = 0; i < outgoingLeaves.length; i++) {
      const ol = (outgoingLeaves[i] as any).view?.outgoingLink;
      const vChildren = ol?.outgoingLinkDom?.vChildren;
      if (vChildren && !this.patchedOutgoingVChildren.has(vChildren)) {
        this.patchedOutgoingVChildren.add(vChildren);
        this.patches.patch(
          vChildren,
          "addChild",
          (orig) =>
            function (this: any, child: any, ...rest: any[]) {
              const res = orig.call(this, child, ...rest);
              if (self.getSettings().surfaces.outgoingLinks && child) {
                self.applyOutgoingItemTitle(child, false);
              }
              return res;
            }
        );
        // Apply to any already-populated outgoing links
        if (this.getSettings().surfaces.outgoingLinks && Array.isArray(vChildren.children)) {
          for (let j = 0; j < vChildren.children.length; j++) {
            this.applyOutgoingItemTitle(vChildren.children[j], false);
          }
        }
      }
    }
  }

  private classifyDom(dom: any): SearchDomKind {
    const cached = this.domKindCache.get(dom);
    if (cached) return cached;

    let kind: SearchDomKind = "search";
    const el: HTMLElement | undefined = dom?.el;
    if (el && typeof el.closest === "function") {
      if (el.closest(".outgoing-link-pane")) {
        kind = "outgoing";
      } else if (el.closest(".backlink-pane, .embedded-backlinks")) {
        kind = "backlink";
      }
    }
    this.domKindCache.set(dom, kind);
    return kind;
  }

  private isKindEnabled(kind: SearchDomKind): boolean {
    const s = this.getSettings().surfaces;
    if (kind === "search") return s.search;
    if (kind === "backlink") return s.backlinks;
    return s.outgoingLinks;
  }

  private forEachSearchDom(cb: (dom: any, kind: SearchDomKind) => void): void {
    const searchLeaves = this.app.workspace.getLeavesOfType("search");
    for (let i = 0; i < searchLeaves.length; i++) {
      const dom = (searchLeaves[i] as any).view?.dom;
      if (dom) cb(dom, "search");
    }

    const backlinkLeaves = this.app.workspace.getLeavesOfType("backlink");
    for (let i = 0; i < backlinkLeaves.length; i++) {
      const bl = (backlinkLeaves[i] as any).view?.backlink;
      if (bl?.backlinkDom) cb(bl.backlinkDom, "backlink");
      if (bl?.unlinkedDom) cb(bl.unlinkedDom, "backlink");
    }

    const mdLeaves = this.app.workspace.getLeavesOfType("markdown");
    for (let i = 0; i < mdLeaves.length; i++) {
      const bl = (mdLeaves[i] as any).view?.backlinks;
      if (bl?.backlinkDom) cb(bl.backlinkDom, "backlink");
      if (bl?.unlinkedDom) cb(bl.unlinkedDom, "backlink");
    }

    const outLeaves = this.app.workspace.getLeavesOfType("outgoing-link");
    for (let i = 0; i < outLeaves.length; i++) {
      const ol = (outLeaves[i] as any).view?.outgoingLink;
      if (ol?.unlinkedDom) cb(ol.unlinkedDom, "outgoing");
    }
  }

  private refreshOpenDoms(restoreRaw: boolean): void {
    this.forEachSearchDom((dom, kind) => {
      const lookup: Map<any, any> | undefined = dom.resultDomLookup;
      if (!lookup) return;
      const showTitle = !restoreRaw && this.isKindEnabled(kind);
      for (const [file, item] of lookup) {
        if (file instanceof TFile && file.extension === "md") {
          this.applySearchResultTitle(item, file, !showTitle);
        }
      }
    });

    const outLeaves = this.app.workspace.getLeavesOfType("outgoing-link");
    const showOutgoing = !restoreRaw && this.getSettings().surfaces.outgoingLinks;
    for (let i = 0; i < outLeaves.length; i++) {
      const children = (outLeaves[i] as any).view?.outgoingLink?.outgoingLinkDom?.vChildren?.children;
      if (!Array.isArray(children)) continue;
      for (let j = 0; j < children.length; j++) {
        this.applyOutgoingItemTitle(children[j], !showOutgoing);
      }
    }
  }

  private applySearchResultTitle(item: any, file: TFile, restoreRaw: boolean): void {
    const selfEl: HTMLElement | undefined = item?.selfEl ?? item?.containerEl?.firstElementChild;
    if (!selfEl) return;

    // Fast path: `.tree-item-inner` is direct child [1] of `.search-result-file-title`
    let inner: HTMLElement | null = null;
    const ch = selfEl.children;
    for (let i = 0; i < ch.length; i++) {
      if (ch[i].classList.contains("tree-item-inner")) {
        inner = ch[i] as HTMLElement;
        break;
      }
    }
    if (!inner) return;

    const targetText = restoreRaw
      ? file.basename
      : this.index.get(file) ?? file.basename;
    if (inner.textContent !== targetText) {
      inner.setText(targetText);
    }
  }

  private applyOutgoingItemTitle(item: any, restoreRaw: boolean): void {
    const el: HTMLElement | undefined = item?.el;
    if (!el) return;
    const textEl = el.querySelector(".tree-item-inner-text") as HTMLElement | null;
    if (!textEl) return;

    if (!item._fftOrigText) {
      item._fftOrigText = textEl.textContent ?? "";
    }
    const origText: string = item._fftOrigText;
    if (restoreRaw) {
      if (textEl.textContent !== origText) textEl.setText(origText);
      return;
    }

    const sourcePath: string = item.sourcePath ?? "";
    const target = this.app.metadataCache.getFirstLinkpathDest(origText, sourcePath);
    if (target instanceof TFile && target.extension === "md") {
      const title = this.index.get(target);
      const next = title ?? origText;
      if (textEl.textContent !== next) textEl.setText(next);
    }
  }
}
