import {
  editorInfoField,
  editorLivePreviewField,
  TFile,
  type App,
  type MarkdownPostProcessorContext,
  type Plugin,
} from "obsidian";
import { RangeSetBuilder, StateEffect } from "@codemirror/state";
import {
  Decoration,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type EditorView,
  type ViewUpdate,
} from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { TitleIndex } from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

const titleBumpEffect = StateEffect.define<number>();

// Matches bare wikilinks `[[target]]` (no `|` alias, not `!embed`)
// OR markdown links `[text](href)` (not `!image`)
const LINK_RE =
  /(?<!!)\[\[([^\]|#\n]+)(#[^\]|\n]+)?\]\]|(?<!!)\[([^\]\n]+)\]\(([^)\n]+)\)/g;

function splitSubpath(href: string): { linkpath: string; subpath: string } {
  const hash = href.indexOf("#");
  if (hash === -1) return { linkpath: href, subpath: "" };
  return { linkpath: href.slice(0, hash), subpath: href.slice(hash) };
}

function safeDecode(str: string): string {
  if (str.indexOf("%") === -1) return str;
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * Returns true if `displayed` looks like an unaliased raw target/filename rather
 * than an explicit human-authored alias.
 */
function isUnaliasedLinkText(
  displayed: string,
  rawHref: string,
  target: TFile
): boolean {
  const text = displayed.trim();
  if (!text) return true;
  if (
    text === target.basename ||
    text === target.name ||
    text === target.path ||
    text === rawHref ||
    text === safeDecode(rawHref)
  ) {
    return true;
  }
  const withoutMd = target.path.endsWith(".md")
    ? target.path.slice(0, -3)
    : target.path;
  if (text === withoutMd) return true;
  return false;
}

function formatLinkDisplay(title: string, subpath: string): string {
  if (!subpath) return title;
  const sub = subpath.startsWith("#^")
    ? subpath.slice(2)
    : subpath.startsWith("#")
      ? subpath.slice(1)
      : subpath;
  return sub ? `${title} > ${sub}` : title;
}

class TitleLinkWidget extends WidgetType {
  constructor(
    readonly title: string,
    readonly linktext: string,
    readonly sourcePath: string,
    readonly app: App
  ) {
    super();
  }

  eq(other: TitleLinkWidget): boolean {
    return (
      other.title === this.title &&
      other.linktext === this.linktext &&
      other.sourcePath === this.sourcePath
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-hmd-internal-link cm-underline fft-link-title";
    span.textContent = this.title;
    span.setAttribute("data-href", this.linktext);

    span.addEventListener("mousedown", (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      // Mod-click or middle-click opens the link; plain click puts cursor into the link to edit
      if (e.metaKey || e.ctrlKey || e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        this.app.workspace.openLinkText(
          this.linktext,
          this.sourcePath,
          e.metaKey || e.ctrlKey || e.button === 1
        );
      }
    });

    return span;
  }

  ignoreEvent(event: Event): boolean {
    if (event.type === "mousedown") {
      const me = event as MouseEvent;
      return me.metaKey || me.ctrlKey || me.button === 1;
    }
    return false;
  }
}

export class LinksSurface implements SurfaceController {
  readonly name = "links";
  private enabled = false;
  private version = 0;
  private registered = false;

  constructor(
    private plugin: Plugin,
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    if (!this.registered) {
      this.registered = true;
      this.registerReadingProcessor();
      this.registerLivePreviewExtension();
    }
    this.bumpAllEditors();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.bumpAllEditors();
  }

  onRefreshAll(): void {
    if (!this.enabled) return;
    this.bumpAllEditors();
  }

  /**
   * Only re-decorates open Markdown editors that actually link to `delta.path`
   * (O(1) lookup in `app.metadataCache.resolvedLinks[sourcePath][targetPath]`).
   */
  onTitleChanged(delta: TitleDelta): void {
    if (!this.enabled) return;
    const s = this.getSettings().surfaces;
    if (!s.livePreviewLinks && !s.readingLinks) return;

    const resolvedLinks = this.app.metadataCache.resolvedLinks;
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    const nextVer = ++this.version;

    for (let i = 0; i < leaves.length; i++) {
      const view: any = leaves[i].view;
      const sourcePath: string | undefined = view?.file?.path;
      if (!sourcePath) continue;
      if (!resolvedLinks?.[sourcePath]?.[delta.path]) continue;

      if (s.livePreviewLinks) {
        const cm: EditorView | undefined = view.editor?.cm;
        if (cm) cm.dispatch({ effects: titleBumpEffect.of(nextVer) });
      }
      if (s.readingLinks && view.getMode?.() === "preview") {
        const previewEl: HTMLElement | undefined = view.previewMode?.containerEl;
        if (previewEl) {
          this.processReadingElement(previewEl, sourcePath);
        }
      }
    }
  }

  private bumpAllEditors(): void {
    const nextVer = ++this.version;
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (let i = 0; i < leaves.length; i++) {
      const view: any = leaves[i].view;
      const cm: EditorView | undefined = view?.editor?.cm;
      if (cm) cm.dispatch({ effects: titleBumpEffect.of(nextVer) });
    }
  }

  private registerReadingProcessor(): void {
    this.plugin.registerMarkdownPostProcessor(
      (el: HTMLElement, ctx: MarkdownPostProcessorContext) => {
        if (!this.enabled || !this.getSettings().surfaces.readingLinks) return;
        this.processReadingElement(el, ctx.sourcePath);
      }
    );
  }

  private processReadingElement(el: HTMLElement, sourcePath: string): void {
    const links = el.querySelectorAll("a.internal-link");
    const len = links.length;
    if (len === 0) return;

    for (let i = 0; i < len; i++) {
      const a = links[i] as HTMLAnchorElement;
      const rawHref = a.getAttribute("data-href");
      if (!rawHref) continue;

      // Obsidian sets aria-label on aliased wikilinks (`[[target|alias]]`)
      const { linkpath, subpath } = splitSubpath(safeDecode(rawHref));
      if (!linkpath) continue;

      const target = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
      if (!(target instanceof TFile) || target.extension !== "md") continue;

      const origText = a.getAttribute("data-fft-orig") ?? a.textContent ?? "";
      const textWithoutSub = subpath
        ? origText.replace(/\s*>\s*[^>]*/, "").trim()
        : origText;

      if (!isUnaliasedLinkText(textWithoutSub, linkpath, target)) continue;

      const title = this.index.get(target);
      if (title === null || title === target.basename) continue;

      const display = formatLinkDisplay(title, subpath);
      if (a.textContent !== display) {
        if (!a.hasAttribute("data-fft-orig")) {
          a.setAttribute("data-fft-orig", origText);
        }
        a.setText(display);
      }
    }
  }

  private registerLivePreviewExtension(): void {
    const self = this;

    const livePreviewPlugin = ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
          this.decorations = self.buildDecorations(view);
        }

        update(update: ViewUpdate): void {
          if (
            update.docChanged ||
            update.viewportChanged ||
            update.selectionSet ||
            update.transactions.some((tr) =>
              tr.effects.some((e) => e.is(titleBumpEffect))
            )
          ) {
            this.decorations = self.buildDecorations(update.view);
          }
        }
      },
      {
        decorations: (v) => v.decorations,
      }
    );

    this.plugin.registerEditorExtension(livePreviewPlugin);
  }

  /**
   * Builds CM6 decorations strictly for `view.visibleRanges` (~30-50 visible lines).
   */
  private buildDecorations(view: EditorView): DecorationSet {
    if (!this.enabled || !this.getSettings().surfaces.livePreviewLinks) {
      return Decoration.none;
    }

    const state = view.state;
    // Only run in Live Preview, never in Source Mode
    if (!state.field(editorLivePreviewField, false)) {
      return Decoration.none;
    }

    const fileInfo = state.field(editorInfoField, false);
    const sourcePath = fileInfo?.file?.path ?? "";
    const ranges = view.visibleRanges;
    if (ranges.length === 0) return Decoration.none;

    const doc = state.doc;
    const selRanges = state.selection.ranges;
    let tree: ReturnType<typeof syntaxTree> | null = null;
    const builder = new RangeSetBuilder<Decoration>();
    let added = false;

    for (let r = 0; r < ranges.length; r++) {
      const { from, to } = ranges[r];
      const slice = doc.sliceString(from, to);
      if (slice.indexOf("[") === -1) continue;

      LINK_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LINK_RE.exec(slice)) !== null) {
        const matchStart = from + m.index;
        const matchEnd = matchStart + m[0].length;

        // Skip if any cursor/selection overlaps the link
        let overlaps = false;
        for (let s = 0; s < selRanges.length; s++) {
          const sr = selRanges[s];
          if (sr.from <= matchEnd && sr.to >= matchStart) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) continue;

        // Lazily read syntaxTree only when a candidate link is present
        if (tree === null) tree = syntaxTree(state);
        const nodeName = tree.resolveInner(matchStart + 1, 1).name;
        if (
          nodeName.includes("code") ||
          nodeName.includes("frontmatter") ||
          nodeName.includes("comment")
        ) {
          continue;
        }

        if (m[1] !== undefined) {
          // Bare wikilink `[[linkpath]]` or `[[linkpath#subpath]]`
          const linkpath = m[1];
          const subpath = m[2] ?? "";
          const target = this.app.metadataCache.getFirstLinkpathDest(
            linkpath,
            sourcePath
          );
          if (!(target instanceof TFile) || target.extension !== "md") continue;

          const title = this.index.get(target);
          if (title === null || title === target.basename) continue;

          const display = formatLinkDisplay(title, subpath);
          const innerFrom = matchStart + 2;
          const innerTo = matchEnd - 2;
          if (innerFrom < innerTo) {
            builder.add(
              innerFrom,
              innerTo,
              Decoration.replace({
                widget: new TitleLinkWidget(
                  display,
                  linkpath + subpath,
                  sourcePath,
                  this.app
                ),
              })
            );
            added = true;
          }
        } else if (m[3] !== undefined && m[4] !== undefined) {
          // Markdown link `[label](rawHref)`
          const label = m[3];
          const rawHref = m[4].trim();
          // Skip external URLs
          if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref)) continue;

          const decoded = safeDecode(
            rawHref.startsWith("<") && rawHref.endsWith(">")
              ? rawHref.slice(1, -1)
              : rawHref
          );
          const { linkpath, subpath } = splitSubpath(decoded);
          if (!linkpath) continue;

          const target = this.app.metadataCache.getFirstLinkpathDest(
            linkpath,
            sourcePath
          );
          if (!(target instanceof TFile) || target.extension !== "md") continue;
          if (!isUnaliasedLinkText(label, linkpath, target)) continue;

          const title = this.index.get(target);
          if (title === null || title === target.basename) continue;

          const display = formatLinkDisplay(title, subpath);
          const innerFrom = matchStart + 1;
          const innerTo = innerFrom + label.length;
          if (innerFrom < innerTo) {
            builder.add(
              innerFrom,
              innerTo,
              Decoration.replace({
                widget: new TitleLinkWidget(
                  display,
                  decoded,
                  sourcePath,
                  this.app
                ),
              })
            );
            added = true;
          }
        }
      }
    }

    return added ? builder.finish() : Decoration.none;
  }
}
