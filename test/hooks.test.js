import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { handleAgyHook, handleClaudeHook, handleHermesHook, loadHookSession } from "../src/hooks.js";
import { NOW, concept, tempWiki, write } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/wiki.js", import.meta.url));

test("agy hooks inject now.md at SessionStart, recall once per turn with revision dedup, and guard PreToolUse", (t) => {
  const { root, config } = tempWiki(
    t,
    {
      "now.md": '---\nstale_after: "2026-11-20"\n---\n\n## Stack\n\n* **Hyperion**: Mac Studio.\n',
      "concepts/prr.md": concept(
        "type: Concept\ntitle: PRR\ndescription: Production readiness review.",
      ),
      "entities/hyperion.md": concept(
        "type: Entity\ntitle: Hyperion\ndescription: Main workstation.",
      ),
    },
    { areas: { work: { passphrase: ["true"] } } },
  );
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-wiki-hook-cache-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const opts = { root, config, cacheDir, now: NOW.getTime(), home: "/Users/ada" };

  // SessionStart injects now.md without date-flipping staleness wording and records cwd.
  const start = handleAgyHook(
    { hookEventName: "SessionStart", conversationId: "c1", cwd: "/Users/ada/src/clio" },
    opts,
  );
  const startText = start.injectSteps[0].systemMessage.systemMessage;
  assert.match(startText, /Hyperion.*Mac Studio/);
  assert.doesNotMatch(startText, /stale|refresh/);
  assert.equal(loadHookSession(cacheDir, "c1").cwd, "/Users/ada/src/clio");

  // PreInvocation ignores tool-loop follow-up steps (invocationNum > 0).
  assert.deepEqual(
    handleAgyHook(
      { hookEventName: "PreInvocation", conversationId: "c1", invocationNum: 1, lastUserInput: "PRR?" },
      opts,
    ),
    {},
  );

  // Initial model step (invocationNum === 0) recalls PRR with compact user_markdown, skips Hyperion, and dedupes.
  const first = handleAgyHook(
    {
      hookEventName: "PreInvocation",
      conversationId: "c1",
      invocationNum: 0,
      lastUserInput: "Run PRR on Hyperion",
    },
    opts,
  );
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /PRR.*Production readiness review/);
  assert.doesNotMatch(first.injectSteps[0].systemMessage.systemMessage, /Main workstation/);
  assert.equal(
    first.injectSteps[0].systemMessage.metadata.user_markdown,
    "*Wiki recall:* **PRR** (Concept)",
  );
  assert.deepEqual(
    handleAgyHook(
      { hookEventName: "PreInvocation", conversationId: "c1", invocationNum: 0, lastUserInput: "PRR again" },
      opts,
    ),
    {},
    "already recalled in this conversation",
  );

  // Hand-editing description changes revision, triggering a fresh recall.
  write(
    root,
    "concepts/prr.md",
    concept("type: Concept\ntitle: PRR\ndescription: Launch readiness gate."),
  );
  const refreshed = handleAgyHook(
    { hookEventName: "PreInvocation", conversationId: "c1", invocationNum: 0, lastUserInput: "PRR?" },
    opts,
  );
  assert.match(refreshed.injectSteps[0].systemMessage.systemMessage, /Launch readiness gate/);

  // PreToolUse blocks wiki verify and private areas, allows clean read-only wiki calls.
  assert.equal(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "wiki --json verify concepts/prr" } },
      },
      opts,
    ).decision,
    "deny",
  );
  assert.equal(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: { name: "read_file", args: { Path: `${root}/work/secret.md` } },
      },
      opts,
    ).decision,
    "deny",
  );
  assert.equal(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "wiki lookup PRR" } },
      },
      opts,
    ).decision,
    "allow",
  );
  assert.deepEqual(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "git status" } },
      },
      opts,
    ),
    { decision: "ask" },
  );
  // File edits mentioning CLI commands in body text are allowed, while private targets are denied.
  assert.deepEqual(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "edit_file",
          args: {
            Path: "/Users/ada/src/memory-wiki/README.md",
            Target: "old",
            Replacement: "Run wiki area sync work or wiki verify concepts/prr",
          },
        },
      },
      opts,
    ),
    { decision: "ask" },
  );
  assert.equal(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "edit_file",
          args: {
            Path: `${root}/work/concepts/secret.md`,
            Target: "old",
            Replacement: "new",
          },
        },
      },
      opts,
    ).decision,
    "deny",
  );
  // Multi-edit Edits arrays mentioning private paths or CLI commands on public files are allowed.
  assert.deepEqual(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "edit_file",
          args: {
            Path: "/Users/ada/src/dotfiles/README.md",
            Edits: [{ Target: "old", Replacement: `Block ${root}/.vaults and ${root}/.memory-wiki.local.yml` }],
          },
        },
      },
      opts,
    ),
    { decision: "ask" },
  );
  // Non-shell tools mentioning wiki verify/area commands in queries are not falsely blocked.
  assert.deepEqual(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "search_web",
          args: { query: "wiki verify memory-wiki area unlock work" },
        },
      },
      opts,
    ),
    { decision: "ask" },
  );
  assert.equal(
    handleAgyHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "write_file",
          args: {
            Path: `${root}/.memory-wiki.local.yml`,
            Content: "sync: {}",
          },
        },
      },
      opts,
    ).decision,
    "deny",
  );
});

test("claude hooks mirror guardrails, prompt recall, pass-through, and compaction reset", (t) => {
  const { root, config } = tempWiki(
    t,
    {
      "now.md": '---\nstale_after: "2026-12-01"\n---\n\n* Active focus.\n',
      "concepts/prr.md": concept("type: Concept\ntitle: PRR\ndescription: Launch gate."),
    },
    { areas: { work: { passphrase: ["true"] } } },
  );
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-wiki-claude-cache-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const opts = { root, config, cacheDir, now: NOW.getTime() };

  const recalled = handleClaudeHook(
    { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "Check PRR" },
    opts,
  );
  assert.match(recalled.hookSpecificOutput.additionalContext, /PRR.*Launch gate/);
  assert.deepEqual(
    handleClaudeHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "Check PRR again" },
      opts,
    ),
    {},
  );
  // Resume keeps prior recall dedup; compact and clear reset it so entries re-recall.
  handleClaudeHook({ hook_event_name: "SessionStart", session_id: "s1", source: "resume" }, opts);
  assert.deepEqual(
    handleClaudeHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "Check PRR after resume" },
      opts,
    ),
    {},
  );
  const compacted = handleClaudeHook(
    { hook_event_name: "SessionStart", session_id: "s1", source: "compact" },
    opts,
  );
  assert.match(compacted.hookSpecificOutput.additionalContext, /Active focus/);
  assert.match(
    handleClaudeHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "Check PRR after compact" },
      opts,
    ).hookSpecificOutput.additionalContext,
    /PRR.*Launch gate/,
  );

  assert.equal(
    handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "wiki lookup x --area default --area work" },
      },
      opts,
    ).hookSpecificOutput.permissionDecision,
    "deny",
  );
  assert.equal(
    handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "wiki search gate" },
      },
      opts,
    ).hookSpecificOutput.permissionDecision,
    "allow",
  );
  // Neutral tools return {} (pass-through) rather than forcing a permission prompt.
  assert.deepEqual(
    handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git status" },
      },
      opts,
    ),
    {},
  );
  // MultiEdit edits body and Grep pattern do not trip private-path or verify guards.
  assert.deepEqual(
    handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "MultiEdit",
        tool_input: {
          file_path: "/Users/ada/src/dotfiles/settings.json",
          edits: [{ old_string: "a", new_string: `${root}/work` }],
        },
      },
      opts,
    ),
    {},
  );
  assert.deepEqual(
    handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Grep",
        tool_input: { pattern: "wiki verify", path: "/Users/ada/src/memory-wiki" },
      },
      opts,
    ),
    {},
  );
  assert.equal(
    handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Grep",
        tool_input: { pattern: "secret", path: `${root}/work` },
      },
      opts,
    ).hookSpecificOutput.permissionDecision,
    "deny",
  );
});

test("hermes hooks put now.md, the profile pointer, and the tool names in the system prompt, recall once per session, and block private access", (t) => {
  const { root, config } = tempWiki(
    t,
    {
      "now.md": '---\nstale_after: "2026-12-01"\n---\n\n* Active focus.\n',
      "concepts/prr.md": concept("type: Concept\ntitle: PRR\ndescription: Launch gate."),
      "entities/ada.md": concept("type: Entity\ntitle: Ada\ndescription: The user.\nx-memory-wiki-profile: true"),
    },
    { areas: { work: { passphrase: ["true"] } } },
  );
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-wiki-hermes-cache-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const opts = { root, config, cacheDir, now: NOW.getTime() };

  const prompt = handleHermesHook({ event: "system_prompt" }, opts).context;
  assert.match(prompt, /Active focus/);
  assert.match(prompt, /profile is the memory-wiki entry `entities\/ada`: read it with the `wiki` tool/);

  const first = handleHermesHook({ event: "prefetch", session_id: "s1", prompt: "Check PRR" }, opts);
  assert.match(first.context, /PRR.*Launch gate/);
  assert.equal(first.count, 1);
  assert.deepEqual(handleHermesHook({ event: "prefetch", session_id: "s1", prompt: "PRR again" }, opts), {});
  // A compressed or new conversation arrives under a new session id and recalls afresh.
  assert.equal(handleHermesHook({ event: "prefetch", session_id: "s2", prompt: "PRR" }, opts).count, 1);

  const guard = (tool_name, args, cwd) =>
    handleHermesHook({ event: "pre_tool_call", tool_name, args, cwd }, opts);
  assert.equal(guard("terminal", { command: "wiki verify concepts/prr" }).action, "block");
  assert.equal(guard("terminal", { command: "wiki lookup x --area work" }).action, "block");
  assert.equal(guard("execute_code", { code: `open("${root}/work/notes.md").read()` }).action, "block");
  assert.equal(guard("read_file", { path: "notes.md" }, `${root}/work`).action, "block");
  assert.deepEqual(guard("terminal", { command: "git status" }), {});
  // Edit bodies and search patterns may mention the wiki without tripping the guard.
  assert.deepEqual(
    guard("patch", { path: "/Users/ada/src/dotfiles/notes.md", old_string: "a", new_string: `${root}/work` }),
    {},
  );
  assert.deepEqual(guard("search_files", { pattern: "wiki verify", path: "/Users/ada/src/memory-wiki" }), {});
});

test("CLI prints search snippets, supports tag-only search, status, context, and hook agy", (t) => {
  const { root } = tempWiki(
    t,
    {
      "now.md": '---\nstale_after: "2026-12-01"\n---\n\n* Active focus.\n',
      "concepts/sparse.md": concept(
        "type: Concept\ntitle: Sparse bundle\ndescription: Band-file image.\ntags: [macos, disk]",
        "Created using hdiutil create.\n",
      ),
    },
    { git: true },
  );
  const cli = (args, input = "", extraEnv = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      input,
      encoding: "utf8",
      env: { ...process.env, MEMORY_WIKI_HOME: root, ...extraEnv },
    });

  const searchRes = cli(["search", "hdiutil"]);
  assert.equal(searchRes.status, 0, searchRes.stderr);
  assert.match(searchRes.stdout, /> Created using hdiutil create\./);

  const tagOnly = cli(["search", "--tag", "macos", "--tag", "disk"]);
  assert.equal(tagOnly.status, 0, tagOnly.stderr);
  assert.match(tagOnly.stdout, /Sparse bundle/);

  const ctxRes = cli(["context"]);
  assert.equal(ctxRes.status, 0, ctxRes.stderr);
  const ctx = JSON.parse(ctxRes.stdout);
  assert.equal(ctx.concepts.length, 1);
  assert.equal(ctx.now[0].ref, "now.md");

  const hookRes = cli(
    ["hook", "agy"],
    JSON.stringify({ hookEventName: "SessionStart", conversationId: "cli-test" }),
  );
  assert.equal(hookRes.status, 0, hookRes.stderr);
  assert.match(JSON.parse(hookRes.stdout).injectSteps[0].systemMessage.systemMessage, /Active focus/);

  // Auto-infers --by from ANTIGRAVITY_AGENT when omitted and prints non-fatal capture warnings.
  const capRes = cli(
    [
      "capture",
      "--type",
      "Entity",
      "--title",
      "Rex",
      "--description",
      "Terminal multiplexer.",
      "--source",
      "/Users/ada/src/rex/README.md",
      "--body",
      "See [Missing](../entities/missing.md).",
    ],
    "",
    { ANTIGRAVITY_AGENT: "1" },
  );
  assert.equal(capRes.status, 0, capRes.stderr);
  assert.match(fs.readFileSync(path.join(root, "entities/rex.md"), "utf8"), /antigravity\/cli/);
  assert.match(capRes.stdout, /Warning: link "\.\.\/entities\/missing\.md" has no target/);
  assert.match(capRes.stdout, /Warning: source "\/Users\/ada\/src\/rex\/README\.md" starts with "\/"/);

  // Hosted-agent env enforces default-only and blocks verify/review even with MEMORY_WIKI_HUMAN_CONFIRMED=1.
  const privateBlocked = cli(["lookup", "x", "--area", "work"], "", { ANTIGRAVITY_AGENT: "1" });
  assert.equal(privateBlocked.status, 1);
  assert.match(privateBlocked.stderr, /MEMORY_WIKI_DEFAULT_ONLY/);

  const verifyBlocked = cli(["verify", "entities/rex"], "", {
    ANTIGRAVITY_AGENT: "1",
    MEMORY_WIKI_HUMAN_CONFIRMED: "1",
  });
  assert.equal(verifyBlocked.status, 1);
  assert.match(verifyBlocked.stderr, /cannot run inside an agent session/);

  const deprecateRes = cli(["deprecate", "entities/rex"], "", {
    CLAUDECODE: "1",
    MEMORY_WIKI_HUMAN_CONFIRMED: "1",
  });
  assert.equal(deprecateRes.status, 0, deprecateRes.stderr);
  assert.match(fs.readFileSync(path.join(root, "entities/rex.md"), "utf8"), /claude-code\/cli/);
});
