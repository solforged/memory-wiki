import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DREAM_MARKER,
  DREAM_PRIMARY_REF,
  DREAM_REF_PREFIX,
  LOCAL_CONFIG_FILE,
  buildDreamContext,
  buildDreamPrompts,
  capture,
  concepts,
  dreamStatus,
  extractJsonObject,
  handleAgyHook,
  harvestTranscripts,
  inOffHoursWindow,
  init,
  invokeOmp,
  loadConfig,
  loadDreamState,
  readNow,
  renderLaunchAgentPlist,
  runDream,
  syncDefault,
  undoDream,
  verify,
  writeNow,
} from "../src/index.js";
import { NOW, concept, read, run, tempWiki, write } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/wiki.js", import.meta.url));

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const jsonl = (lines) => `${lines.map((obj) => JSON.stringify(obj)).join("\n")}\n`;

test("loadConfig parses dream defaults, overlays .memory-wiki.local.yml, and validates settings", (t) => {
  const { root, config } = tempWiki(t);
  assert.equal(config.dream.role, "standalone");
  assert.equal(config.dream.remote, "origin");
  assert.equal(config.dream.window, "02:00-06:00");
  assert.equal(config.dream.model, "openai-codex/gpt-6.1-terra");
  assert.equal(config.dream.thinking, "medium");
  assert.deepEqual(config.dream.slots, ["03:15", "05:00"]);

  write(
    root,
    LOCAL_CONFIG_FILE,
    `dream:\n  role: leaf\n  remote: forgejo\n  window: "01:30-05:30"\n  max_writes: 4\n  model: openai-codex/gpt-6.2-sol\n  thinking: high\n  exclude_paths: ["~/work"]\n`,
  );
  const overlaid = loadConfig(root);
  assert.equal(overlaid.dream.role, "leaf");
  assert.equal(overlaid.dream.remote, "forgejo");
  assert.equal(overlaid.dream.window, "01:30-05:30");
  assert.equal(overlaid.dream.maxWrites, 4);
  assert.equal(overlaid.dream.model, "openai-codex/gpt-6.2-sol");
  assert.equal(overlaid.dream.thinking, "high");
  assert.deepEqual(overlaid.dream.excludePaths, ["~/work"]);

  write(root, LOCAL_CONFIG_FILE, `dream:\n  role: invalid\n`);
  assert.throws(() => loadConfig(root), /dream\.role/);

  write(root, LOCAL_CONFIG_FILE, `dream:\n  primary: Sigil\n`);
  assert.equal(loadConfig(root, { MEMORY_WIKI_HOST: "sigil" }).dream.role, "primary");
  assert.equal(loadConfig(root, { MEMORY_WIKI_HOST: "hyperion" }).dream.role, "leaf");
  assert.equal(loadConfig(root, { MEMORY_WIKI_HOST: "aster" }).dream.primary, "sigil");

  write(root, LOCAL_CONFIG_FILE, `dream:\n  primary: sigil\n  role: standalone\n`);
  assert.equal(loadConfig(root, { MEMORY_WIKI_HOST: "hyperion" }).dream.role, "standalone");

  write(root, LOCAL_CONFIG_FILE, `dream:\n  window: "25:00-06:00"\n`);
  assert.throws(() => loadConfig(root), /dream\.window/);

  write(root, LOCAL_CONFIG_FILE, `dream:\n  slots: ["99:00"]\n`);
  assert.throws(() => loadConfig(root), /dream\.slots/);
});

test("inOffHoursWindow handles standard and midnight-wrapping local windows", () => {
  const at = (h, m) => new Date(2026, 10, 25, h, m, 0);
  assert.equal(inOffHoursWindow("02:00-06:00", at(2, 0)), true);
  assert.equal(inOffHoursWindow("02:00-06:00", at(5, 59)), true);
  assert.equal(inOffHoursWindow("02:00-06:00", at(6, 0)), false);
  assert.equal(inOffHoursWindow("23:00-05:00", at(23, 30)), true);
  assert.equal(inOffHoursWindow("23:00-05:00", at(12, 0)), false);
});

test("harvestTranscripts parses pi/omp/agy, follows active branch, deduplicates symlinks, and drops tainted or excluded sessions", (t) => {
  const { root, config } = tempWiki(
    t,
    {},
    { areas: { personal: { passphrase: ["true"] }, work: { passphrase: ["true"] } } },
  );
  config.dream.excludePaths = ["/Users/tester/secret-work"];

  const fakeHome = makeTempDir(t, "dream-home-");
  const piDir = path.join(fakeHome, "pi-sessions");
  const piAliasDir = path.join(fakeHome, "pi-sessions-link");
  fs.mkdirSync(path.join(piDir, "proj-a"), { recursive: true });
  fs.symlinkSync(piDir, piAliasDir);

  const ompDir = path.join(fakeHome, "omp-sessions");
  const agyDir = path.join(fakeHome, "agy-brain");
  const hookCache = makeTempDir(t, "dream-hook-cache-");
  fs.mkdirSync(path.join(ompDir, "proj-b"), { recursive: true });
  fs.mkdirSync(path.join(agyDir, "conv-1", ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(agyDir, "conv-excluded", ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(agyDir, "conv-self", ".system_generated", "logs"), { recursive: true });
  handleAgyHook(
    { hookEventName: "SessionStart", conversationId: "conv-1", cwd: "/Users/tester/src/tessera" },
    { root, config, cacheDir: hookCache },
  );
  handleAgyHook(
    { hookEventName: "SessionStart", conversationId: "conv-excluded", cwd: "/Users/tester/secret-work/app" },
    { root, config, cacheDir: hookCache },
  );

  const ts1 = "2026-11-21T10:00:00Z";
  const ts2 = "2026-11-21T10:01:00Z";
  const ts3 = "2026-11-21T10:02:00Z";

  fs.writeFileSync(
    path.join(piDir, "proj-a", "clean.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "pi-clean", timestamp: ts1, cwd: "/Users/tester/src/clio" },
      { type: "session_info", id: "n1", timestamp: ts1, name: "Clio Sendspin notes" },
      { type: "message", id: "u1", parentId: "", timestamp: ts1, message: { role: "user", content: [{ type: "text", text: "Explain how Sendspin syncs playback in clio." }] } },
      { type: "message", id: "a-old", parentId: "u1", timestamp: ts2, message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH_TEXT" }] } },
      { type: "message", id: "a-new", parentId: "u1", timestamp: ts2, message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN_THINKING" }, { type: "text", text: "Sendspin streams audio from Music Assistant." }] } },
      { type: "message", id: "tr1", parentId: "a-new", timestamp: ts3, message: { role: "toolResult", content: [{ type: "text", text: "RAW_TOOL_NOISE" }] } },
    ]),
  );
  fs.writeFileSync(
    path.join(piDir, "proj-a", "tainted.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "pi-tainted", timestamp: ts1, cwd: "/Users/tester/src/clio" },
      { type: "custom", customType: "memory-private", data: { tainted: true }, id: "c1", timestamp: ts1 },
      { type: "message", id: "u1", parentId: "c1", timestamp: ts2, message: { role: "user", content: [{ type: "text", text: "PRIVATE_SECRET_NEVER_HARVEST" }] } },
    ]),
  );
  fs.writeFileSync(
    path.join(ompDir, "proj-b", "excluded.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "omp-work", timestamp: ts1, cwd: "/Users/tester/secret-work/repo" },
      { type: "message", id: "u1", parentId: "", timestamp: ts2, message: { role: "user", content: [{ type: "text", text: "EXCLUDED_WORK_CONTENT" }] } },
    ]),
  );
  fs.writeFileSync(
    path.join(agyDir, "conv-1", ".system_generated", "logs", "transcript.jsonl"),
    jsonl([
      { type: "USER_INPUT", created_at: ts1, content: "<USER_REQUEST>\nSwitch Tessera tiles to use ULID keys.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>" },
      { type: "PLANNER_RESPONSE", created_at: ts2, tool_calls: [{ name: "run_command" }], content: "INTERMEDIATE_TOOL_STEP" },
      { type: "PLANNER_RESPONSE", created_at: ts3, content: "Updated Tessera tile IDs to ULIDs." },
    ]),
  );
  fs.writeFileSync(
    path.join(agyDir, "conv-excluded", ".system_generated", "logs", "transcript.jsonl"),
    jsonl([
      { type: "USER_INPUT", created_at: ts1, content: "<USER_REQUEST>\nEXCLUDED_AGY_CONTENT\n</USER_REQUEST>" },
    ]),
  );
  fs.writeFileSync(
    path.join(agyDir, "conv-self", ".system_generated", "logs", "transcript.jsonl"),
    jsonl([{ type: "USER_INPUT", created_at: ts1, content: `${DREAM_MARKER}\nConsolidate wiki.` }]),
  );

  // Set mtimes slightly before nowMs so a subsequent pass with lastRunAt = nowMs skips them in O(1).
  const fileMtime = new Date("2026-11-21T11:00:00Z");
  for (const rel of [
    path.join(piDir, "proj-a", "clean.jsonl"),
    path.join(piDir, "proj-a", "tainted.jsonl"),
    path.join(ompDir, "proj-b", "excluded.jsonl"),
    path.join(agyDir, "conv-1", ".system_generated", "logs", "transcript.jsonl"),
    path.join(agyDir, "conv-excluded", ".system_generated", "logs", "transcript.jsonl"),
    path.join(agyDir, "conv-self", ".system_generated", "logs", "transcript.jsonl"),
  ]) {
    fs.utimesSync(rel, fileMtime, fileMtime);
  }

  const nowMs = Date.parse("2026-11-21T12:00:00Z");
  const result = harvestTranscripts(
    root,
    config,
    {},
    { now: nowMs, home: fakeHome, hookCache, sourceDirs: { pi: [piDir, piAliasDir], omp: [ompDir], agy: [agyDir] } },
  );

  assert.equal(result.skippedTainted, 1);
  assert.equal(result.skippedExcluded, 2);
  assert.equal(result.sessions.length, 2, "clean pi (deduped) + agy");
  assert.match(result.digestText, /Sendspin streams audio/);
  assert.match(result.digestText, /cwd=\/Users\/tester\/src\/tessera/);
  assert.match(result.digestText, /Switch Tessera tiles to use ULID keys/);
  assert.doesNotMatch(result.digestText, /ABANDONED_BRANCH_TEXT|HIDDEN_THINKING|RAW_TOOL_NOISE|PRIVATE_SECRET|EXCLUDED_WORK|EXCLUDED_AGY_CONTENT|INTERMEDIATE_TOOL_STEP|ADDITIONAL_METADATA/);

  const second = harvestTranscripts(
    root,
    config,
    { lastRunAt: new Date(nowMs).toISOString() },
    { now: nowMs + 60_000, home: fakeHome, sourceDirs: { pi: [piDir, piAliasDir], omp: [ompDir], agy: [agyDir] } },
  );
  assert.equal(second.scannedFiles, 0);
  assert.equal(second.sessions.length, 0);
});

test("buildDreamContext detects local repo source drift and short-circuits quiet nights", (t) => {
  const reposDir = makeTempDir(t, "dream-repos-");
  const demoRepo = path.join(reposDir, "demo");
  fs.mkdirSync(demoRepo, { recursive: true });
  run("git", ["-C", demoRepo, "init", "--quiet"]);
  fs.writeFileSync(path.join(demoRepo, "README.md"), "# Demo\n\nOriginal behavior.\n");
  run("git", ["-C", demoRepo, "add", "README.md"]);
  run("git", ["-C", demoRepo, "commit", "--quiet", "-m", "initial"], {
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-11-10T10:00:00Z", GIT_COMMITTER_DATE: "2026-11-10T10:00:00Z" },
  });

  const { root, config } = tempWiki(t, {
    "index.md": '---\nokf_version: "0.3"\ntitle: Test\n---\n',
    "now.md": '---\nstale_after: "2026-12-10"\n---\n\n## Focus\n\n* Building demo.\n',
    "projects/demo.md": concept(
      `type: Project\ntitle: Demo\ndescription: Demo app.\nstatus: stable\ngenerated: { by: "pi/m", at: "2026-11-12T00:00:00Z" }\nsources:\n  - resource: demo/README.md`,
      "Links to [Helper](../entities/helper.md).\n",
    ),
    "entities/helper.md": concept(
      `type: Entity\ntitle: Helper\ndescription: Helper tool.\nstatus: stable`,
      "Used by [Demo](../projects/demo.md).\n",
    ),
    "entities/ada.md": concept("type: Entity\ntitle: Ada\ndescription: The user.\nx-memory-wiki-profile: true"),
  });
  config.dream.repoRoots = [reposDir];

  const emptyHarvest = { sessions: [], digestText: "", substantiveTurns: 0, totalUserTurns: 0 };
  const recentState = { lastHygieneAt: "2026-11-20T00:00:00Z" };

  const quiet = buildDreamContext(root, config, emptyHarvest, recentState, { now: NOW.getTime() });
  assert.equal(quiet.driftedSources.length, 0);
  assert.equal(quiet.hasActionableWork, false);
  // The profile is always pre-loaded, so the pass may fold what it learns about the user into its body.
  assert.deepEqual(quiet.preloaded.map(({ id, reason }) => [id, reason]), [["entities/ada", "profile"]]);
  assert.match(buildDreamPrompts(quiet, emptyHarvest, config).system, /entities\/ada \[PROFILE\] is the user's profile/);

  fs.writeFileSync(path.join(demoRepo, "README.md"), "# Demo\n\nUpdated architecture using Rust.\n");
  run("git", ["-C", demoRepo, "add", "README.md"]);
  run("git", ["-C", demoRepo, "commit", "--quiet", "-m", "switch demo to Rust"], {
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-11-20T10:00:00Z", GIT_COMMITTER_DATE: "2026-11-20T10:00:00Z" },
  });

  const drifted = buildDreamContext(root, config, emptyHarvest, recentState, { now: NOW.getTime() });
  assert.equal(drifted.driftedSources.length, 1);
  assert.match(drifted.driftedSources[0].excerpt, /Updated architecture using Rust/);
  assert.equal(drifted.hasActionableWork, true);
});

test("runDream enforces guards, dry-run, guardrails, direct stable demotion, now.md auto-write, and undoDream", async (t) => {
  const { root, config } = tempWiki(
    t,
    { "index.md": '---\nokf_version: "0.3"\ntitle: Dream Test\n---\n' },
    { git: true, areas: { work: { passphrase: ["true"] } } },
  );
  config.dream.repoRoots = [];
  config.dream.minTurns = 1;

  const stableEntry = capture(
    root,
    config,
    { by: "pi/m", type: "Entity", title: "Hyperion", description: "Old description of Hyperion." },
    { now: new Date("2026-11-20T10:00:00Z") },
  );
  verify(root, config, stableEntry.id, { now: new Date("2026-11-20T11:00:00Z") });
  capture(
    root,
    config,
    { by: "pi/m", type: "Concept", title: "Legacy Flow", description: "Old workflow." },
    { now: new Date("2026-11-20T10:00:00Z") },
  );

  const cacheDir = makeTempDir(t, "dream-cache-");
  const piDir = makeTempDir(t, "dream-pi-");
  fs.writeFileSync(
    path.join(piDir, "s1.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "s-1", timestamp: "2026-11-21T01:00:00Z", cwd: "/tmp/proj" },
      { type: "message", id: "u1", parentId: "", timestamp: "2026-11-21T01:00:00Z", message: { role: "user", content: [{ type: "text", text: "We replaced Legacy Flow with Dream Loop on Hyperion." }] } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-21T01:01:00Z", message: { role: "assistant", content: [{ type: "text", text: "Recorded Dream Loop." }] } },
    ]),
  );

  const daytime = new Date(2026, 10, 21, 9, 30, 0);
  const night = new Date(2026, 10, 21, 3, 15, 0);

  assert.match(
    (await runDream(root, config, { now: daytime, cacheDir, sourceDirs: { pi: [piDir], omp: [], agy: [] }, checkPower: () => ({ onAc: true, detail: "AC Power" }) })).reason,
    /outside off-hours window/,
  );
  assert.match(
    (await runDream(root, config, { now: night, cacheDir, sourceDirs: { pi: [piDir], omp: [], agy: [] }, checkPower: () => ({ onAc: false, detail: "Battery Power" }) })).reason,
    /Battery Power/,
  );

  const mockInvoke = async () =>
    `\`\`\`json\n${JSON.stringify({
      summary: "Added Dream Loop, updated Hyperion, deprecated Legacy Flow, and initialized now.md.",
      creates: [
        { type: "Concept", title: "Dream Loop", description: "Nightly consolidation pass.", tags: ["memory-wiki"], sources: ["session:pi/s-1"], body: "Runs on [Hyperion](../entities/hyperion.md)." },
        { type: "Concept", title: "Leaked Secret", description: "Blocked.", body: "Use op://Private/secret/token here." },
        { type: "Concept", title: "Broken Target", description: "Blocked.", body: "Points to [Nothing](../concepts/does-not-exist.md)." },
        { type: "Concept", title: "Private Leak", description: "Blocked.", body: "See [Work Secret](../work/secret.md)." },
      ],
      updates: [{ id: "entities/hyperion", reason: "Updated host role.", description: "Main MacBook running Dream Loop.", body: "- Runs [Dream Loop](../concepts/dream-loop.md)." }],
      deprecations: [{ id: "concepts/legacy-flow", superseded_by: "dream-loop.md", reason: "Replaced by Dream Loop." }],
      now: "## Stack\n\n* **Hyperion**: Main Mac.\n\n## Focus\n\n* Nightly dreaming.",
      notes: ["Verify Hyperion after reviewing."],
    })}\n\`\`\``;

  const commitsBefore = run("git", ["-C", root, "rev-list", "--count", "HEAD"]).trim();
  const dry = await runDream(root, config, { now: daytime, dryRun: true, cacheDir, sourceDirs: { pi: [piDir], omp: [], agy: [] }, invokeModel: mockInvoke });
  assert.equal(dry.status, "dry-run");
  assert.equal(dry.applied.length, 4);
  assert.equal(dry.rejected.length, 3);
  assert.equal(run("git", ["-C", root, "rev-list", "--count", "HEAD"]).trim(), commitsBefore);
  assert.equal(loadDreamState(cacheDir).lastRunAt, null);

  const live = await runDream(root, config, {
    now: night,
    cacheDir,
    sourceDirs: { pi: [piDir], omp: [], agy: [] },
    checkPower: () => ({ onAc: true, detail: "AC Power" }),
    invokeModel: mockInvoke,
  });
  assert.equal(live.status, "completed");
  assert.equal(live.commits.length, 4);
  assert.equal(live.lintErrors.length, 0);

  const hyperion = concepts(root, config).find((c) => c.id === "entities/hyperion");
  assert.equal(hyperion.status.status, "draft");
  assert.match(read(root, "entities/hyperion.md"), /verified:\n {2}- \{ by: "human:tester"/);
  assert.equal(concepts(root, config).find((c) => c.id === "concepts/legacy-flow").status.status, "deprecated");
  assert.match(readNow(root, config, { now: night.getTime() })[0].text, /Nightly dreaming/);

  const cooled = await runDream(root, config, {
    now: new Date(2026, 10, 21, 5, 0, 0),
    cacheDir,
    sourceDirs: { pi: [piDir], omp: [], agy: [] },
    checkPower: () => ({ onAc: true, detail: "AC Power" }),
    invokeModel: mockInvoke,
  });
  assert.equal(cooled.status, "skipped");
  assert.match(cooled.reason, /cooldown/);

  assert.match(dreamStatus(root, config, { cacheDir }).lastDigest, /Dream Loop/);

  const undone = undoDream(root, config, { cacheDir });
  assert.equal(undone.reverted.length, 4);
  assert.equal(fs.existsSync(path.join(root, "concepts/dream-loop.md")), false);
  assert.equal(fs.existsSync(path.join(root, "now.md")), false);
  assert.equal(concepts(root, config).find((c) => c.id === "entities/hyperion").status.status, "stable");
  assert.throws(() => undoDream(root, config, { cacheDir }), /no dream run with commits to undo/);
});

test("now.md is preserved when fresh and auto-written when stale", async (t) => {
  const { root, config } = tempWiki(t, {}, { git: true });
  config.dream.repoRoots = [];
  const cacheDir = makeTempDir(t, "dream-now-cache-");
  writeNow(root, config, { text: "## Focus\n\n* Current focus.", staleAfter: "2026-12-01", now: NOW });

  const mockNow = async () =>
    JSON.stringify({ summary: "Try now", creates: [], updates: [], deprecations: [], now: "## Focus\n\n* Replaced." });

  const fresh = await runDream(root, config, { now: NOW, bypassGuards: true, force: true, cacheDir, sourceDirs: { pi: [], omp: [], agy: [] }, invokeModel: mockNow });
  assert.equal(fresh.applied.length, 0);
  assert.match(readNow(root, config, { now: NOW.getTime() })[0].text, /Current focus/);

  const afterStale = new Date("2026-12-05T03:15:00Z");
  const stale = await runDream(root, config, { now: afterStale, bypassGuards: true, cacheDir, sourceDirs: { pi: [], omp: [], agy: [] }, invokeModel: mockNow });
  assert.equal(stale.applied.length, 1);
  assert.match(readNow(root, config, { now: afterStale.getTime() })[0].text, /Replaced/);
});

test("renderLaunchAgentPlist, extractJsonObject, and CLI dream commands behave as expected", (t) => {
  const xml = renderLaunchAgentPlist({
    nodeBin: "/etc/profiles/per-user/ada/bin/node",
    wikiBin: "/Users/ada/src/memory-wiki/bin/wiki.js",
    slots: ["03:15", "05:00"],
    logPath: "/Users/ada/.cache/memory-wiki/dream/launchd.log",
    pathEnv: "/usr/local/bin:/usr/bin:/bin",
    wikiHome: null,
  });
  assert.match(xml, /<string>io\.sowilo\.memory-wiki\.dream<\/string>/);
  assert.match(xml, /<array>\s*<string>\/Users\/ada\/src\/memory-wiki\/libexec\/io\.sowilo\.memory-wiki\.dream<\/string>\s*<string>\/etc\/profiles\/per-user\/ada\/bin\/node<\/string>/);
  fs.accessSync(path.join(path.dirname(BIN), "..", "libexec", "io.sowilo.memory-wiki.dream"), fs.constants.X_OK);
  assert.match(xml, /<key>MEMORY_WIKI_DEFAULT_ONLY<\/key>\s*<string>1<\/string>/);
  assert.deepEqual(extractJsonObject('```json\n{"summary":"ok"}\n```'), { summary: "ok" });
  assert.deepEqual(
    extractJsonObject('{"summary":"ok","body":"```sh\\necho hi\\n```"}'),
    { summary: "ok", body: "```sh\necho hi\n```" },
  );
  assert.deepEqual(
    extractJsonObject('```json\n{"summary":"ok","body":"```sh\\necho hi\\n```"}\n```'),
    { summary: "ok", body: "```sh\necho hi\n```" },
  );

  const { root } = tempWiki(t, {}, { git: true, areas: { work: { passphrase: ["true"] } } });
  const cacheHome = makeTempDir(t, "dream-cli-cache-");
  const cli = (args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, MEMORY_WIKI_HOME: root, XDG_CACHE_HOME: cacheHome },
    });

  const statusRes = cli(["dream", "status", "--json"]);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  assert.equal(JSON.parse(statusRes.stdout).config.window, "02:00-06:00");

  const privateRefused = cli(["dream", "--area", "work"]);
  assert.equal(privateRefused.status, 2);
  assert.match(privateRefused.stderr, /default space only/);

  const leafXml = renderLaunchAgentPlist({
    nodeBin: "/etc/profiles/per-user/ada/bin/node",
    wikiBin: "/Users/ada/src/memory-wiki/bin/wiki.js",
    role: "leaf",
    leafInterval: 1800,
    logPath: "/Users/ada/.cache/memory-wiki/dream/launchd.log",
    pathEnv: "/usr/local/bin:/usr/bin:/bin",
    wikiHome: null,
  });
  assert.match(leafXml, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/);
  assert.doesNotMatch(leafXml, /StartCalendarInterval/);
  assert.match(leafXml, /<key>GIT_TERMINAL_PROMPT<\/key>\s*<string>0<\/string>/);
});

test("harvestTranscripts parses Claude Code sessions, follows active branch, redacts secrets, and skips subagents/tainted", (t) => {
  const { root, config } = tempWiki(
    t,
    {},
    { areas: { personal: { passphrase: ["true"] }, work: { passphrase: ["true"] } } },
  );
  const fakeHome = makeTempDir(t, "dream-claude-home-");
  const claudeDir = path.join(fakeHome, "claude-projects");
  fs.mkdirSync(path.join(claudeDir, "-Users-tester-src-clio", "sess-1", "subagents"), { recursive: true });

  const ts1 = "2026-11-21T10:00:00Z";
  const ts2 = "2026-11-21T10:01:00Z";
  const ts3 = "2026-11-21T10:02:00Z";
  const ts4 = "2026-11-21T10:03:00Z";

  const cleanFile = path.join(claudeDir, "-Users-tester-src-clio", "sess-1.jsonl");
  fs.writeFileSync(
    cleanFile,
    jsonl([
      { type: "summary", summary: "Clio Forgejo hub", sessionId: "claude-clean-1" },
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        isSidechain: false,
        cwd: "/Users/tester/src/clio",
        sessionId: "claude-clean-1",
        timestamp: ts1,
        message: {
          role: "user",
          content: "<system-reminder>HIDDEN_REMINDER</system-reminder>\nMove clio sync to tailnet Forgejo with token sk-proj-abcdefghijklmnopqrstuvwxyz1234.",
        },
      },
      {
        type: "assistant",
        uuid: "a-old",
        parentUuid: "u1",
        isSidechain: false,
        timestamp: ts2,
        message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_CLAUDE_BRANCH" }] },
      },
      {
        type: "assistant",
        uuid: "a-tool",
        parentUuid: "u1",
        isSidechain: false,
        timestamp: ts2,
        message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN_THINK" }, { type: "tool_use", name: "Bash" }] },
      },
      {
        type: "user",
        uuid: "u-toolres",
        parentUuid: "a-tool",
        isSidechain: false,
        timestamp: ts3,
        message: { role: "user", content: [{ type: "tool_result", content: "RAW_TOOL_RESULT" }] },
      },
      {
        type: "assistant",
        uuid: "a-final",
        parentUuid: "u-toolres",
        isSidechain: false,
        timestamp: ts4,
        message: { role: "assistant", content: [{ type: "text", text: "Configured Forgejo remote for clio." }] },
      },
      {
        type: "user",
        uuid: "u-side",
        parentUuid: "a-final",
        isSidechain: true,
        timestamp: ts4,
        message: { role: "user", content: "SIDECHAIN_NOISE" },
      },
      {
        type: "assistant",
        uuid: "a-err",
        parentUuid: "a-final",
        isSidechain: false,
        isApiErrorMessage: true,
        timestamp: ts4,
        message: { role: "assistant", content: [{ type: "text", text: "API_ERROR_NOISE" }] },
      },
    ]),
  );

  const taintedFile = path.join(claudeDir, "-Users-tester-src-clio", "sess-tainted.jsonl");
  fs.writeFileSync(
    taintedFile,
    jsonl([
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        isSidechain: false,
        cwd: "/Users/tester/src/clio",
        sessionId: "claude-tainted",
        timestamp: ts1,
        message: { role: "user", content: `Inspect ${root}/work/secret.md please.` },
      },
    ]),
  );

  // Deeper subagents/*.jsonl must be ignored.
  const subagentFile = path.join(claudeDir, "-Users-tester-src-clio", "sess-1", "subagents", "sub.jsonl");
  fs.writeFileSync(
    subagentFile,
    jsonl([
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        isSidechain: false,
        cwd: "/Users/tester/src/clio",
        sessionId: "sub-1",
        timestamp: ts1,
        message: { role: "user", content: "SUBAGENT_SHOULD_NOT_APPEAR" },
      },
    ]),
  );

  const mtime = new Date("2026-11-21T11:00:00Z");
  for (const f of [cleanFile, taintedFile, subagentFile]) fs.utimesSync(f, mtime, mtime);

  const res = harvestTranscripts(
    root,
    config,
    {},
    { now: Date.parse("2026-11-21T12:00:00Z"), home: fakeHome, sourceDirs: { claude: [claudeDir] } },
  );

  assert.equal(res.sessions.length, 1);
  assert.equal(res.skippedTainted, 1);
  assert.match(res.digestText, /Move clio sync to tailnet Forgejo with token \[redacted\]/);
  assert.match(res.digestText, /Configured Forgejo remote for clio/);
  assert.doesNotMatch(
    res.digestText,
    /sk-proj-|HIDDEN_REMINDER|ABANDONED_CLAUDE_BRANCH|HIDDEN_THINK|RAW_TOOL_RESULT|SIDECHAIN_NOISE|API_ERROR_NOISE|SUBAGENT_SHOULD_NOT_APPEAR/,
  );
});

test("harvestTranscripts reads Hermes sessions a person held, each message once, including turns still in the WAL", (t) => {
  const { root, config } = tempWiki(t, {}, { areas: { work: { passphrase: ["true"] } } });
  const hermesHome = path.join(makeTempDir(t, "dream-hermes-home-"), ".hermes");
  fs.mkdirSync(path.join(hermesHome, "profiles", "research"), { recursive: true });
  // The state.db columns the harvester reads; each writer stays open, as a running Hermes does.
  const open = (file) => {
    const db = new DatabaseSync(file);
    t.after(() => db.close());
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, chat_type TEXT, cwd TEXT, title TEXT,
        hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0,
        _compressed_summary INTEGER NOT NULL DEFAULT 0, display_kind TEXT, message_uid TEXT);`);
    const session = db.prepare("INSERT INTO sessions (id, source, chat_type, cwd, title, hidden) VALUES (?, ?, ?, ?, ?, ?)");
    const message = db.prepare(
      "INSERT INTO messages (session_id, role, content, timestamp, active, compacted, _compressed_summary, display_kind, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    return {
      session: (id, source, { chatType = null, cwd = null, title = null, hidden = 0 } = {}) =>
        session.run(id, source, chatType, cwd, title, hidden),
      message: (sessionId, role, content, iso, { active = 1, compacted = 0, summary = 0, kind = null, uid = null } = {}) =>
        message.run(sessionId, role, content, Date.parse(iso) / 1000, active, compacted, summary, kind, uid),
    };
  };

  const main = open(path.join(hermesHome, "state.db"));
  main.session("cli-1", "cli", { cwd: "/Users/tester/src/xi", title: "Xi sandbox" });
  main.message("cli-1", "user", "OLD_TURN", "2026-11-01T10:00:00Z");
  main.message(
    "cli-1",
    "user",
    "[Sat 2026-11-21 10:00:00 PST] Sandbox xi with Bubblewrap.<memory-context>RECALLED_WIKI</memory-context>",
    "2026-11-21T10:00:00Z",
    { uid: "u1" },
  );
  main.message("cli-1", "assistant", "", "2026-11-21T10:00:30Z");
  main.message("cli-1", "assistant", "Planned the bwrap profile.", "2026-11-21T10:01:00Z", { active: 0, compacted: 1 });
  main.message("cli-1", "assistant", "REWOUND_TURN", "2026-11-21T10:02:00Z", { active: 0 });
  main.message("cli-1", "user", "COMPRESSION_SUMMARY", "2026-11-21T10:03:00Z", { summary: 1 });
  main.message("cli-1", "user", "[System: Your previous response was truncated RUNTIME_NUDGE", "2026-11-21T10:04:00Z");
  main.message("cli-1", "assistant", "MODEL_SWITCH_NOTICE", "2026-11-21T10:05:00Z", { kind: "model_switch" });
  // A compressed continuation carries a copy of the earlier ask under the same uid.
  main.session("cli-2", "cli", { cwd: "/Users/tester/src/xi", title: "Xi sandbox" });
  main.message("cli-2", "user", "[Sat 2026-11-21 10:00:00 PST] Sandbox xi with Bubblewrap.", "2026-11-21T10:00:00Z", { uid: "u1" });
  main.message("cli-2", "user", "Keep the worktree isolated.", "2026-11-21T10:06:00Z", { uid: "u2" });
  main.session("tg-dm", "telegram", { chatType: "dm" });
  main.message("tg-dm", "user", "Remind me about Glossa.", "2026-11-21T10:07:00Z");
  for (const [id, source, options, text] of [
    ["sub-1", "subagent", {}, "SUBAGENT_TURN"],
    ["cron-1", "cron", {}, "CRON_TURN"],
    ["tg-group", "telegram", { chatType: "group" }, "GROUP_CHAT_TURN"],
    ["hidden-1", "cli", { hidden: 1 }, "HIDDEN_SESSION_TURN"],
    ["private-1", "cli", { cwd: `${root}/work` }, "PRIVATE_CWD_TURN"],
  ]) {
    main.session(id, source, options);
    main.message(id, "user", text, "2026-11-21T10:08:00Z");
  }
  const research = open(path.join(hermesHome, "profiles", "research", "state.db"));
  research.session("research-1", "cli");
  research.message("research-1", "user", "Survey OKF readers.", "2026-11-21T10:09:00Z");

  // Nothing has been checkpointed: state.db itself looks untouched since the last run, its WAL does not.
  const stale = new Date("2026-11-10T00:00:00Z");
  const fresh = new Date("2026-11-21T11:00:00Z");
  for (const dir of [hermesHome, path.join(hermesHome, "profiles", "research")]) {
    fs.utimesSync(path.join(dir, "state.db"), stale, stale);
    fs.utimesSync(path.join(dir, "state.db-wal"), fresh, fresh);
  }

  const res = harvestTranscripts(
    root,
    config,
    {},
    { now: Date.parse("2026-11-21T12:00:00Z"), home: hermesHome, sourceDirs: { hermes: [hermesHome] } },
  );

  assert.deepEqual(res.sessions.map((s) => `${s.source}/${s.sessionId}`).sort(), [
    "hermes/cli-1",
    "hermes/cli-2",
    "hermes/research-1",
    "hermes/tg-dm",
  ]);
  assert.equal(res.skippedExcluded, 1);
  assert.equal(res.digestText.match(/USER \[2026-11-21 10:00Z\]: Sandbox xi with Bubblewrap\.\n/g)?.length, 1);
  for (const text of ["Planned the bwrap profile.", "Keep the worktree isolated.", "Remind me about Glossa.", "Survey OKF readers."]) {
    assert.ok(res.digestText.includes(text), text);
  }
  assert.doesNotMatch(
    res.digestText,
    /OLD_TURN|RECALLED_WIKI|REWOUND_TURN|COMPRESSION_SUMMARY|RUNTIME_NUDGE|MODEL_SWITCH_NOTICE|SUBAGENT_TURN|CRON_TURN|GROUP_CHAT_TURN|HIDDEN_SESSION_TURN|PRIVATE_CWD_TURN|\[Sat /,
  );
});

test("invokeOmp passes headless tool-free flags, stdin prompt, and default-only env to omp", async (t) => {
  const binDir = makeTempDir(t, "dream-fake-omp-");
  const argsFile = path.join(binDir, "args.json");
  const shim = path.join(binDir, "omp");
  fs.writeFileSync(
    shim,
    `#!${process.execPath}
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  stdin,
  defaultOnly: process.env.MEMORY_WIKI_DEFAULT_ONLY,
}));
process.stderr.write("Working...\\n");
process.stdout.write(JSON.stringify({ summary: "ok", creates: [], updates: [], deprecations: [], now: null }));
`,
    { mode: 0o755 },
  );

  const out = await invokeOmp(
    { model: "openai-codex/gpt-6.1-terra", thinking: "medium" },
    { system: "SYS_PROMPT", user: "USER_PROMPT" },
    { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } },
  );
  assert.deepEqual(JSON.parse(out).summary, "ok");

  const recorded = JSON.parse(fs.readFileSync(argsFile, "utf8"));
  assert.equal(recorded.stdin, "USER_PROMPT");
  assert.equal(recorded.defaultOnly, "1");
  for (const flag of [
    "--print",
    "--no-session",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-rules",
    "--no-context-files",
    "--no-title",
    "--model",
    "openai-codex/gpt-6.1-terra",
    "--system-prompt",
    "SYS_PROMPT",
    "--thinking",
    "medium",
  ]) {
    assert.ok(recorded.argv.includes(flag), `missing omp flag: ${flag}`);
  }
});

test("fleet dreaming: leaf pushes orphan digest ref without touching main, primary merges and watermarks per host", async (t) => {
  const remoteDir = makeTempDir(t, "dream-fleet-remote-");
  run("git", ["init", "--bare", "--quiet", "--initial-branch=main", remoteDir]);

  const makeHost = (name) => {
    const dir = makeTempDir(t, `dream-host-${name}-`);
    const root = path.join(dir, "wiki");
    const cacheDir = path.join(dir, "dream-cache");
    const syncCacheDir = path.join(dir, "sync-cache");
    const claudeDir = path.join(dir, "claude");
    const ompDir = path.join(dir, "omp");
    fs.mkdirSync(path.join(claudeDir, "proj"), { recursive: true });
    fs.mkdirSync(path.join(ompDir, "proj"), { recursive: true });
    return { dir, root, cacheDir, syncCacheDir, claudeDir, ompDir };
  };

  const leaf = makeHost("hyperion");
  init(leaf.root, { now: NOW });
  run("git", ["-C", leaf.root, "branch", "-M", "main"]);
  run("git", ["-C", leaf.root, "remote", "add", "origin", remoteDir]);
  const leafConfig = loadConfig(leaf.root);
  leafConfig.dream.role = "leaf";
  leafConfig.sync.host = "hyperion";
  leafConfig.dream.repoRoots = [];
  syncDefault(leaf.root, leafConfig, { cacheDir: leaf.syncCacheDir, now: NOW });

  const primary = makeHost("sigil");
  run("git", ["clone", "--quiet", remoteDir, primary.root]);
  const primaryConfig = loadConfig(primary.root);
  primaryConfig.dream.role = "primary";
  primaryConfig.sync.host = "sigil";
  primaryConfig.dream.repoRoots = [];
  primaryConfig.dream.minTurns = 1;

  // Add a live capture on hyperion and push it to main so primary must pull before dreaming.
  capture(
    leaf.root,
    leafConfig,
    { by: "omp/test", type: "Entity", title: "Forgejo", description: "Tailnet Git hub on codex." },
    { now: NOW },
  );
  syncDefault(leaf.root, leafConfig, { cacheDir: leaf.syncCacheDir, now: NOW });

  // Leave an uncommitted file on leaf to prove leaf digest push never touches working tree or HEAD.
  write(leaf.root, "untracked-note.tmp", "dirty");
  const leafHeadBefore = run("git", ["-C", leaf.root, "rev-parse", "HEAD"]).trim();

  const t1 = "2026-11-21T01:00:00Z";
  const t2 = "2026-11-21T01:05:00Z";
  const leafTranscript = path.join(leaf.claudeDir, "proj", "s1.jsonl");
  fs.writeFileSync(
    leafTranscript,
    jsonl([
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        isSidechain: false,
        cwd: "/Users/tester/src/memory-wiki",
        sessionId: "h-claude-1",
        timestamp: t1,
        message: { role: "user", content: "Hyperion switched wiki sync to Forgejo deploy keys." },
      },
      {
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        isSidechain: false,
        timestamp: t2,
        message: { role: "assistant", content: [{ type: "text", text: "Deploy key bypasses Secretive cleanly." }] },
      },
    ]),
  );

  // Leaf publishes immediately even during daytime and on battery (no AC/window guards).
  const daytime = new Date(2026, 10, 21, 14, 0, 0);
  const pub1 = await runDream(leaf.root, leafConfig, {
    now: daytime,
    cacheDir: leaf.cacheDir,
    sourceDirs: { claude: [leaf.claudeDir], omp: [leaf.ompDir] },
    checkPower: () => ({ onAc: false, detail: "Battery Power" }),
  });
  assert.equal(pub1.status, "published");
  assert.equal(pub1.pushed, true);
  assert.equal(pub1.ref, `${DREAM_REF_PREFIX}hyperion`);
  assert.equal(run("git", ["-C", leaf.root, "rev-parse", "HEAD"]).trim(), leafHeadBefore);
  assert.equal(run("git", ["-C", remoteDir, "for-each-ref", "--format=%(refname)", "refs/heads"]).trim(), "refs/heads/main");

  // Re-running leaf with no transcript changes is a zero-network noop.
  const pubNoop = await runDream(leaf.root, leafConfig, {
    now: new Date(daytime.getTime() + 60_000),
    cacheDir: leaf.cacheDir,
    sourceDirs: { claude: [leaf.claudeDir], omp: [leaf.ompDir] },
  });
  assert.equal(pubNoop.status, "noop");
  assert.equal(pubNoop.pushed, false);

  // Sigil has its own omp transcript too.
  fs.writeFileSync(
    path.join(primary.ompDir, "proj", "s2.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "s-omp-1", timestamp: t1, cwd: "/Users/tester/src/clio" },
      { type: "message", id: "u1", parentId: "", timestamp: t1, message: { role: "user", content: [{ type: "text", text: "Sigil runs as the primary nightly wiki dreamer." }] } },
    ]),
  );

  const seenPrompts = [];
  const night = new Date(2026, 10, 21, 3, 15, 0);
  const dream1 = await runDream(primary.root, primaryConfig, {
    now: night,
    cacheDir: primary.cacheDir,
    syncCacheDir: primary.syncCacheDir,
    sourceDirs: { omp: [primary.ompDir], claude: [primary.claudeDir] },
    checkPower: () => ({ onAc: true, detail: "AC Power" }),
    invokeModel: async (_opts, prompts) => {
      seenPrompts.push(prompts.user);
      return JSON.stringify({
        summary: "Recorded fleet dreaming from hyperion and sigil.",
        creates: [
          {
            type: "Concept",
            title: "Fleet Dreaming",
            description: "Single primary dreamer fed by leaf digests over Forgejo refs.",
            body: "Uses [Forgejo](../entities/forgejo.md) deploy keys.",
          },
        ],
        updates: [],
        deprecations: [],
        now: "## Stack\n\n* Fleet dreaming on sigil.\n",
      });
    },
  });

  assert.equal(dream1.status, "completed");
  assert.equal(dream1.pushed, true);
  assert.equal(dream1.postSyncError, null);
  assert.equal(
    run("git", ["-C", remoteDir, "for-each-ref", "--format=%(refname)", DREAM_PRIMARY_REF]).trim(),
    DREAM_PRIMARY_REF,
    "primary publishes its latest run summary to refs/dream/primary",
  );
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /hyperion:claude\/h-claude-1/);
  assert.match(seenPrompts[0], /Hyperion switched wiki sync to Forgejo deploy keys/);
  assert.match(seenPrompts[0], /sigil:omp\/s-omp-1/);
  assert.match(seenPrompts[0], /Sigil runs as the primary nightly wiki dreamer/);
  assert.equal(loadDreamState(primary.cacheDir).remoteWatermarks.hyperion, Date.parse(t2));

  // Leaf has no cached primary summary before pulling, and --pull fetches refs/dream/primary.
  assert.equal(dreamStatus(leaf.root, leafConfig, { cacheDir: leaf.cacheDir }).primaryRun, null);
  const pulledStatus = dreamStatus(leaf.root, leafConfig, { cacheDir: leaf.cacheDir, pull: true });
  assert.equal(pulledStatus.primaryRun.host, "sigil");
  assert.match(pulledStatus.primaryDigest, /concepts\/fleet-dreaming/);
  // Subsequent status reads from local cache without network.
  assert.match(dreamStatus(leaf.root, leafConfig, { cacheDir: leaf.cacheDir }).primaryDigest, /concepts\/fleet-dreaming/);

  // Verify primary pushed the new concept to remote main (leaf can pull it once clean).
  fs.rmSync(path.join(leaf.root, "untracked-note.tmp"));
  const syncedBack = syncDefault(leaf.root, leafConfig, { cacheDir: leaf.syncCacheDir, now: night });
  assert.equal(syncedBack.pulled, true);
  assert.ok(concepts(leaf.root, leafConfig).some((c) => c.id === "concepts/fleet-dreaming"));

  // Next night with no new turns on either host: primary sees hyperion watermark and exits noop (0 LLM calls).
  const night2 = new Date(2026, 10, 22, 3, 15, 0);
  const noop2 = await runDream(primary.root, primaryConfig, {
    now: night2,
    cacheDir: primary.cacheDir,
    syncCacheDir: primary.syncCacheDir,
    sourceDirs: { omp: [primary.ompDir], claude: [primary.claudeDir] },
    checkPower: () => ({ onAc: true, detail: "AC Power" }),
    invokeModel: async () => {
      throw new Error("should not invoke model when all leaf turns were already watermarked");
    },
  });
  assert.equal(noop2.status, "noop");

  // Append a new turn on hyperion, republish rolling digest, and verify primary sees ONLY the new turn.
  const t3 = "2026-11-22T18:00:00Z";
  fs.appendFileSync(
    leafTranscript,
    jsonl([
      {
        type: "user",
        uuid: "u2",
        parentUuid: "a1",
        isSidechain: false,
        cwd: "/Users/tester/src/memory-wiki",
        sessionId: "h-claude-1",
        timestamp: t3,
        message: { role: "user", content: "Added Aster as a second leaf host for wiki dreaming." },
      },
    ]),
  );
  const pub2 = await runDream(leaf.root, leafConfig, {
    now: new Date("2026-11-22T19:00:00Z"),
    cacheDir: leaf.cacheDir,
    sourceDirs: { claude: [leaf.claudeDir], omp: [leaf.ompDir] },
  });
  assert.equal(pub2.status, "published");

  const night3 = new Date(2026, 10, 23, 3, 15, 0);
  let prompt3 = "";
  const dream3 = await runDream(primary.root, primaryConfig, {
    now: night3,
    cacheDir: primary.cacheDir,
    syncCacheDir: primary.syncCacheDir,
    sourceDirs: { omp: [primary.ompDir], claude: [primary.claudeDir] },
    checkPower: () => ({ onAc: true, detail: "AC Power" }),
    invokeModel: async (_opts, prompts) => {
      prompt3 = prompts.user;
      return JSON.stringify({ summary: "Checked new hyperion turn.", creates: [], updates: [], deprecations: [], now: null });
    },
  });
  assert.equal(dream3.status, "completed");
  assert.match(prompt3, /Added Aster as a second leaf host/);
  assert.doesNotMatch(prompt3, /Hyperion switched wiki sync to Forgejo deploy keys/);
  assert.equal(loadDreamState(primary.cacheDir).remoteWatermarks.hyperion, Date.parse(t3));
});

test("dream blocks body replacement on non-preloaded concepts and rotates orphan preloads across runs", async (t) => {
  // Create 20 orphan entries with bodies so later ones are not preloaded (MAX_PRELOADS = 14, MAX_ORPHAN_PRELOADS = 4).
  const initial = { "index.md": '---\nokf_version: "0.3"\ntitle: Orphan Test\n---\n' };
  for (let i = 1; i <= 20; i++) {
    const pad = String(i).padStart(2, "0");
    initial[`concepts/item-${pad}.md`] = concept(
      `type: Concept\ntitle: Item ${pad}\ndescription: Entry ${pad}.`,
      `Original durable bullet for item ${pad}.\n`,
    );
  }
  const { root, config } = tempWiki(t, initial, { git: true });
  config.dream.repoRoots = [];

  const emptyHarvest = { sessions: [], digestText: "", substantiveTurns: 0, totalUserTurns: 0 };
  const ctxRun0 = buildDreamContext(root, config, emptyHarvest, { runs: [] }, { now: NOW.getTime(), force: true });
  const ctxRun1 = buildDreamContext(root, config, emptyHarvest, { runs: [{ id: "r1" }] }, { now: NOW.getTime(), force: true });
  assert.deepEqual(
    ctxRun0.preloaded.map((p) => p.id),
    ["concepts/item-01", "concepts/item-02", "concepts/item-03", "concepts/item-04"],
  );
  assert.deepEqual(
    ctxRun1.preloaded.map((p) => p.id),
    ["concepts/item-05", "concepts/item-06", "concepts/item-07", "concepts/item-08"],
    "orphan preloads rotate across runs",
  );

  const cacheDir = makeTempDir(t, "dream-body-guard-");
  const res = await runDream(root, config, {
    now: NOW,
    bypassGuards: true,
    force: true,
    cacheDir,
    sourceDirs: { pi: [], omp: [], claude: [], agy: [] },
    invokeModel: async () =>
      JSON.stringify({
        summary: "Test body guard.",
        creates: [],
        updates: [
          // item-20 is NOT preloaded -> body replacement blocked, metadata-only update allowed.
          { id: "concepts/item-20", reason: "Clobber attempt", body: "Wiped body." },
          { id: "concepts/item-19", reason: "Metadata-only", aliases: ["nineteen"] },
          // item-01 IS preloaded -> body replacement allowed.
          { id: "concepts/item-01", reason: "Preloaded update", body: "Updated preloaded body." },
        ],
        deprecations: [],
        now: null,
      }),
  });
  assert.equal(res.status, "completed");
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0].target, "concepts/item-20");
  assert.match(res.rejected[0].reason, /non-preloaded/);
  assert.match(read(root, "concepts/item-20.md"), /Original durable bullet for item 20/);
  assert.match(read(root, "concepts/item-19.md"), /x-memory-wiki-aliases: \[nineteen\]/);
  assert.match(read(root, "concepts/item-19.md"), /Original durable bullet for item 19/);
  assert.match(read(root, "concepts/item-01.md"), /Updated preloaded body/);
});
