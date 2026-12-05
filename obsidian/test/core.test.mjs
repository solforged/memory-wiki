import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createObsidianEnvironment } from "../bench/obsidian-harness.mjs";

const BUNDLE_PATH = path.resolve(import.meta.dirname, "..", "main.js");
const MANIFEST = { id: "fast-frontmatter-title", name: "Fast Frontmatter Title", version: "0.1.0" };

async function bootOurPlugin(env, settings = null) {
  const { instance } = env.loadPluginBundle(BUNDLE_PATH, MANIFEST, settings);
  await instance.onload();
  env.flushAllMicrotasksAndTimers();
  return instance;
}

test("startup only touches rendered explorer items and never un-defers deferred tabs", async () => {
  const env = createObsidianEnvironment({
    noteCount: 1000,
    folderCount: 25,
    expandedFolders: 2,
    renderedExplorerCount: 30,
    openTabs: 8,
    deferredTabs: 4,
  });

  env.resetStats();
  const plugin = await bootOurPlugin(env);

  assert.equal(env.stats.deferredForcedLoads, 0);

  const renderedFiles = Object.values(env.feView.fileItems).filter(
    (it) => it.rendered && it.file.extension === "md"
  );
  assert.ok(renderedFiles.length > 0);
  for (const item of renderedFiles) {
    const fmTitle = env.metadataCache.getFileCache(item.file)?.frontmatter?.title;
    if (fmTitle) {
      assert.equal(item.innerEl.textContent, fmTitle);
    }
  }

  const unrenderedFiles = Object.values(env.feView.fileItems).filter(
    (it) => !it.rendered && it.file.extension === "md"
  );
  assert.ok(unrenderedFiles.length > 900);
  assert.equal(unrenderedFiles[0].innerEl.textContent, "");

  const beforeWrites = env.stats.setTextCalls;
  unrenderedFiles[0].onRender();
  const expectedTitle = env.metadataCache.getFileCache(unrenderedFiles[0].file)?.frontmatter?.title;
  assert.equal(
    unrenderedFiles[0].innerEl.textContent,
    expectedTitle ?? unrenderedFiles[0].file.basename
  );
  assert.equal(env.stats.setTextCalls - beforeWrites, 1);

  for (const leaf of env.mdLeaves) {
    const filePath = leaf.isDeferred ? leaf.view.state.file : leaf.view.file.path;
    const expected = env.metadataCache.getCache(filePath)?.frontmatter?.title;
    if (expected) {
      assert.equal(leaf.tabHeaderInnerTitleEl.textContent, expected);
    }
  }

  const activeView = env.mdLeaves[0].view;
  const activeTitle = env.metadataCache.getFileCache(activeView.file)?.frontmatter?.title;
  assert.equal(activeView.titleEl.textContent, activeTitle);
  assert.equal(activeView.inlineTitleEl.textContent, activeTitle);
  assert.ok(env.doc.title.includes(activeTitle));

  plugin.onunload();
  assert.equal(activeView.titleEl.textContent, activeView.file.basename);
  assert.equal(activeView.inlineTitleEl.textContent, activeView.file.basename);
  assert.equal(env.mdLeaves[0].tabHeaderInnerTitleEl.textContent, activeView.file.basename);
});

test("title-delta gating does ZERO UI work on body edits where title is unchanged", async () => {
  const env = createObsidianEnvironment({ noteCount: 500, folderCount: 10 });
  const plugin = await bootOurPlugin(env);
  env.resetStats();

  for (let i = 0; i < 50; i++) {
    env.emitUnchangedBodyEdit(env.mdFiles[0]);
  }
  env.flushAllMicrotasksAndTimers();

  assert.equal(env.stats.setTextCalls, 0);
  assert.equal(env.stats.sortCalls, 0);
  assert.equal(env.stats.mutationCallbacks, 0);

  plugin.onunload();
});

test("single title edit updates explorer, incremental sort, tabs, search, bookmarks, and graph", async () => {
  const env = createObsidianEnvironment({ noteCount: 300, folderCount: 10, expandedFolders: 3 });
  const plugin = await bootOurPlugin(env);

  const target = env.mdFiles[0];
  env.resetStats();

  env.setNoteTitle(target, "0000 Brand New Alpha Title");
  env.flushAllMicrotasksAndTimers();

  const feItem = env.feView.fileItems[target.path];
  assert.equal(feItem.innerEl.textContent, "0000 Brand New Alpha Title");
  const parentFolderItem = env.feView.fileItems[target.parent.path];
  assert.equal(parentFolderItem.vChildren.children[0], feItem, "should sort first in its folder");
  assert.equal(env.stats.sortCalls, 0, "incremental binary reposition should not invoke full folder sort");

  assert.equal(env.mdLeaves[0].tabHeaderInnerTitleEl.textContent, "0000 Brand New Alpha Title");
  assert.equal(env.mdLeaves[0].view.titleEl.textContent, "0000 Brand New Alpha Title");
  assert.equal(env.mdLeaves[0].view.inlineTitleEl.textContent, "0000 Brand New Alpha Title");
  assert.ok(env.doc.title.includes("0000 Brand New Alpha Title"));

  const searchItem = env.searchDom.resultDomLookup.get(target);
  assert.equal(searchItem.selfEl.children[1].textContent, "0000 Brand New Alpha Title");
  const blItem = env.blDom.resultDomLookup.get(target);
  assert.equal(blItem.selfEl.children[1].textContent, "0000 Brand New Alpha Title");

  const bmDom = env.bmLeaf.view.itemDoms.get(env.bookmarksPlugin.items[0]);
  assert.equal(bmDom.titleEl.textContent, "0000 Brand New Alpha Title");

  const gNode = env.graphLeaf.view.renderer.nodeLookup[target.path];
  assert.equal(gNode.text.text, "0000 Brand New Alpha Title");

  plugin.onunload();
});

test("Quick Switcher bitmask prefilter finds ASCII and accented Unicode titles accurately", async () => {
  const env = createObsidianEnvironment({ noteCount: 500, folderCount: 10 });
  const plugin = await bootOurPlugin(env);

  const modal = new env.QuickSwitcherModal(env.app);

  // Target note 0 has accented title "Café Architecture Index #0"
  const unicodeHits = modal.getSuggestions("Cafe Architecture");
  assert.ok(
    unicodeHits.some((h) => h.file === env.mdFiles[0]),
    "must not false-negative on accented Unicode title when searching ASCII"
  );

  // Prefix narrowing sequence must return exact top match at each step
  const note7 = env.mdFiles[7];
  const note7Title = env.metadataCache.getFileCache(note7).frontmatter.title;
  const word = note7Title.split(" ")[0];
  modal.getSuggestions(word.slice(0, 1));
  modal.getSuggestions(word.slice(0, 2));
  modal.getSuggestions(word.slice(0, 3));
  const asciiHits = modal.getSuggestions(note7Title);
  assert.equal(asciiHits[0].file, note7);
  assert.equal(asciiHits[0].alias, note7Title);

  const recent = modal.getSuggestions("");
  const el = env.doc.createElement("div");
  modal.renderSuggestion(recent[0], el);
  assert.equal(
    el.querySelector(".suggestion-title").textContent,
    env.metadataCache.getFileCache(recent[0].file).frontmatter.title
  );

  const linkSugs = env.metadataCache.getLinkSuggestions();
  assert.ok(linkSugs.some((s) => s.file === note7 && s.alias === note7Title));

  plugin.onunload();
});

test("inline title focus/blur in filename mode safely swaps to basename and restores title", async () => {
  const env = createObsidianEnvironment({ noteCount: 50, folderCount: 2 });
  const plugin = await bootOurPlugin(env);

  const view = env.mdLeaves[0].view;
  const title = env.metadataCache.getFileCache(view.file).frontmatter.title;
  assert.equal(view.inlineTitleEl.textContent, title);

  view.inlineTitleEl.focus();
  assert.equal(view.inlineTitleEl.textContent, view.file.basename);

  await view.onInlineTitleBlur();
  assert.equal(view.inlineTitleEl.textContent, title);

  plugin.onunload();
});

test("collapsed folders sort lazily on expand and explorer scroll triggers zero mutations", async () => {
  const env = createObsidianEnvironment({
    noteCount: 500,
    folderCount: 20,
    expandedFolders: 2,
    renderedExplorerCount: 25,
  });
  const plugin = await bootOurPlugin(env);

  env.resetStats();
  for (let f = 0; f < 30; f++) {
    env.feView.simulateScrollFrame(f * 5, 15);
    env.flushAllMicrotasksAndTimers();
  }
  assert.equal(env.stats.mutationCallbacks, 0);
  assert.equal(env.stats.sortCalls, 0);

  const collapsedFolder = env.feView.fileItems[env.folders[10].path];
  assert.equal(collapsedFolder.collapsed, true);
  // Simulate a child that was previously rendered before the folder was collapsed
  const preRenderedChild = env.feView.fileItems[env.folders[10].children[0].path];
  preRenderedChild.onRender();
  preRenderedChild.innerEl.setText(preRenderedChild.file.basename);

  collapsedFolder.setCollapsed(false);
  const expectedChildTitle =
    env.metadataCache.getFileCache(preRenderedChild.file)?.frontmatter?.title ??
    preRenderedChild.file.basename;
  assert.equal(
    preRenderedChild.innerEl.textContent,
    expectedChildTitle,
    "previously-rendered child inside collapsed folder must refresh on expand"
  );
  const sortedNames = collapsedFolder.vChildren.children.map((c) => c.getTitle());
  const expectedOrder = sortedNames.slice().sort(
    new Intl.Collator(undefined, { usage: "sort", sensitivity: "base", numeric: true }).compare
  );
  assert.deepEqual(sortedNames, expectedOrder);

  plugin.onunload();
});

test("Reading View aligns unaliased internal links while preserving explicit aliases", async () => {
  const env = createObsidianEnvironment({ noteCount: 50, folderCount: 2 });
  const plugin = await bootOurPlugin(env);

  const target = env.mdFiles[0];
  const expectedTitle = env.metadataCache.getFileCache(target).frontmatter.title;

  const container = env.doc.createElement("div");
  const bareWiki = container.createEl("a", {
    cls: "internal-link",
    text: target.basename,
    attr: { "data-href": target.basename },
  });
  const unaliasedMd = container.createEl("a", {
    cls: "internal-link",
    text: target.path,
    attr: { "data-href": target.path },
  });
  const explicitAlias = container.createEl("a", {
    cls: "internal-link",
    text: "Custom human prose",
    attr: { "data-href": target.path },
  });

  for (const pp of plugin._postProcessors) {
    pp(container, { sourcePath: env.mdFiles[1].path });
  }

  assert.equal(bareWiki.textContent, expectedTitle);
  assert.equal(unaliasedMd.textContent, expectedTitle);
  assert.equal(explicitAlias.textContent, "Custom human prose");

  plugin.onunload();
});

test("frontmatter inline-title edit mode updates frontmatter instead of renaming file", async () => {
  const env = createObsidianEnvironment({ noteCount: 20, folderCount: 2 });
  const plugin = await bootOurPlugin(env, {
    inlineTitleEditMode: "frontmatter",
  });

  const view = env.mdLeaves[0].view;
  const origPath = view.file.path;
  view.fileBeingRenamed = view.file;
  view.inlineTitleEl.setText("Edited Directly In Inline Title");
  await view.onInlineTitleBlur();
  env.flushAllMicrotasksAndTimers();

  assert.equal(view.file.path, origPath);
  assert.equal(
    env.metadataCache.getFileCache(view.file).frontmatter.title,
    "Edited Directly In Inline Title"
  );
  assert.equal(env.mdLeaves[0].tabHeaderInnerTitleEl.textContent, "Edited Directly In Inline Title");
  assert.equal(env.feView.fileItems[origPath].innerEl.textContent, "Edited Directly In Inline Title");

  plugin.onunload();
});

test("fallbackToH1 and dotted property keys resolve cleanly without exceptions", async () => {
  const env = createObsidianEnvironment({ noteCount: 20, folderCount: 2, titledRatio: 0 });
  env.metadataCache.getFileCache(env.mdFiles[0]).frontmatter = {
    meta: { display: "Nested Meta Title" },
  };
  const plugin = await bootOurPlugin(env, {
    propertyKeys: ["meta.display", "title"],
    fallbackToH1: true,
  });

  assert.equal(plugin.index.get(env.mdFiles[0]), "Nested Meta Title");
  assert.equal(plugin.index.get(env.mdFiles[1]), "Heading 1");

  plugin.onunload();
});
