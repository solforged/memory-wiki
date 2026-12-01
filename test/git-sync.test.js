import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  capture,
  gitSyncStatus,
  init,
  lint,
  loadConfig,
  mergeLogMarkdown,
  renderSyncLaunchAgentPlist,
  syncDefault,
} from "../src/index.js";
import { NOW, read, run, write } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/wiki.js", import.meta.url));

function makeDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBareRemote(t) {
  const dir = makeDir(t, "memory-wiki-remote-");
  run("git", ["init", "--bare", "--quiet", "--initial-branch=main", dir]);
  return dir;
}

function initWikiWithRemote(t, remoteDir) {
  const dir = makeDir(t, "memory-wiki-node-");
  const root = path.join(dir, "wiki");
  init(root, { now: NOW });
  run("git", ["-C", root, "branch", "-M", "main"]);
  run("git", ["-C", root, "remote", "add", "origin", remoteDir]);
  return { root, config: loadConfig(root) };
}

function cloneWiki(t, remoteDir) {
  const dir = makeDir(t, "memory-wiki-clone-");
  const root = path.join(dir, "wiki");
  run("git", ["clone", "--quiet", remoteDir, root]);
  return { root, config: loadConfig(root) };
}

test("mergeLogMarkdown merges date sections descending without duplicating entries and rejects custom prose", () => {
  const ours = `# Update Log

## 2026-11-25

* **Creation**: Added [Alpha](concepts/alpha.md) as a draft Concept.
* **Initialization**: Created the wiki.
`;
  const theirs = `# Update Log

## 2026-11-26

* **Creation**: Added [Gamma](concepts/gamma.md) as a draft Concept.

## 2026-11-25

* **Creation**: Added [Beta](concepts/beta.md) as a draft Concept.
* **Initialization**: Created the wiki.
`;
  const merged = mergeLogMarkdown(ours, theirs);
  assert.equal(
    merged,
    `# Update Log

## 2026-11-26

* **Creation**: Added [Gamma](concepts/gamma.md) as a draft Concept.

## 2026-11-25

* **Creation**: Added [Alpha](concepts/alpha.md) as a draft Concept.
* **Initialization**: Created the wiki.
* **Creation**: Added [Beta](concepts/beta.md) as a draft Concept.
`,
  );

  assert.equal(mergeLogMarkdown("# Update Log\n\nSome freeform paragraph\n", theirs), null);
});

test("syncDefault bootstraps an empty remote, fast-forwards peers, and auto-reindexes mobile edits", (t) => {
  const remote = makeBareRemote(t);
  const cacheA = makeDir(t, "sync-cache-a-");
  const cacheB = makeDir(t, "sync-cache-b-");
  const macA = initWikiWithRemote(t, remote);

  capture(
    macA.root,
    macA.config,
    {
      by: "pi/test",
      type: "Concept",
      title: "Alpha",
      description: "First concept.",
      body: "Initial body.",
    },
    { now: NOW },
  );

  const first = syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });
  assert.equal(first.status, "ok");
  assert.equal(first.pushed, true);
  assert.equal(first.pulled, false);

  const again = syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });
  assert.equal(again.pushed, false);
  assert.equal(again.pulled, false);

  // Simulate an iOS Obsidian client editing a concept description without updating index.md.
  const phone = cloneWiki(t, remote);
  const edited = read(phone.root, "concepts/alpha.md").replace(
    "description: First concept.",
    "description: Updated from phone.",
  );
  write(phone.root, "concepts/alpha.md", edited);
  run("git", ["-C", phone.root, "add", "concepts/alpha.md"]);
  run("git", ["-C", phone.root, "commit", "--quiet", "-m", "mobile: tighten alpha description"]);
  run("git", ["-C", phone.root, "push", "--quiet", "origin", "main"]);

  const pulled = syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });
  assert.equal(pulled.status, "ok");
  assert.equal(pulled.pulled, true);
  assert.equal(pulled.mergeMode, "fast-forward");
  assert.equal(pulled.reindexed, true);
  assert.equal(pulled.pushed, true);
  assert.match(read(macA.root, "concepts/index.md"), /Updated from phone\./);

  const reindexSubject = run("git", ["-C", macA.root, "log", "-1", "--format=%s"]).trim();
  assert.equal(reindexSubject, "Rebuild the index");
  // Second Mac clones/pulls and sees the reindexed state cleanly.
  const macB = cloneWiki(t, remote);
  const statusB = gitSyncStatus(macB.root, { cacheDir: cacheB });
  assert.equal(statusB.ahead, 0);
  assert.equal(statusB.behind, 0);
  assert.equal(lint(macB.root, macB.config).filter((f) => f.level === "error").length, 0);
});

test("syncDefault auto-resolves divergent index.md and log.md conflicts across Macs", (t) => {
  const remote = makeBareRemote(t);
  const cacheA = makeDir(t, "sync-cache-div-a-");
  const cacheB = makeDir(t, "sync-cache-div-b-");
  const macA = initWikiWithRemote(t, remote);
  syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });

  const macB = cloneWiki(t, remote);

  // Both Macs capture different concepts on the same day while offline from each other.
  capture(
    macA.root,
    macA.config,
    { by: "pi/test", type: "Concept", title: "Alpha", description: "From Mac A." },
    { now: NOW },
  );
  capture(
    macB.root,
    macB.config,
    { by: "pi/test", type: "Concept", title: "Beta", description: "From Mac B." },
    { now: NOW },
  );

  assert.equal(syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW }).pushed, true);

  const merged = syncDefault(macB.root, macB.config, { cacheDir: cacheB, now: NOW });
  assert.equal(merged.status, "ok");
  assert.equal(merged.pulled, true);
  assert.equal(merged.mergeMode, "merge-auto");
  assert.equal(merged.pushed, true);
  const mergeSubject = run("git", ["-C", macB.root, "log", "-1", "--format=%s"]).trim();
  assert.equal(mergeSubject, "Merge wiki changes from origin");

  assert.match(read(macB.root, "index.md"), /2 documents/);
  assert.match(read(macB.root, "concepts/index.md"), /Alpha/);
  assert.match(read(macB.root, "concepts/index.md"), /Beta/);
  assert.match(read(macB.root, "log.md"), /Alpha/);
  assert.match(read(macB.root, "log.md"), /Beta/);
  assert.equal(lint(macB.root, macB.config).filter((f) => f.level === "error").length, 0);

  // Mac A fast-forwards cleanly to Mac B's merge commit.
  const caughtUp = syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });
  assert.equal(caughtUp.pulled, true);
  assert.equal(caughtUp.mergeMode, "fast-forward");
  assert.equal(caughtUp.pushed, false);
});

test("syncDefault skips dirty working trees and aborts cleanly on real concept merge conflicts", (t) => {
  const remote = makeBareRemote(t);
  const cacheA = makeDir(t, "sync-cache-conf-a-");
  const cacheB = makeDir(t, "sync-cache-conf-b-");
  const macA = initWikiWithRemote(t, remote);
  capture(
    macA.root,
    macA.config,
    { by: "pi/test", type: "Concept", title: "Shared", description: "Base.", body: "Line one." },
    { now: NOW },
  );
  syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });

  const macB = cloneWiki(t, remote);

  // Dirty working tree on Mac B skips cleanly without touching files.
  write(macB.root, "concepts/shared.md", `${read(macB.root, "concepts/shared.md")}\nUnsaved edit.`);
  const skipped = syncDefault(macB.root, macB.config, { cacheDir: cacheB, now: NOW });
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.reason, /uncommitted changes/);

  // Commit conflicting edits to the same concept on both sides.
  run("git", ["-C", macB.root, "checkout", "--", "concepts/shared.md"]);
  capture(
    macA.root,
    macA.config,
    { by: "pi/test", id: "concepts/shared", body: "Version from Mac A." },
    { now: NOW },
  );
  syncDefault(macA.root, macA.config, { cacheDir: cacheA, now: NOW });

  capture(
    macB.root,
    macB.config,
    { by: "pi/test", id: "concepts/shared", body: "Version from Mac B." },
    { now: NOW },
  );

  assert.throws(
    () => syncDefault(macB.root, macB.config, { cacheDir: cacheB, now: NOW }),
    /merge conflicts in .*concepts\/shared\.md.*merge aborted/i,
  );

  // Working tree must have no conflict markers and no in-progress merge.
  assert.equal(run("git", ["-C", macB.root, "status", "--porcelain"]).trim(), "");
  assert.doesNotMatch(read(macB.root, "concepts/shared.md"), /<<<<<<<|>>>>>>>/);

  const st = gitSyncStatus(macB.root, { cacheDir: cacheB });
  assert.equal(st.state.lastStatus, "conflict");
  assert.ok(st.state.conflicts.includes("concepts/shared.md"));
});

test("renderSyncLaunchAgentPlist, init .gitignore, and CLI sync commands behave as expected", (t) => {
  const xml = renderSyncLaunchAgentPlist({
    nodeBin: "/etc/profiles/per-user/ada/bin/node",
    wikiBin: "/Users/ada/src/memory-wiki/bin/wiki.js",
    root: "/Users/ada/.local/share/memory-wiki",
    remote: "origin",
    interval: 600,
    throttle: 15,
    logPath: "/Users/ada/.cache/memory-wiki/sync/launchd.log",
    pathEnv: "/usr/local/bin:/usr/bin:/bin",
    wikiHome: null,
  });
  assert.match(xml, /<string>io\.sowilo\.memory-wiki\.sync<\/string>/);
  assert.match(xml, /<array>\s*<string>\/Users\/ada\/src\/memory-wiki\/libexec\/io\.sowilo\.memory-wiki\.sync<\/string>\s*<string>\/etc\/profiles\/per-user\/ada\/bin\/node<\/string>/);
  fs.accessSync(path.join(path.dirname(BIN), "..", "libexec", "io.sowilo.memory-wiki.sync"), fs.constants.X_OK);
  assert.match(xml, /<key>WatchPaths<\/key>[\s\S]*\.git\/refs\/heads/);
  assert.match(xml, /<key>StartInterval<\/key>\s*<integer>600<\/integer>/);
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>15<\/integer>/);
  assert.match(xml, /<key>MEMORY_WIKI_DEFAULT_ONLY<\/key>\s*<string>1<\/string>/);
  assert.match(xml, /<key>GIT_TERMINAL_PROMPT<\/key>\s*<string>0<\/string>/);

  const remote = makeBareRemote(t);
  const { root } = initWikiWithRemote(t, remote);
  const ignore = read(root, ".gitignore");
  assert.match(ignore, /\/\.obsidian\/workspace-mobile\.json/);
  assert.match(ignore, /\/\.obsidian\/workspace\.json/);

  const cacheHome = makeDir(t, "sync-cli-cache-");
  const cli = (args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, MEMORY_WIKI_HOME: root, XDG_CACHE_HOME: cacheHome },
    });

  const synced = cli(["sync", "--json"]);
  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(JSON.parse(synced.stdout).pushed, true);

  const statusRes = cli(["sync", "status", "--json"]);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const info = JSON.parse(statusRes.stdout);
  assert.equal(info.branch, "main");
  assert.equal(info.ahead, 0);
  assert.equal(info.state.lastStatus, "ok");

  const privateRefused = cli(["sync", "--area", "work"]);
  assert.equal(privateRefused.status, 2);
  assert.match(privateRefused.stderr, /default space only/);
});
