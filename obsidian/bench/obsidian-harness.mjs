import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

// ============================================================================
// Faithful Obsidian 1.15.1 runtime & DOM harness for testing & benchmarking
// ============================================================================

const NATIVE_COLLATOR = new Intl.Collator(undefined, {
  usage: "sort",
  sensitivity: "base",
  numeric: true,
});

export function createDomStats() {
  return {
    setTextCalls: 0,
    createElCalls: 0,
    querySelectorCalls: 0,
    mutationRecords: 0,
    mutationCallbacks: 0,
    sortCalls: 0,
    getCacheCalls: 0,
    fuzzyEvalCalls: 0,
    deferredForcedLoads: 0,
  };
}

class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFrom(str) {
    this._set.clear();
    if (!str) return;
    for (const part of str.split(/\s+/)) {
      if (part) this._set.add(part);
    }
  }
  add(...names) {
    for (const n of names) {
      if (!n) continue;
      for (const p of n.split(/\s+/)) if (p) this._set.add(p);
    }
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) this._set.add(name);
    else this._set.delete(name);
    return !!force;
  }
  contains(name) {
    return this._set.has(name);
  }
  toString() {
    return Array.from(this._set).join(" ");
  }
}

class FakeStyle {
  constructor() {
    this._props = new Map();
  }
  setProperty(k, v) {
    this._props.set(k, v);
  }
  removeProperty(k) {
    this._props.delete(k);
  }
  getPropertyValue(k) {
    return this._props.get(k) ?? "";
  }
  get display() {
    return this._props.get("display") ?? "";
  }
  set display(v) {
    this._props.set("display", v);
  }
}

function matchesSimpleSelector(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const parts = selector.split(",").map((s) => s.trim());
  for (const part of parts) {
    if (!part) continue;
    // Handle descendant chains `a b`
    const chain = part.split(/\s+/);
    if (chain.length > 1) {
      if (!matchesSingleToken(el, chain[chain.length - 1])) continue;
      let cur = el.parentElement;
      let idx = chain.length - 2;
      while (cur && idx >= 0) {
        if (matchesSingleToken(cur, chain[idx])) idx--;
        cur = cur.parentElement;
      }
      if (idx < 0) return true;
      continue;
    }
    if (matchesSingleToken(el, part)) return true;
  }
  return false;
}

function matchesSingleToken(el, token) {
  let rem = token;
  // Attribute selector `[attr]` or `[attr="val"]`
  const attrRe = /\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g;
  let m;
  while ((m = attrRe.exec(token)) !== null) {
    const val = el.getAttribute(m[1]);
    if (m[2] === undefined) {
      if (val === null) return false;
    } else if (val !== m[2]) {
      return false;
    }
  }
  rem = rem.replace(attrRe, "");
  // Tag + classes
  const segs = rem.split(".");
  const tag = segs[0];
  if (tag && tag !== "*" && el.tagName.toLowerCase() !== tag.toLowerCase()) {
    return false;
  }
  for (let i = 1; i < segs.length; i++) {
    if (segs[i] && !el.classList.contains(segs[i])) return false;
  }
  return true;
}

export class FakeElement {
  constructor(tagName, doc, stats) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this._stats = stats;
    this.classList = new FakeClassList(this);
    this.style = new FakeStyle();
    this.children = [];
    this.parentElement = null;
    this._attrs = new Map();
    this._text = "";
    this._listeners = new Map();
    this._hidden = false;
    this.tabIndex = 0;
    this.contentEditable = "false";
    this.spellcheck = false;
    this.dataset = {};
  }

  get className() {
    return this.classList.toString();
  }
  set className(v) {
    this.classList._syncFrom(v);
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get parentNode() {
    return this.parentElement;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    let out = this._text;
    for (let i = 0; i < this.children.length; i++) {
      out += this.children[i].textContent;
    }
    return out;
  }
  set textContent(v) {
    this._stats.setTextCalls++;
    this._text = v == null ? "" : String(v);
    if (this.children.length > 0) {
      const removed = this.children.slice();
      for (const ch of removed) ch.parentElement = null;
      this.children.length = 0;
      this.ownerDocument._notifyMutation(this, [], removed);
    }
  }

  setText(v) {
    this.textContent = v;
  }
  getText() {
    return this.textContent;
  }
  empty() {
    const removed = this.children.slice();
    for (const ch of removed) ch.parentElement = null;
    this.children.length = 0;
    this._text = "";
    if (removed.length > 0) {
      this.ownerDocument._notifyMutation(this, [], removed);
    }
  }
  addClass(...cls) {
    this.classList.add(...cls);
  }
  removeClass(...cls) {
    this.classList.remove(...cls);
  }
  toggleClass(cls, force) {
    this.classList.toggle(cls, force);
  }
  hasClass(cls) {
    return this.classList.contains(cls);
  }
  setAttr(k, v) {
    if (v === null || v === undefined) this._attrs.delete(k);
    else this._attrs.set(k, String(v));
  }
  setAttribute(k, v) {
    this.setAttr(k, v);
  }
  getAttr(k) {
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  getAttribute(k) {
    return this.getAttr(k);
  }
  hasAttribute(k) {
    return this._attrs.has(k);
  }
  removeAttribute(k) {
    this._attrs.delete(k);
  }
  hide() {
    this._hidden = true;
    this.style.display = "none";
  }
  show() {
    this._hidden = false;
    this.style.removeProperty("display");
  }
  toggle(show) {
    if (show) this.show();
    else this.hide();
  }
  isShown() {
    return !this._hidden && this.style.display !== "none";
  }
  isActiveElement() {
    return this.ownerDocument.activeElement === this;
  }
  instanceOf(Ctor) {
    return this instanceof Ctor || Ctor === FakeElement;
  }
  matches(sel) {
    return matchesSimpleSelector(this, sel);
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSimpleSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  appendChild(child) {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    this.ownerDocument._notifyMutation(this, [child], []);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.remove();
    const idx = this.children.indexOf(ref);
    child.parentElement = this;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    this.ownerDocument._notifyMutation(this, [child], []);
    return child;
  }
  detach() {
    this.remove();
  }
  remove() {
    const p = this.parentElement;
    if (!p) return;
    const idx = p.children.indexOf(this);
    if (idx !== -1) p.children.splice(idx, 1);
    this.parentElement = null;
    this.ownerDocument._notifyMutation(p, [], [this]);
  }
  createEl(tag, opts, cb) {
    this._stats.createElCalls++;
    const el = new FakeElement(tag, this.ownerDocument, this._stats);
    if (typeof opts === "string") {
      el.className = opts;
    } else if (opts && typeof opts === "object") {
      if (opts.cls) {
        el.className = Array.isArray(opts.cls) ? opts.cls.join(" ") : opts.cls;
      }
      if (opts.text !== undefined) el._text = String(opts.text);
      if (opts.attr) {
        for (const [k, v] of Object.entries(opts.attr)) el.setAttr(k, v);
      }
    }
    if (opts && opts.prepend && this.children.length > 0) {
      this.insertBefore(el, this.children[0]);
    } else {
      this.appendChild(el);
    }
    if (typeof cb === "function") cb(el);
    return el;
  }
  createDiv(opts, cb) {
    return this.createEl("div", opts, cb);
  }
  createSpan(opts, cb) {
    return this.createEl("span", opts, cb);
  }
  querySelector(sel) {
    this._stats.querySelectorCalls++;
    const stack = this.children.slice();
    for (let i = 0; i < stack.length; i++) {
      const node = stack[i];
      if (matchesSimpleSelector(node, sel)) return node;
      for (let j = 0; j < node.children.length; j++) stack.push(node.children[j]);
    }
    return null;
  }
  find(sel) {
    return this.querySelector(sel);
  }
  querySelectorAll(sel) {
    this._stats.querySelectorCalls++;
    const out = [];
    const walk = (n) => {
      for (let i = 0; i < n.children.length; i++) {
        const ch = n.children[i];
        if (matchesSimpleSelector(ch, sel)) out.push(ch);
        if (ch.children.length > 0) walk(ch);
      }
    };
    walk(this);
    return out;
  }
  findAll(sel) {
    return this.querySelectorAll(sel);
  }
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${!!capture}`;
    let list = this._listeners.get(key);
    if (!list) {
      list = [];
      this._listeners.set(key, list);
    }
    if (!list.includes(fn)) list.push(fn);
  }
  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${!!capture}`;
    const list = this._listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(evt) {
    evt.target = evt.target ?? this;
    const path = [];
    let cur = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentElement;
    }
    path.push(this.ownerDocument);
    // Capture phase
    for (let i = path.length - 1; i >= 0; i--) {
      const list = path[i]._listeners?.get(`${evt.type}:true`);
      if (list) for (const fn of list.slice()) fn(evt);
    }
    // Bubble phase
    for (let i = 0; i < path.length; i++) {
      const list = path[i]._listeners?.get(`${evt.type}:false`);
      if (list) for (const fn of list.slice()) fn(evt);
    }
  }
  focus() {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent({ type: "focusin", target: this });
    this.dispatchEvent({ type: "focus", target: this });
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
    this.dispatchEvent({ type: "blur", target: this });
  }
}

class FakeMutationObserver {
  constructor(cb, doc) {
    this._cb = cb;
    this._doc = doc;
    this._targets = [];
    this._records = [];
    this._scheduled = false;
  }
  observe(target, opts = {}) {
    this._targets.push({ target, subtree: !!opts.subtree, childList: !!opts.childList });
    this._doc._observers.add(this);
  }
  disconnect() {
    this._targets.length = 0;
    this._records.length = 0;
    this._doc._observers.delete(this);
  }
  takeRecords() {
    const r = this._records.slice();
    this._records.length = 0;
    return r;
  }
  _enqueue(record) {
    this._records.push(record);
    if (!this._scheduled) {
      this._scheduled = true;
      queueMicrotask(() => {
        this._scheduled = false;
        if (this._records.length === 0) return;
        const batch = this._records.slice();
        this._records.length = 0;
        this._doc._stats.mutationCallbacks++;
        this._cb(batch, this);
      });
    }
  }
}

export class FakeDocument {
  constructor(stats) {
    this._stats = stats;
    this._observers = new Set();
    this._listeners = new Map();
    this.title = "Obsidian";
    this.activeElement = null;
    this.body = new FakeElement("body", this, stats);
    this.head = new FakeElement("head", this, stats);
    this.defaultView = null;
  }
  createElement(tag) {
    this._stats.createElCalls++;
    return new FakeElement(tag, this, this._stats);
  }
  querySelector(sel) {
    return this.body.querySelector(sel);
  }
  querySelectorAll(sel) {
    return this.body.querySelectorAll(sel);
  }
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${!!capture}`;
    let list = this._listeners.get(key);
    if (!list) {
      list = [];
      this._listeners.set(key, list);
    }
    if (!list.includes(fn)) list.push(fn);
  }
  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${!!capture}`;
    const list = this._listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  _notifyMutation(target, addedNodes, removedNodes) {
    if (this._observers.size === 0) return;
    for (const obs of this._observers) {
      for (const t of obs._targets) {
        if (!t.childList) continue;
        if (t.target === target || (t.subtree && t.target.contains(target))) {
          this._stats.mutationRecords++;
          obs._enqueue({ type: "childList", target, addedNodes, removedNodes });
          break;
        }
      }
    }
  }
  flushObserversSync() {
    for (const obs of Array.from(this._observers)) {
      if (obs._records.length > 0) {
        const batch = obs._records.slice();
        obs._records.length = 0;
        obs._scheduled = false;
        this._stats.mutationCallbacks++;
        obs._cb(batch, obs);
      }
    }
  }
}

// ============================================================================
// Obsidian core API classes
// ============================================================================

export class Events {
  constructor() {
    this._handlers = new Map();
  }
  on(name, cb, ctx) {
    let list = this._handlers.get(name);
    if (!list) {
      list = [];
      this._handlers.set(name, list);
    }
    const ref = { name, cb, ctx };
    list.push(ref);
    return ref;
  }
  off(name, cb) {
    const list = this._handlers.get(name);
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].cb === cb) list.splice(i, 1);
    }
  }
  offref(ref) {
    if (!ref) return;
    const list = this._handlers.get(ref.name);
    if (!list) return;
    const idx = list.indexOf(ref);
    if (idx !== -1) list.splice(idx, 1);
  }
  trigger(name, ...args) {
    const list = this._handlers.get(name);
    if (!list) return;
    for (const ref of list.slice()) {
      ref.cb.apply(ref.ctx, args);
    }
  }
}

export class TAbstractFile {
  constructor(vault, pathStr) {
    this.vault = vault;
    this.path = pathStr;
    const slash = pathStr.lastIndexOf("/");
    this.name = slash === -1 ? pathStr : pathStr.slice(slash + 1);
    this.parent = null;
  }
}

export class TFile extends TAbstractFile {
  constructor(vault, pathStr, mtime = 1000) {
    super(vault, pathStr);
    const dot = this.name.lastIndexOf(".");
    this.basename = dot === -1 ? this.name : this.name.slice(0, dot);
    this.extension = dot === -1 ? "" : this.name.slice(dot + 1);
    this.stat = { ctime: mtime, mtime, size: 512 };
  }
  getShortName() {
    return this.extension === "md" ? this.basename : this.name;
  }
}

export class TFolder extends TAbstractFile {
  constructor(vault, pathStr) {
    super(vault, pathStr);
    this.children = [];
  }
  isRoot() {
    return this.path === "/" || this.path === "";
  }
}

/**
 * Realistic Obsidian-like fuzzy search matcher (subsequence scoring with word-boundary bonuses).
 */
function foldSearchText(str) {
  let hasNonAscii = false;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) {
      hasNonAscii = true;
      break;
    }
  }
  if (!hasNonAscii) return str.toLowerCase();
  return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function createPrepareFuzzySearch(stats) {
  return function prepareFuzzySearch(query) {
    const q = foldSearchText(query.trim());
    const qLen = q.length;
    return function match(text) {
      stats.fuzzyEvalCalls++;
      if (!qLen) return { score: 0, matches: [] };
      const t = foldSearchText(text);
      const tLen = t.length;
      if (qLen > tLen) return null;

      let qi = 0;
      let score = 0;
      let consecutive = 0;
      const matches = [];
      let segStart = -1;

      for (let ti = 0; ti < tLen && qi < qLen; ti++) {
        if (t.charCodeAt(ti) === q.charCodeAt(qi)) {
          if (segStart === -1) segStart = ti;
          consecutive++;
          // Word boundary bonus
          if (ti === 0 || t[ti - 1] === " " || t[ti - 1] === "-" || t[ti - 1] === "/" || t[ti - 1] === "_") {
            score += 2;
          }
          score += consecutive;
          qi++;
        } else {
          if (segStart !== -1) {
            matches.push([segStart, ti]);
            segStart = -1;
          }
          consecutive = 0;
        }
      }
      if (qi < qLen) return null;
      if (segStart !== -1) matches.push([segStart, segStart + consecutive]);
      // Penalize longer strings slightly
      score = score - (tLen - qLen) * 0.05;
      return { score, matches };
    };
  };
}

export function sortSearchResults(results) {
  results.sort((a, b) => (b.match?.score ?? -9999) - (a.match?.score ?? -9999));
}

// ============================================================================
// Synthetic Vault Builder + Obsidian 1.15.1 App Environment
// ============================================================================

const WORDS = [
  "Architecture", "Algorithm", "Analysis", "Benchmark", "Catalog", "Compiler",
  "Database", "Distributed", "Engine", "Explorer", "Frontmatter", "Graph",
  "History", "Index", "Journal", "Kernel", "Library", "Memory", "Network",
  "Obsidian", "Parser", "Protocol", "Query", "Runtime", "Search", "Storage",
  "Syntax", "System", "Template", "Title", "Vector", "Virtual", "Workspace",
  "Zettelkasten", "Hellenism", "Classical", "Chronicle", "Outline", "Sync",
  "Dispatch", "Caching", "Streaming", "Rendering", "Layout", "Typography",
];

function makeSyntheticTitle(i) {
  const w1 = WORDS[i % WORDS.length];
  const w2 = WORDS[(i * 7 + 13) % WORDS.length];
  const w3 = WORDS[(i * 13 + 5) % WORDS.length];
  if (i % 50 === 0) return `Café ${w1} ${w2} #${i}`; // Accented Unicode test case
  return `${w1} ${w2} ${w3} ${i}`;
}

export function createObsidianEnvironment(opts = {}) {
  const {
    noteCount = 1000,
    folderCount = 25,
    expandedFolders = 3,
    renderedExplorerCount = 40,
    titledRatio = 0.85,
    openTabs = 8,
    deferredTabs = 4,
    bookmarkCount = 30,
    searchResultCount = 150,
    graphNodeCount = 300,
  } = opts;

  const stats = createDomStats();
  const doc = new FakeDocument(stats);
  const timers = [];
  let nextTimerId = 1;

  const win = {
    document: doc,
    HTMLElement: FakeElement,
    Element: FakeElement,
    MutationObserver: class extends FakeMutationObserver {
      constructor(cb) {
        super(cb, doc);
      }
    },
    setTimeout(fn, delay = 0) {
      const id = nextTimerId++;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout(id) {
      for (const t of timers) if (t.id === id) t.cleared = true;
    },
    requestAnimationFrame(fn) {
      const id = nextTimerId++;
      timers.push({ id, fn, delay: 0, cleared: false, raf: true });
      return id;
    },
    cancelAnimationFrame(id) {
      for (const t of timers) if (t.id === id) t.cleared = true;
    },
    getSelection() {
      return { rangeCount: 0, toString: () => "" };
    },
  };
  doc.defaultView = win;

  // Vault
  const vault = new Events();
  const root = new TFolder(vault, "/");
  const fileMap = new Map();
  fileMap.set("/", root);
  const mdFiles = [];
  const allFiles = [];
  const folders = [];
  const fileContents = new Map();
  const frontmatterMap = new Map();

  for (let f = 0; f < folderCount; f++) {
    const folderPath = `folder-${String(f).padStart(3, "0")}`;
    const folder = new TFolder(vault, folderPath);
    folder.parent = root;
    root.children.push(folder);
    fileMap.set(folderPath, folder);
    folders.push(folder);
  }

  for (let i = 0; i < noteCount; i++) {
    const folder = folders[i % folderCount];
    // Zettelkasten-like slug filenames so title !== basename
    const slug = `2026${String(100000 + i)}`;
    const filePath = `${folder.path}/${slug}.md`;
    const file = new TFile(vault, filePath, 1_700_000_000_000 + i * 1000);
    file.parent = folder;
    folder.children.push(file);
    fileMap.set(filePath, file);
    mdFiles.push(file);
    allFiles.push(file);

    const hasTitle = (i % 100) / 100 < titledRatio;
    const title = hasTitle ? makeSyntheticTitle(i) : undefined;
    if (hasTitle) {
      frontmatterMap.set(filePath, {
        frontmatter: { title, type: "Concept" },
        headings: [{ heading: title, level: 1 }],
      });
      fileContents.set(filePath, `---\ntitle: "${title}"\n---\n\nBody of note ${i}.\n`);
    } else {
      frontmatterMap.set(filePath, {
        frontmatter: { type: "Note" },
        headings: [{ heading: `Heading ${i}`, level: 1 }],
      });
      fileContents.set(filePath, `---\ntype: Note\n---\n\nUntitled body ${i}.\n`);
    }
  }

  Object.assign(vault, {
    config: { showUnsupportedFiles: false, spellcheck: false, defaultViewMode: "source" },
    getName: () => "bench-vault",
    getRoot: () => root,
    getFiles: () => allFiles.slice(),
    getMarkdownFiles: () => mdFiles.slice(),
    getAllLoadedFiles: () => [root, ...folders, ...allFiles],
    getAbstractFileByPath: (p) => fileMap.get(p) ?? null,
    getFileByPath: (p) => {
      const f = fileMap.get(p);
      return f instanceof TFile ? f : null;
    },
    getFolderByPath: (p) => {
      const f = fileMap.get(p);
      return f instanceof TFolder ? f : null;
    },
    cachedRead: async (f) => fileContents.get(f.path) ?? "",
    read: async (f) => fileContents.get(f.path) ?? "",
    modify: async (f, content) => {
      fileContents.set(f.path, content);
    },
    getConfig: (k) => vault.config[k],
    adapter: { exists: async () => false, read: async () => "" },
  });

  // MetadataCache
  const metadataCache = new Events();
  Object.assign(metadataCache, {
    resolvedLinks: {},
    unresolvedLinks: {},
    fileCache: Object.fromEntries(mdFiles.map((f) => [f.path, { hash: f.path }])),
    getFileCache(file) {
      stats.getCacheCalls++;
      return file ? frontmatterMap.get(file.path) ?? null : null;
    },
    getCache(p) {
      stats.getCacheCalls++;
      return frontmatterMap.get(p) ?? null;
    },
    isUserIgnored: () => false,
    isSupportedFile: (f) => f instanceof TFile && f.extension === "md",
    getFirstLinkpathDest(linkpath, _sourcePath) {
      const direct = fileMap.get(linkpath) ?? fileMap.get(linkpath + ".md");
      if (direct instanceof TFile) return direct;
      const base = linkpath.replace(/\.md$/, "");
      for (let i = 0; i < mdFiles.length; i++) {
        if (mdFiles[i].basename === base) return mdFiles[i];
      }
      return null;
    },
    getLinkSuggestions() {
      const out = [];
      for (const f of allFiles) {
        if (f.extension !== "md") continue;
        const p = f.path.slice(0, -3);
        out.push({ file: f, path: p });
        const fm = frontmatterMap.get(f.path)?.frontmatter;
        if (Array.isArray(fm?.aliases)) {
          for (const a of fm.aliases) out.push({ file: f, path: p, alias: a });
        }
      }
      return out;
    },
  });

  // FileManager
  const fileManager = {
    processFrontMatter: async (file, fn) => {
      const entry = frontmatterMap.get(file.path) ?? { frontmatter: {} };
      entry.frontmatter = entry.frontmatter ?? {};
      fn(entry.frontmatter);
      frontmatterMap.set(file.path, entry);
      metadataCache.trigger("changed", file, fileContents.get(file.path) ?? "", entry);
    },
    generateMarkdownLink: (file, _src, _sub, alias) =>
      alias ? `[[${file.basename}|${alias}]]` : `[[${file.basename}]]`,
  };

  // ==========================================================================
  // File Explorer (faithful Obsidian 1.15.1 Xk / Ac / l4 + infinityScroll)
  // ==========================================================================
  class VirtualChildren {
    constructor(owner) {
      this.owner = owner;
      this.children = [];
    }
    setChildren(arr) {
      this.children = arr;
    }
    addChild(ch) {
      this.children.push(ch);
    }
    removeChild(ch) {
      const i = this.children.indexOf(ch);
      if (i !== -1) this.children.splice(i, 1);
    }
    clear() {
      this.children.length = 0;
    }
  }

  class BaseExplorerItem {
    constructor(view, file, el) {
      this.view = view;
      this.file = file;
      this.el = el;
      this.selfEl = el.children[0];
      this.innerEl = this.selfEl.children[0];
      this.rendered = false;
    }
    getTitle() {
      return this.file.name;
    }
    updateTitle() {
      this.innerEl.setText(this.getTitle());
      this.selfEl.setAttr("data-path", this.file.path);
    }
    onRender() {
      if (this.rendered) return;
      this.rendered = true;
      this.updateTitle();
    }
    startRename() {
      this.selfEl.addClass("is-being-renamed");
      this.innerEl.setAttr("contenteditable", "true");
    }
    stopRename() {
      this.selfEl.removeClass("is-being-renamed");
      this.innerEl.removeAttribute("contenteditable");
    }
  }

  class FileExplorerFileItem extends BaseExplorerItem {
    constructor(view, file) {
      const el = new FakeElement("div", doc, stats);
      el.className = "tree-item nav-file";
      const selfEl = el.createDiv("tree-item-self nav-file-title tappable is-clickable");
      selfEl.createDiv("tree-item-inner nav-file-title-content");
      super(view, file, el);
    }
    getTitle() {
      return this.file.basename;
    }
    updateTitle() {
      super.updateTitle();
    }
  }

  class FileExplorerFolderItem extends BaseExplorerItem {
    constructor(view, folder) {
      const el = new FakeElement("div", doc, stats);
      el.className = "tree-item nav-folder";
      const selfEl = el.createDiv("tree-item-self nav-folder-title is-clickable");
      selfEl.createDiv("tree-item-inner nav-folder-title-content");
      const childrenEl = el.createDiv("tree-item-children nav-folder-children");
      super(view, folder, el);
      this.childrenEl = childrenEl;
      this.vChildren = new VirtualChildren(this);
      this.collapsed = true;
    }
    getTitle() {
      return this.file.isRoot() ? this.file.vault.getName() : this.file.name;
    }
    setCollapsed(collapsed, _animate) {
      this.collapsed = collapsed;
    }
    sort() {
      this.vChildren.setChildren(this.view.getSortedFolderItems(this.file));
    }
  }

  class FileExplorerView {
    constructor(leaf) {
      this.leaf = leaf;
      this.app = app;
      this.sortOrder = "alphabetical";
      this.fileBeingRenamed = null;
      this.containerEl = doc.body.createDiv("workspace-leaf-content");
      this.containerEl.setAttr("data-type", "file-explorer");
      this.navFileContainerEl = this.containerEl.createDiv("nav-files-container");
      this.fileItems = {};
      this.tree = {
        applySearchFilter() {},
        infinityScroll: {
          rootEl: { vChildren: new VirtualChildren(null), el: this.navFileContainerEl },
          computeCount: 0,
          compute() {
            this.computeCount++;
          },
          invalidate() {},
        },
      };
      this._initItems();
    }
    getViewType() {
      return "file-explorer";
    }
    getDisplayText() {
      return "Files";
    }
    _initItems() {
      const rootItem = new FileExplorerFolderItem(this, root);
      rootItem.collapsed = false;
      this.fileItems[root.path] = rootItem;

      for (let i = 0; i < folders.length; i++) {
        const fi = new FileExplorerFolderItem(this, folders[i]);
        fi.collapsed = i >= expandedFolders;
        this.fileItems[folders[i].path] = fi;
        if (!fi.collapsed) {
          this.navFileContainerEl.appendChild(fi.el);
          fi.onRender();
        }
      }

      let renderedSoFar = 0;
      for (let i = 0; i < mdFiles.length; i++) {
        const file = mdFiles[i];
        const item = new FileExplorerFileItem(this, file);
        this.fileItems[file.path] = item;
        const parentItem = this.fileItems[file.parent.path];
        if (!parentItem.collapsed && renderedSoFar < renderedExplorerCount) {
          parentItem.childrenEl.appendChild(item.el);
          item.onRender();
          renderedSoFar++;
        }
      }

      // Initial native filename sort (so vChildren.children are populated as in Obsidian boot)
      for (const f of folders) {
        this.fileItems[f.path].sort();
      }
      this.tree.infinityScroll.rootEl.vChildren.setChildren(this.getSortedFolderItems(root));
      // Reset sortCalls after boot setup
      stats.sortCalls = 0;
    }
    getSortedFolderItems(folder) {
      stats.sortCalls++;
      const children = folder.children.slice();
      const asc = this.sortOrder !== "alphabeticalReverse";
      children.sort((a, b) => {
        const af = a instanceof TFolder;
        const bf = b instanceof TFolder;
        if (af && !bf) return -1;
        if (!af && bf) return 1;
        if (af && bf) return NATIVE_COLLATOR.compare(a.name, b.name);
        const c = NATIVE_COLLATOR.compare(a.basename, b.basename);
        return asc ? c : -c;
      });
      const out = [];
      for (const ch of children) {
        const it = this.fileItems[ch.path];
        if (it) out.push(it);
      }
      return out;
    }
    sort() {
      for (const k in this.fileItems) {
        if (!Object.prototype.hasOwnProperty.call(this.fileItems, k)) continue;
        const item = this.fileItems[k];
        if (item instanceof FileExplorerFolderItem && !item.file.isRoot()) {
          item.sort();
        }
      }
      this.tree.infinityScroll.rootEl.vChildren.setChildren(
        this.getSortedFolderItems(root)
      );
      this.tree.infinityScroll.compute();
    }
    requestSort() {
      this.sort();
    }
    /**
     * Simulates Obsidian's infinityScroll attaching newly scrolled-in rows
     * and detaching scrolled-out rows.
     */
    simulateScrollFrame(startOffset, windowSize = 15) {
      const f0 = folders[0];
      const fItem = this.fileItems[f0.path];
      const children = fItem.vChildren.children;
      if (children.length === 0) return;
      // Detach old visible children in batch
      const toAdd = [];
      for (let i = 0; i < windowSize; i++) {
        const item = children[(startOffset + i) % children.length];
        if (item) toAdd.push(item);
      }
      fItem.childrenEl.empty();
      for (const item of toAdd) {
        fItem.childrenEl.appendChild(item.el);
        item.onRender();
      }
    }
  }

  // ==========================================================================
  // WorkspaceLeaf, DeferredView, FileView, EditableFileView, MarkdownView
  // ==========================================================================
  class Component {
    constructor() {
      this._cleanups = [];
    }
    register(fn) {
      this._cleanups.push(fn);
    }
    registerEvent(ref) {
      this._cleanups.push(() => {
        if (ref && ref._target) ref._target.offref(ref);
      });
    }
    registerDomEvent(el, type, cb, opts) {
      el?.addEventListener?.(type, cb, opts);
      this._cleanups.push(() => el?.removeEventListener?.(type, cb, opts));
    }
    registerInterval(id) {
      this._cleanups.push(() => win.clearTimeout(id));
      return id;
    }
    unload() {
      for (const fn of this._cleanups.splice(0)) fn();
    }
  }

  class ItemView extends Component {
    constructor(leaf) {
      super();
      this.leaf = leaf;
      this.app = app;
      this.containerEl = doc.body.createDiv("workspace-leaf-content");
      this.titleContainerEl = this.containerEl.createDiv("view-header-title-container");
      this.titleEl = this.titleContainerEl.createDiv("view-header-title");
      this.contentEl = this.containerEl.createDiv("view-content");
    }
    getDisplayText() {
      return "";
    }
    getViewType() {
      return "";
    }
    getState() {
      return {};
    }
  }

  class FileView extends ItemView {
    constructor(leaf) {
      super(leaf);
      this.file = null;
    }
    getDisplayText() {
      return this.file ? this.file.basename : "No file";
    }
    async loadFile(file) {
      this.file = file;
      await this.onLoadFile(file);
      this.titleEl.setText(this.getDisplayText());
      this.leaf.updateHeader();
      return true;
    }
    async onLoadFile(_file) {}
    async onRename(file) {
      if (file === this.file) {
        this.titleEl.setText(file.basename);
        this.leaf.updateHeader();
      }
    }
    getState() {
      return this.file ? { file: this.file.path } : {};
    }
  }

  class EditableFileView extends FileView {
    constructor(leaf) {
      super(leaf);
      this.fileBeingRenamed = null;
    }
    onTitleChange(_el) {}
    async saveTitle(el) {
      if (this.file !== this.fileBeingRenamed) return true;
      return true;
    }
    async onTitleBlur() {
      (await this.saveTitle(this.titleEl)) || this.titleEl.setText(this.file.basename);
      this.fileBeingRenamed = null;
    }
  }

  class MarkdownView extends EditableFileView {
    constructor(leaf) {
      super(leaf);
      this.inlineTitleEl = this.contentEl.createDiv("inline-title");
      this.inlineTitleEl.contentEditable = "true";
      this.editor = { cm: null };
      this.previewMode = { containerEl: this.contentEl.createDiv("markdown-reading-view") };
      this.backlinks = null;
    }
    getViewType() {
      return "markdown";
    }
    getMode() {
      return "source";
    }
    async onLoadFile(file) {
      this.inlineTitleEl.setText(this.getDisplayText());
      await super.onLoadFile(file);
    }
    async onRename(file) {
      if (file === this.file) this.inlineTitleEl.setText(file.basename);
      await super.onRename(file);
    }
    async onInlineTitleBlur() {
      (await this.saveTitle(this.inlineTitleEl)) ||
        this.inlineTitleEl.setText(this.file.basename);
    }
  }

  class DeferredView extends ItemView {
    constructor(leaf, viewType, state, title) {
      super(leaf);
      this.viewType = viewType;
      this.state = state;
      this.title = title;
    }
    getViewType() {
      return this.viewType;
    }
    getDisplayText() {
      return this.title;
    }
    getState() {
      return this.state;
    }
  }

  let nextLeafId = 1;
  class WorkspaceLeaf extends Events {
    constructor(view = null) {
      super();
      this.id = `leaf-${nextLeafId++}`;
      this.view = view;
      this.isDeferred = false;
      this.pinned = false;
      this.containerEl = doc.body.createDiv("workspace-leaf");
      this.tabHeaderEl = doc.body.createDiv("workspace-tab-header");
      this.tabHeaderInnerTitleEl = this.tabHeaderEl.createDiv(
        "workspace-tab-header-inner-title"
      );
    }
    getDisplayText() {
      return this.view ? this.view.getDisplayText() : "";
    }
    updateHeader() {
      this.tabHeaderInnerTitleEl.setText(this.getDisplayText());
    }
    setPinned(p) {
      this.pinned = p;
      this.trigger("pinned-change", p);
      this.updateHeader();
    }
    isVisible() {
      return true;
    }
    getViewState() {
      return {
        type: this.view?.getViewType() ?? "empty",
        state: this.view?.getState?.() ?? {},
      };
    }
    async setViewState(vs) {
      if (this.isDeferred && vs?.type === "markdown" && vs.state?.file) {
        stats.deferredForcedLoads++;
        this.isDeferred = false;
        const mv = new MarkdownView(this);
        this.view = mv;
        const f = vault.getFileByPath(vs.state.file);
        if (f) await mv.loadFile(f);
      }
    }
  }

  // ==========================================================================
  // SearchDOM, Backlink, OutgoingLink, Bookmarks, QuickSwitcher, Graph
  // ==========================================================================
  class SearchResultFileItem {
    constructor(appRef, parentDom, file, result) {
      this.app = appRef;
      this.parentDom = parentDom;
      this.file = file;
      this.result = result;
      this.el = this.containerEl = new FakeElement("div", doc, stats);
      this.el.className = "tree-item search-result";
      this.selfEl = this.el.createDiv("tree-item-self search-result-file-title is-clickable");
      this.selfEl.createDiv("tree-item-icon collapse-icon");
      const inner = this.selfEl.createDiv("tree-item-inner");
      inner.setText(file.extension === "md" ? file.basename : file.name);
    }
  }

  class SearchDOM {
    constructor(appRef, el) {
      this.app = appRef;
      this.el = el;
      this.resultDomLookup = new Map();
      this.vChildren = new VirtualChildren(this);
    }
    addResult(file, result, content, showTitle = true) {
      const item = new SearchResultFileItem(this.app, this, file, result);
      this.vChildren.addChild(item);
      this.resultDomLookup.set(file, item);
      return item;
    }
    removeResult(file) {
      const it = this.resultDomLookup.get(file);
      if (it) {
        this.vChildren.removeChild(it);
        this.resultDomLookup.delete(file);
      }
      return it;
    }
  }

  class BookmarksPlugin extends Events {
    constructor(appRef) {
      super();
      this.app = appRef;
      this.items = [];
      for (let i = 0; i < Math.min(bookmarkCount, mdFiles.length); i++) {
        this.items.push({ type: "file", path: mdFiles[i].path, title: "" });
      }
    }
    getItemTitle(item) {
      if (!item.title) {
        if (item.type === "file") {
          const f = this.app.vault.getAbstractFileByPath(item.path);
          return f instanceof TFile ? f.getShortName() : item.path;
        }
        if (item.type === "folder") {
          const f = this.app.vault.getAbstractFileByPath(item.path);
          return f instanceof TFolder ? f.name : item.path;
        }
      }
      return item.title;
    }
    getBookmarks() {
      return this.items.slice();
    }
  }

  class BookmarksView {
    constructor(leaf, bmPlugin) {
      this.leaf = leaf;
      this.plugin = bmPlugin;
      this.itemDoms = new WeakMap();
      this.containerEl = doc.body.createDiv("workspace-leaf-content");
      this.containerEl.setAttr("data-type", "bookmarks");
      for (const item of bmPlugin.items) {
        const el = this.containerEl.createDiv("tree-item");
        const titleEl = el.createDiv("tree-item-inner");
        const dom = {
          item,
          el,
          titleEl,
          update() {
            titleEl.setText(bmPlugin.getItemTitle(item));
          },
        };
        dom.update();
        this.itemDoms.set(item, dom);
      }
    }
    getViewType() {
      return "bookmarks";
    }
    getDisplayText() {
      return "Bookmarks";
    }
  }

  const prepareFuzzySearch = createPrepareFuzzySearch(stats);

  class Chooser {
    constructor(owner) {
      this.chooser = owner;
      this.values = [];
      this.suggestions = [];
    }
    setSuggestions(vals) {
      this.values = vals || [];
      this.renderSuggestions();
    }
    renderSuggestions() {
      this.suggestions = [];
      const limit = Math.min(this.values.length, 20);
      for (let i = 0; i < limit; i++) {
        const el = new FakeElement("div", doc, stats);
        el.className = "suggestion-item";
        this.chooser?.renderSuggestion?.(this.values[i], el);
        this.suggestions.push(el);
      }
    }
    addSuggestion(val) {
      this.values.push(val);
    }
  }

  class QuickSwitcherBase {
    constructor(appRef) {
      this.app = appRef;
      this.shouldShowAlias = true;
      this.limit = 20;
      this.chooser = new Chooser(this);
      this.inputEl = new FakeElement("input", doc, stats);
    }
    getSuggestions(query) {
      const q = (query ?? "").trim();
      const out = [];
      if (!q) {
        for (let i = 0; i < Math.min(20, mdFiles.length); i++) {
          out.push({ type: "file", file: mdFiles[i], match: null });
        }
        return out;
      }
      const fuzzy = prepareFuzzySearch(q);
      for (let i = 0; i < mdFiles.length; i++) {
        const f = mdFiles[i];
        const m = fuzzy(f.path.slice(0, -3));
        if (m) out.push({ type: "file", file: f, match: m, downranked: false });
      }
      sortSearchResults(out);
      return out;
    }
    renderSuggestion(item, el) {
      el.addClass("mod-complex");
      const content = el.createDiv("suggestion-content");
      el.createDiv("suggestion-aux");
      if (!item) return;
      if (item.type === "file") {
        content.createDiv({ cls: "suggestion-title", text: item.file.path.slice(0, -3) });
      } else if (item.type === "alias") {
        content.createDiv({ cls: "suggestion-title", text: item.alias });
        content.createDiv({ cls: "suggestion-note", text: item.file.path.slice(0, -3) });
      }
    }
  }

  class QuickSwitcherModal extends QuickSwitcherBase {}

  class GraphNode {
    constructor(renderer, id) {
      this.renderer = renderer;
      this.id = id;
      this.type = "";
      this.text = { text: this.getDisplayText() };
    }
    getDisplayText() {
      const slash = this.id.lastIndexOf("/");
      const name = slash === -1 ? this.id : this.id.slice(slash + 1);
      return name.endsWith(".md") ? name.slice(0, -3) : name;
    }
  }

  class GraphView {
    constructor(leaf) {
      this.leaf = leaf;
      this.containerEl = doc.body.createDiv("workspace-leaf-content");
      const nodes = [];
      const nodeLookup = {};
      const renderer = {
        nodes,
        nodeLookup,
        changedCount: 0,
        changed() {
          this.changedCount++;
        },
        setData() {},
      };
      for (let i = 0; i < Math.min(graphNodeCount, mdFiles.length); i++) {
        const n = new GraphNode(renderer, mdFiles[i].path);
        nodes.push(n);
        nodeLookup[n.id] = n;
      }
      this.renderer = renderer;
    }
    getViewType() {
      return "graph";
    }
    getDisplayText() {
      return "Graph view";
    }
  }

  // ==========================================================================
  // Workspace & App assembly
  // ==========================================================================
  const workspace = new Events();
  const leaves = [];

  const app = {
    vault,
    metadataCache,
    fileManager,
    workspace,
    getAppTitle: (t) => (t ? `${t} - bench-vault - Obsidian` : "bench-vault - Obsidian"),
    keymap: { pushScope() {}, popScope() {} },
    scope: { register() {} },
    commands: { commands: { "switcher:open": { id: "switcher:open", callback() {} } } },
    dragManager: { draggable: null },
    plugins: { plugins: {}, enabledPlugins: new Set() },
    internalPlugins: null,
  };

  // Internal plugins
  const bookmarksPlugin = new BookmarksPlugin(app);
  const internalMap = {
    "file-explorer": { enabled: true, instance: {} },
    switcher: { enabled: true, instance: { QuickSwitcherModal } },
    "global-search": { enabled: true, instance: {} },
    backlink: { enabled: true, instance: {} },
    "outgoing-link": { enabled: true, instance: {} },
    bookmarks: { enabled: true, instance: bookmarksPlugin },
    graph: { enabled: true, instance: {} },
    canvas: { enabled: true, instance: {} },
  };
  app.internalPlugins = {
    getPluginById: (id) => internalMap[id] ?? null,
    getEnabledPluginById: (id) => (internalMap[id]?.enabled ? internalMap[id].instance : null),
  };

  // Populate workspace leaves
  const feLeaf = new WorkspaceLeaf();
  const feView = new FileExplorerView(feLeaf);
  feLeaf.view = feView;
  leaves.push(feLeaf);

  // Open markdown leaves (some active, some deferred)
  const mdLeaves = [];
  for (let i = 0; i < openTabs; i++) {
    const leaf = new WorkspaceLeaf();
    const f = mdFiles[i];
    if (i < openTabs - deferredTabs) {
      const mv = new MarkdownView(leaf);
      leaf.view = mv;
      mv.file = f;
      mv.titleEl.setText(f.basename);
      mv.inlineTitleEl.setText(f.basename);
      leaf.updateHeader();
    } else {
      leaf.isDeferred = true;
      leaf.view = new DeferredView(leaf, "markdown", { file: f.path }, f.basename);
      leaf.updateHeader();
    }
    leaves.push(leaf);
    mdLeaves.push(leaf);
  }

  // Search leaf with pre-populated results
  const searchLeaf = new WorkspaceLeaf();
  const searchEl = doc.body.createDiv("search-result-container");
  const searchDom = new SearchDOM(app, searchEl);
  for (let i = 0; i < Math.min(searchResultCount, mdFiles.length); i++) {
    searchDom.addResult(mdFiles[i], { content: [[0, 4]] }, "body");
  }
  searchLeaf.view = {
    getViewType: () => "search",
    getDisplayText: () => "Search",
    dom: searchDom,
    containerEl: searchEl,
  };
  leaves.push(searchLeaf);

  // Backlink leaf
  const blLeaf = new WorkspaceLeaf();
  const blContainer = doc.body.createDiv("backlink-pane");
  const blDom = new SearchDOM(app, blContainer.createDiv("search-result-container"));
  const ulDom = new SearchDOM(app, blContainer.createDiv("search-result-container"));
  for (let i = 0; i < Math.min(25, mdFiles.length); i++) {
    blDom.addResult(mdFiles[i], { content: [[0, 4]] }, "body");
  }
  blLeaf.view = {
    getViewType: () => "backlink",
    getDisplayText: () => "Backlinks",
    backlink: { backlinkDom: blDom, unlinkedDom: ulDom },
    containerEl: blContainer,
  };
  leaves.push(blLeaf);

  // Bookmarks leaf
  const bmLeaf = new WorkspaceLeaf();
  bmLeaf.view = new BookmarksView(bmLeaf, bookmarksPlugin);
  leaves.push(bmLeaf);

  // Graph leaf
  const graphLeaf = new WorkspaceLeaf();
  graphLeaf.view = new GraphView(graphLeaf);
  leaves.push(graphLeaf);

  // Editor suggest stub
  const editorSuggestEntry = {
    suggestions: new Chooser({ renderSuggestion() {} }),
    suggestManager: { fileSuggestions: null },
  };

  let layoutReadyCbs = [];
  Object.assign(workspace, {
    containerEl: doc.body,
    rootSplit: { doc, win, containerEl: doc.body },
    activeLeaf: mdLeaves[0],
    editorSuggest: {
      suggests: [editorSuggestEntry],
      addSuggest(s) {
        this.suggests.push(s);
      },
      removeSuggest(s) {
        const idx = this.suggests.indexOf(s);
        if (idx !== -1) this.suggests.splice(idx, 1);
      },
    },
    getLeavesOfType(type) {
      return leaves.filter((l) => l.view?.getViewType() === type);
    },
    iterateAllLeaves(cb) {
      for (const l of leaves) cb(l);
    },
    getActiveFile: () => mdLeaves[0]?.view?.file ?? null,
    getActiveLeaf: () => mdLeaves[0] ?? null,
    getMostRecentLeaf: () => mdLeaves[0] ?? null,
    getActiveViewOfType: (Ctor) => (mdLeaves[0]?.view instanceof Ctor ? mdLeaves[0].view : null),
    onLayoutReady(cb) {
      // In already-loaded Obsidian, onLayoutReady runs immediately
      cb();
    },
    updateTitle() {
      const leaf = this.getMostRecentLeaf(this.rootSplit);
      doc.title = app.getAppTitle(leaf ? leaf.getDisplayText().trim() : "");
    },
    openLinkText() {},
  });

  // Obsidian module exports for CJS plugins
  class Plugin extends Component {
    constructor(appRef, manifest) {
      super();
      this.app = appRef;
      this.manifest = manifest;
      this._data = null;
      this._postProcessors = [];
      this._editorExtensions = [];
    }
    async loadData() {
      return this._data;
    }
    async saveData(d) {
      this._data = d;
    }
    addSettingTab() {}
    addCommand() {}
    registerExtensions() {}
    registerEditorSuggest(s) {
      this.app.workspace.editorSuggest.addSuggest(s);
    }
    registerMarkdownPostProcessor(fn) {
      this._postProcessors.push(fn);
    }
    registerEditorExtension(ext) {
      this._editorExtensions.push(ext);
    }
    registerEvent(ref) {
      super.registerEvent(ref);
    }
  }

  class PluginSettingTab {
    constructor(appRef, plugin) {
      this.app = appRef;
      this.plugin = plugin;
      this.containerEl = new FakeElement("div", doc, stats);
    }
  }

  class Setting {
    constructor(el) {
      this.el = el;
    }
    setName() { return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addText(cb) { cb?.({ setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    addToggle(cb) { cb?.({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addDropdown(cb) { cb?.({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    addButton(cb) { cb?.({ setButtonText() { return this; }, onClick() { return this; } }); return this; }
  }

  class Modal {
    constructor(appRef) {
      this.app = appRef;
      this.contentEl = new FakeElement("div", doc, stats);
      this.modalEl = new FakeElement("div", doc, stats);
    }
    open() {}
    close() {}
  }

  class FuzzySuggestModal extends Modal {}
  class EditorSuggest {
    constructor(appRef) {
      this.app = appRef;
    }
  }
  class Notice {
    constructor() {}
  }

  function debounce(fn, delay = 0) {
    let tid = null;
    return function (...args) {
      if (tid !== null) win.clearTimeout(tid);
      tid = win.setTimeout(() => {
        tid = null;
        fn.apply(this, args);
      }, delay);
    };
  }

  const obsidianModule = {
    Plugin,
    PluginSettingTab,
    Setting,
    Modal,
    FuzzySuggestModal,
    EditorSuggest,
    Notice,
    Component,
    Events,
    TAbstractFile,
    TFile,
    TFolder,
    ItemView,
    FileView,
    EditableFileView,
    MarkdownView,
    WorkspaceLeaf,
    prepareFuzzySearch,
    prepareSimpleSearch: prepareFuzzySearch,
    sortSearchResults,
    debounce,
    moment: Object.assign(() => ({ format: () => "" }), { locale: () => "en" }),
    Platform: { isDesktop: true, isMobile: false, isMacOS: true },
    editorLivePreviewField: Symbol("editorLivePreviewField"),
    editorInfoField: Symbol("editorInfoField"),
    parseLinktext: (s) => {
      const i = s.indexOf("#");
      return i === -1 ? { path: s, subpath: "" } : { path: s.slice(0, i), subpath: s.slice(i) };
    },
    normalizePath: (p) => p,
    setIcon: () => {},
  };

  // Minimal CM6 module shims for loading plugins that registerEditorExtension
  const cmStateModule = {
    Prec: { high: (x) => x, low: (x) => x, highest: (x) => x },
    StateEffect: { define: () => ({ of: (v) => ({ value: v, is: () => false }) }) },
    RangeSetBuilder: class {
      add() {}
      finish() { return {}; }
    },
  };
  const cmViewModule = {
    EditorView: { domEventHandlers: (h) => h },
    Decoration: { none: {}, replace: (spec) => spec },
    ViewPlugin: { fromClass: (cls, spec) => ({ cls, spec }) },
    WidgetType: class {},
  };
  const cmLangModule = {
    syntaxTree: () => ({ resolveInner: () => ({ name: "" }) }),
  };

  function flushTimers(maxDelay = Infinity) {
    let safety = 0;
    while (safety++ < 500) {
      const idx = timers.findIndex((t) => !t.cleared && t.delay <= maxDelay);
      if (idx === -1) break;
      const t = timers.splice(idx, 1)[0];
      t.fn();
      doc.flushObserversSync();
    }
  }

  function flushAllMicrotasksAndTimers(maxDelay = 2000) {
    doc.flushObserversSync();
    flushTimers(maxDelay);
    doc.flushObserversSync();
  }

  function resetStats() {
    for (const k of Object.keys(stats)) stats[k] = 0;
  }

  function setNoteTitle(file, newTitle) {
    const entry = frontmatterMap.get(file.path) ?? { frontmatter: {} };
    entry.frontmatter = { ...(entry.frontmatter ?? {}), title: newTitle };
    frontmatterMap.set(file.path, entry);
    const content = `---\ntitle: "${newTitle}"\n---\n\nUpdated body.\n`;
    fileContents.set(file.path, content);
    metadataCache.trigger("changed", file, content, entry);
  }

  function emitUnchangedBodyEdit(file) {
    const entry = frontmatterMap.get(file.path);
    const content = (fileContents.get(file.path) ?? "") + "x";
    fileContents.set(file.path, content);
    metadataCache.trigger("changed", file, content, entry);
    workspace.trigger("editor-change", null, mdLeaves[0]?.view);
  }

  /**
   * Loads a real CommonJS Obsidian plugin `main.js` inside an isolated VM context
   * wired to this Obsidian 1.15.1 environment.
   */
  function loadPluginBundle(bundlePath, manifest, initialData = null) {
    const code = fs.readFileSync(bundlePath, "utf8");
    const mod = { exports: {} };
    const sandbox = {
      console,
      performance,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      queueMicrotask,
      Promise,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Uint32Array,
      Int32Array,
      Intl,
      URL,
      window: win,
      activeWindow: win,
      document: doc,
      activeDocument: doc,
      HTMLElement: FakeElement,
      Element: FakeElement,
      MutationObserver: win.MutationObserver,
      createEl: (tag, opts) => doc.createElement(tag),
      createDiv: (opts) => {
        const d = doc.createElement("div");
        if (typeof opts === "string") d.className = opts;
        return d;
      },
      app,
      module: mod,
      exports: mod.exports,
      require(name) {
        if (name === "obsidian") return obsidianModule;
        if (name === "@codemirror/state") return cmStateModule;
        if (name === "@codemirror/view") return cmViewModule;
        if (name === "@codemirror/language") return cmLangModule;
        if (name === "@lezer/common") return {};
        throw new Error(`Unexpected require("${name}") in ${path.basename(bundlePath)}`);
      },
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;

    // Add Obsidian Array.prototype.contains polyfill used by some community plugins
    const tEval0 = performance.now();
    vm.runInNewContext(
      `if (!Array.prototype.contains) { Array.prototype.contains = function(x) { return this.indexOf(x) !== -1; }; }\n` +
        code,
      sandbox,
      { filename: bundlePath }
    );
    const evalMs = performance.now() - tEval0;

    const PluginClass = mod.exports?.default ?? mod.exports;
    const instance = new PluginClass(app, manifest);
    instance._data = initialData;
    return { instance, evalMs, sandbox };
  }

  return {
    app,
    doc,
    win,
    stats,
    resetStats,
    vault,
    metadataCache,
    workspace,
    root,
    folders,
    mdFiles,
    feView,
    mdLeaves,
    searchDom,
    blDom,
    bookmarksPlugin,
    bmLeaf,
    graphLeaf,
    QuickSwitcherModal,
    obsidianModule,
    flushTimers,
    flushAllMicrotasksAndTimers,
    setNoteTitle,
    emitUnchangedBodyEdit,
    loadPluginBundle,
  };
}
