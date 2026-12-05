import { TFile, type App } from "obsidian";
import { PatchGroup } from "../patch";
import type { TitleIndex } from "../title-index";
import type { FastTitleSettings, SurfaceController, TitleDelta } from "../types";

/**
 * Lazy zero-startup-cost alignment for Global Graph, Local Graph, and Canvas.
 * Patches `GraphNode.prototype.getDisplayText` and `CanvasFileNode.prototype.render`
 * ONCE on first graph/canvas appearance — zero polling loops, zero `requestFrame`
 * monkey-patching.
 */
export class GraphCanvasSurface implements SurfaceController {
  readonly name = "graph-canvas";
  private patches = new PatchGroup();
  private enabled = false;
  private patchedGraphNode = false;
  private patchedGraphRenderer = false;
  private patchedCanvasFileNode = false;
  private patchedCanvasAddNode = false;

  constructor(
    private app: App,
    private index: TitleIndex,
    private getSettings: () => FastTitleSettings
  ) {}

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.tryPatchOpenViews();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.patches.restoreAll();
    this.patchedGraphNode = false;
    this.patchedGraphRenderer = false;
    this.patchedCanvasFileNode = false;
    this.patchedCanvasAddNode = false;
    this.refreshOpenGraphs();
    this.refreshOpenCanvases(true);
  }

  onLayoutChange(): void {
    if (!this.enabled) return;
    this.tryPatchOpenViews();
  }

  onRefreshAll(): void {
    if (!this.enabled) return;
    this.tryPatchOpenViews();
    this.refreshOpenGraphs();
    this.refreshOpenCanvases(false);
  }

  onTitleChanged(delta: TitleDelta): void {
    if (!this.enabled) return;
    const s = this.getSettings().surfaces;

    if (s.graph) {
      this.forEachGraphRenderer((renderer) => {
        const node = renderer.nodeLookup?.[delta.path];
        if (node && node.text) {
          const next = node.getDisplayText();
          if (node.text.text !== next) {
            node.text.text = next;
            renderer.changed?.();
          }
        }
      });
    }

    if (s.canvas) {
      const canvasLeaves = this.app.workspace.getLeavesOfType("canvas");
      for (let i = 0; i < canvasLeaves.length; i++) {
        const nodes: Map<any, any> | undefined = (canvasLeaves[i] as any).view?.canvas?.nodes;
        if (!nodes) continue;
        for (const node of nodes.values()) {
          if (node.file instanceof TFile && node.file.path === delta.path) {
            this.applyCanvasNodeLabel(node, false);
          }
        }
      }
    }
  }

  private tryPatchOpenViews(): void {
    this.tryPatchGraph();
    this.tryPatchCanvas();
  }

  private forEachGraphRenderer(cb: (renderer: any) => void): void {
    const types = ["graph", "localgraph"];
    for (let t = 0; t < types.length; t++) {
      const leaves = this.app.workspace.getLeavesOfType(types[t]);
      for (let i = 0; i < leaves.length; i++) {
        const renderer = (leaves[i] as any).view?.renderer;
        if (renderer) cb(renderer);
      }
    }
  }

  private tryPatchGraph(): void {
    if (this.patchedGraphNode) return;
    const self = this;

    this.forEachGraphRenderer((renderer) => {
      if (this.patchedGraphNode) return;
      const sampleNode = this.findSampleGraphNode(renderer);
      if (sampleNode) {
        this.patchGraphNodeProto(Object.getPrototypeOf(sampleNode));
        this.refreshRendererNodes(renderer);
      } else if (!this.patchedGraphRenderer && typeof renderer.setData === "function") {
        // Nodes not populated yet: intercept first setData once to grab prototype
        const rendererProto = Object.getPrototypeOf(renderer);
        this.patchedGraphRenderer = this.patches.patch(
          rendererProto,
          "setData",
          (orig) =>
            function (this: any, ...args: any[]) {
              const res = orig.apply(this, args);
              if (!self.patchedGraphNode) {
                const node = self.findSampleGraphNode(this);
                if (node) {
                  self.patchGraphNodeProto(Object.getPrototypeOf(node));
                  self.refreshRendererNodes(this);
                }
              }
              return res;
            }
        );
      }
    });
  }

  private findSampleGraphNode(renderer: any): any {
    if (Array.isArray(renderer.nodes) && renderer.nodes.length > 0) {
      return renderer.nodes[0];
    }
    const lookup = renderer.nodeLookup;
    if (lookup) {
      for (const k in lookup) {
        if (Object.prototype.hasOwnProperty.call(lookup, k)) return lookup[k];
      }
    }
    return null;
  }

  private patchGraphNodeProto(proto: any): void {
    if (this.patchedGraphNode || !proto) return;
    const self = this;
    this.patchedGraphNode = this.patches.patch(
      proto,
      "getDisplayText",
      (orig) =>
        function (this: any) {
          if (self.getSettings().surfaces.graph && typeof this.id === "string") {
            const title = self.index.getByPath(this.id);
            if (title !== null) return title;
          }
          return orig.call(this);
        }
    );
  }

  private refreshOpenGraphs(): void {
    this.forEachGraphRenderer((renderer) => this.refreshRendererNodes(renderer));
  }

  private refreshRendererNodes(renderer: any): void {
    const nodes: any[] | undefined = renderer?.nodes;
    if (!Array.isArray(nodes)) return;
    let dirty = false;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node?.text && typeof node.getDisplayText === "function") {
        const next = node.getDisplayText();
        if (node.text.text !== next) {
          node.text.text = next;
          dirty = true;
        }
      }
    }
    if (dirty) renderer.changed?.();
  }

  private tryPatchCanvas(): void {
    if (this.patchedCanvasFileNode) return;
    const leaves = this.app.workspace.getLeavesOfType("canvas");
    const self = this;

    for (let i = 0; i < leaves.length; i++) {
      const canvas = (leaves[i] as any).view?.canvas;
      if (!canvas) continue;

      const sampleNode = this.findSampleCanvasFileNode(canvas);
      if (sampleNode) {
        this.patchCanvasFileNodeProto(Object.getPrototypeOf(sampleNode));
        this.refreshCanvasNodes(canvas, false);
        return;
      }

      if (!this.patchedCanvasAddNode && typeof canvas.addNode === "function") {
        const canvasProto = Object.getPrototypeOf(canvas);
        this.patchedCanvasAddNode = this.patches.patch(
          canvasProto,
          "addNode",
          (orig) =>
            function (this: any, node: any, ...rest: any[]) {
              const res = orig.call(this, node, ...rest);
              if (!self.patchedCanvasFileNode && node?.file !== undefined) {
                self.patchCanvasFileNodeProto(Object.getPrototypeOf(node));
                self.applyCanvasNodeLabel(node, false);
              }
              return res;
            }
        );
      }
    }
  }

  private findSampleCanvasFileNode(canvas: any): any {
    const nodes: Map<any, any> | undefined = canvas?.nodes;
    if (!nodes) return null;
    for (const node of nodes.values()) {
      if (node && "file" in node && typeof node.updateNodeLabel === "function") {
        return node;
      }
    }
    return null;
  }

  private patchCanvasFileNodeProto(proto: any): void {
    if (this.patchedCanvasFileNode || !proto) return;
    const self = this;
    this.patchedCanvasFileNode = this.patches.patch(
      proto,
      "render",
      (orig) =>
        function (this: any, ...args: any[]) {
          const res = orig.apply(this, args);
          if (self.getSettings().surfaces.canvas) {
            self.applyCanvasNodeLabel(this, false);
          }
          return res;
        }
    );
  }

  private refreshOpenCanvases(restoreRaw: boolean): void {
    const leaves = this.app.workspace.getLeavesOfType("canvas");
    for (let i = 0; i < leaves.length; i++) {
      const canvas = (leaves[i] as any).view?.canvas;
      if (canvas) this.refreshCanvasNodes(canvas, restoreRaw);
    }
  }

  private refreshCanvasNodes(canvas: any, restoreRaw: boolean): void {
    const nodes: Map<any, any> | undefined = canvas?.nodes;
    if (!nodes) return;
    for (const node of nodes.values()) {
      if (node?.file instanceof TFile) {
        this.applyCanvasNodeLabel(node, restoreRaw);
      }
    }
  }

  private applyCanvasNodeLabel(node: any, restoreRaw: boolean): void {
    const file = node?.file;
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const base = restoreRaw ? file.basename : this.index.get(file) ?? file.basename;
    const label = node.subpath ? base + " \u203A " + node.subpath.substring(1) : base;
    if (typeof node.updateNodeLabel === "function") {
      node.updateNodeLabel(label);
    }
    if (node.placeholderEl && node.placeholderEl.textContent !== label) {
      node.placeholderEl.setText(label);
    }
  }
}
