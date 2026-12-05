import fs from "node:fs";
import path from "node:path";
import { createObsidianEnvironment } from "./obsidian-harness.mjs";

const BASELINES_DIR =
  process.env.FFT_BASELINES_DIR ||
  path.resolve(import.meta.dirname, ".baselines");

const OUR_BUNDLE = path.resolve(import.meta.dirname, "..", "main.js");

function makeOfmtSettings(version = "3.10.0") {
  return {
    version,
    templates: {
      common: { main: "title", fallback: "" },
    },
    rules: {
      paths: { mode: "black", values: [] },
      delimiter: { enabled: false, value: "" },
    },
    debug: false,
    boot: { delay: 0, background: true },
    features: {
      alias: { enabled: false, strategy: "ensure", validator: "frontmatter_required", templates: { main: "", fallback: "" } },
      explorer: { enabled: true, sort: true, folderTitles: false, indexNoteName: "index.md", templates: { main: "", fallback: "" } },
      tab: { enabled: true, templates: { main: "", fallback: "" } },
      header: { enabled: true, templates: { main: "", fallback: "" } },
      graph: { enabled: true, templates: { main: "", fallback: "" } },
      bookmarks: { enabled: true, templates: { main: "", fallback: "" } },
      search: { enabled: true, templates: { main: "", fallback: "" } },
      suggest: { enabled: true, insertAlias: false, templates: { main: "", fallback: "" } },
      inlineTitle: { enabled: true, templates: { main: "", fallback: "" } },
      canvas: { enabled: false, templates: { main: "", fallback: "" } },
      backlink: { enabled: true, templates: { main: "", fallback: "" } },
      windowFrame: { enabled: true, templates: { main: "", fallback: "" } },
      noteLink: { enabled: false, strategy: "onlyEmpty", approval: true, templates: { main: "", fallback: "" } },
    },
    processor: { args: [], type: null },
  };
}

function makePovSettings() {
  return {
    propertyKey: "title",
    enableForLinking: true,
    enableForQuickSwitcher: true,
    includeFilenameInSearch: true,
    includeAliasesInSearch: true,
    enableForDragDrop: false,
    useSimpleSearch: false,
    enableForGraphView: true,
    enableForTabs: true,
    enableForExplorer: true,
    folderNoteFilename: "",
    enableForWindowFrame: true,
    enableForBookmarks: true,
    enableForProperties: false,
    enableMdxSupport: false,
    quickSwitcherExcludedBehavior: "deemphasize",
    linkSuggesterExcludedBehavior: "deemphasize",
    hideUnresolvedLinks: false,
  };
}

const CANDIDATES = [
  {
    id: "fast-frontmatter-title",
    label: "Fast Frontmatter Title (ours)",
    bundle: OUR_BUNDLE,
    manifest: { id: "fast-frontmatter-title", name: "Fast Frontmatter Title", version: "0.1.0" },
    settings: null,
  },
  {
    id: "obsidian-front-matter-title-plugin",
    label: "Front Matter Title (snezhig, 89k)",
    bundle: path.join(BASELINES_DIR, "obsidian-front-matter-title-plugin", "main.js"),
    manifest: { id: "obsidian-front-matter-title-plugin", name: "Front Matter Title", version: "3.10.0" },
    settings: makeOfmtSettings("3.10.0"),
  },
  {
    id: "meaningful-name",
    label: "Meaningful Name (hacpaka)",
    bundle: path.join(BASELINES_DIR, "meaningful-name", "main.js"),
    manifest: { id: "meaningful-name", name: "Meaningful Name", version: "4.0.0" },
    settings: makeOfmtSettings("4.0.0"),
  },
  {
    id: "property-over-file-name",
    label: "Property Over File Name (10.8k)",
    bundle: path.join(BASELINES_DIR, "property-over-file-name", "main.js"),
    manifest: { id: "property-over-file-name", name: "Property Over File Name", version: "2.0.0" },
    settings: makePovSettings(),
  },
  {
    id: "frontmatter-alias-display",
    label: "Frontmatter Alias Display (5.9k, FE)",
    bundle: path.join(BASELINES_DIR, "frontmatter-alias-display", "main.js"),
    manifest: { id: "frontmatter-alias-display", name: "Frontmatter Alias Display", version: "1.0.0" },
    settings: null,
    addAliasField: true,
  },
];

const SWITCHER_QUERIES = [
  "a", "ar", "arc", "arch", "archi",
  "memo", "bench", "cafe", "hellen", "graph",
  "title", "query", "sync", "index", "zettel",
];

async function settlePromises(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

async function runCandidate(candidate, noteCount, envOverrides = {}) {
  if (!fs.existsSync(candidate.bundle)) {
    return { id: candidate.label, skipped: true, reason: `missing ${candidate.bundle}` };
  }

  const sizeKB = +(fs.statSync(candidate.bundle).size / 1024).toFixed(1);
  const env = createObsidianEnvironment({
    noteCount,
    folderCount: Math.max(10, Math.floor(noteCount / 50)),
    expandedFolders: 3,
    renderedExplorerCount: 40,
    titledRatio: 0.85,
    openTabs: 10,
    deferredTabs: 5,
    bookmarkCount: 30,
    searchResultCount: 150,
    graphNodeCount: Math.min(500, noteCount),
    ...envOverrides,
  });

  // For frontmatter-alias-display, mirror `title` into `alias` so it exercises real rendering
  if (candidate.addAliasField) {
    for (const f of env.mdFiles) {
      const c = env.metadataCache.getFileCache(f);
      if (c?.frontmatter?.title) c.frontmatter.alias = c.frontmatter.title;
    }
  }

  // Silence baseline console noise during benchmarking
  const origErr = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  let errors = 0;
  console.error = () => { errors++; };
  console.warn = () => {};
  console.log = () => {};

  try {
    // 1. Load & Startup
    env.resetStats();
    const { instance, evalMs } = env.loadPluginBundle(
      candidate.bundle,
      candidate.manifest,
      candidate.settings
    );

    const tStart0 = performance.now();
    await instance.onload();
    await settlePromises();
    env.flushAllMicrotasksAndTimers(5000);
    await settlePromises();
    env.flushAllMicrotasksAndTimers(5000);
    await settlePromises();
    env.flushAllMicrotasksAndTimers(5000);
    const startupMs = performance.now() - tStart0;
    const startupStats = { ...env.stats };

    // Verify plugin actually aligned rendered explorer item 0
    const sampleFile = env.mdFiles[0];
    const sampleExpected = env.metadataCache.getFileCache(sampleFile).frontmatter.title;
    const feItem0 = env.feView.fileItems[sampleFile.path];
    const aliasEl = feItem0.selfEl.querySelector(".file-alias");
    const feText = aliasEl ? aliasEl.textContent : feItem0.innerEl.textContent;
    const feAligned = feText === sampleExpected;

    // 2. File Explorer Scroll Burst (60 frames x 15 visible items)
    env.resetStats();
    const tScroll0 = performance.now();
    for (let f = 0; f < 60; f++) {
      env.feView.simulateScrollFrame(f * 3, 15);
      env.doc.flushObserversSync();
      env.flushTimers(50);
    }
    await settlePromises(3);
    env.flushAllMicrotasksAndTimers(1500);
    const scrollMs = performance.now() - tScroll0;
    const scrollStats = { ...env.stats };

    // 3. Body Edit Burst (20 unchanged-title edits, settling between edits like real typing)
    env.resetStats();
    const tBody0 = performance.now();
    for (let i = 0; i < 20; i++) {
      env.emitUnchangedBodyEdit(env.mdFiles[0]);
      await new Promise((r) => setImmediate(r));
      env.doc.flushObserversSync();
      env.flushTimers(200);
    }
    await settlePromises(2);
    env.flushAllMicrotasksAndTimers(1500);
    const bodyEditMs = performance.now() - tBody0;
    const bodyEditStats = { ...env.stats };

    // 4. Single Title Edit (frontmatter title actually changes)
    env.resetStats();
    const tTitle0 = performance.now();
    env.setNoteTitle(env.mdFiles[0], "0000 Edited Benchmark Title");
    await settlePromises(3);
    env.flushAllMicrotasksAndTimers(1500);
    const titleEditMs = performance.now() - tTitle0;
    const titleEditStats = { ...env.stats };

    // 5. Full Explorer Alphabetical Sort across all folders
    env.resetStats();
    const tSort0 = performance.now();
    env.feView.sort();
    const fullSortMs = performance.now() - tSort0;

    // 6. Quick Switcher Typing Burst (15 queries)
    env.resetStats();
    const modal = new env.QuickSwitcherModal(env.app);
    const tSw0 = performance.now();
    let swHits = 0;
    for (const q of SWITCHER_QUERIES) {
      const res = await modal.getSuggestions(q);
      if (Array.isArray(res)) swHits += res.length;
    }
    const switcherMs = performance.now() - tSw0;
    const switcherStats = { ...env.stats };

    try {
      instance.onunload?.();
    } catch {
      // ignore unload quirks in baselines
    }

    return {
      id: candidate.id,
      label: candidate.label,
      sizeKB,
      feAligned,
      errors,
      evalMs,
      startupMs,
      startupSetText: startupStats.setTextCalls,
      deferredForced: startupStats.deferredForcedLoads,
      scrollMs,
      scrollMutCbs: scrollStats.mutationCallbacks,
      scrollSetText: scrollStats.setTextCalls,
      scrollSorts: scrollStats.sortCalls,
      bodyEditMs,
      bodyEditSetText: bodyEditStats.setTextCalls,
      titleEditMs,
      titleEditSorts: titleEditStats.sortCalls,
      fullSortMs,
      switcherMs,
      switcherFuzzyCalls: switcherStats.fuzzyEvalCalls,
      swHits,
    };
  } finally {
    console.error = origErr;
    console.warn = origWarn;
    console.log = origLog;
  }
}

function fmt(n, digits = 2) {
  return typeof n === "number" && Number.isFinite(n) ? n.toFixed(digits) : "-";
}

function pad(s, w, right = false) {
  const str = String(s);
  return right ? str.padStart(w) : str.padEnd(w);
}

async function runSuite(title, noteCount, envOverrides = {}) {
  console.log(`\n==================== ${title} ====================`);
  const rows = [];
  for (const cand of CANDIDATES) {
    if (typeof global.gc === "function") global.gc();
    const res = await runCandidate(cand, noteCount, envOverrides);
    rows.push(res);
  }

  const header = [
    pad("Plugin", 37),
    pad("Size", 7, true),
    pad("OK", 4, true),
    pad("Eval", 7, true),
    pad("Start", 8, true),
    pad("DefLd", 6, true),
    pad("Scroll60", 9, true),
    pad("Body20", 9, true),
    pad("Title1", 8, true),
    pad("SortAll", 9, true),
    pad("Switch15", 9, true),
  ].join(" | ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const r of rows) {
    if (r.skipped) {
      console.log(`${pad(r.id, 37)} | SKIPPED (${r.reason})`);
      continue;
    }
    console.log(
      [
        pad(r.label, 37),
        pad(`${r.sizeKB}K`, 7, true),
        pad(r.feAligned ? "yes" : "NO", 4, true),
        pad(`${fmt(r.evalMs, 1)}ms`, 7, true),
        pad(`${fmt(r.startupMs, 1)}ms`, 8, true),
        pad(r.deferredForced, 6, true),
        pad(`${fmt(r.scrollMs, 1)}ms`, 9, true),
        pad(`${fmt(r.bodyEditMs, 1)}ms`, 9, true),
        pad(`${fmt(r.titleEditMs, 2)}ms`, 8, true),
        pad(`${fmt(r.fullSortMs, 1)}ms`, 9, true),
        pad(`${fmt(r.switcherMs, 1)}ms`, 9, true),
      ].join(" | ")
    );
  }

  console.log("\nDetailed operation counts:");
  for (const r of rows) {
    if (r.skipped) continue;
    console.log(
      `  ${pad(r.label, 37)} | startWrites=${r.startupSetText} scrollMutCbs=${r.scrollMutCbs} scrollWrites=${r.scrollSetText} bodyWrites=${r.bodyEditSetText} titleSorts=${r.titleEditSorts} fuzzyCalls=${r.switcherFuzzyCalls}`
    );
  }
  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  const flatStress = args.includes("--flat");
  const sizes = args.filter((a) => !a.startsWith("--")).map(Number).filter((n) => n > 0);
  const vaultSizes = sizes.length > 0 ? sizes : [1000, 5000, 10000];
  const allResults = {};

  for (const n of vaultSizes) {
    allResults[n] = await runSuite(`VAULT SIZE: ${n.toLocaleString()} NOTES`, n);
  }

  if (flatStress) {
    allResults["flat-5000"] = await runSuite(
      "ZETTELKASTEN FLAT-FOLDER WORST CASE: 5,000 NOTES IN 1 EXPANDED FOLDER",
      5000,
      { folderCount: 1, expandedFolders: 1, renderedExplorerCount: 40 }
    );
  }

  if (process.env.BENCH_JSON_OUT) {
    fs.writeFileSync(process.env.BENCH_JSON_OUT, JSON.stringify(allResults, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
