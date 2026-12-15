// Lifecycle hook adapters for harnesses without a JavaScript extension API
// (Antigravity CLI / `agy`, Claude Code, and the Hermes Agent memory provider).
// All may run hosted models, so hooks read the default space only, block
// private-area access and `wiki verify`, inject `now.md` at session start, and
// perform deduplicated prompt recall once per user turn. `agy` and Claude Code
// also auto-allow clean read-only `wiki` commands.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { concepts, describe, findProfile, isMounted, readNow } from "./bundle.js";
import { loadConfig, wikiRoot } from "./config.js";
import { formatNowContext, formatRecall, formatRecallMarkdown, recall } from "./lookup.js";
import { isSafeReadOnlyWikiCommand, privateReference, runsVerify, toolGuardText } from "./policy.js";

const STATE_TTL_MS = 7 * 24 * 60 * 60_000;

export function hookCacheDir(env = process.env) {
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "memory-wiki", "hooks");
}

function hookSetup(options) {
  const env = options.env ?? process.env;
  const root = options.root ?? wikiRoot(env);
  const exists = fs.existsSync(root);
  return {
    env,
    root,
    exists,
    config:
      options.config ??
      (exists ? loadConfig(root) : { human: "human:user", areas: {}, localProviders: [], nowLimit: 2000 }),
    cacheDir: options.cacheDir ?? hookCacheDir(env),
    now: options.now ?? Date.now(),
  };
}

/** now.md and the profile pointer for a session's first context, default space only. */
function sessionContext(root, config, now, env, mode) {
  const pages = readNow(root, config, { areas: ["default"], now, env });
  const profile = findProfile(concepts(root, config, { areas: ["default"], env }))?.id;
  return formatNowContext(pages, { mode, profile });
}

function safeId(value) {
  return String(value || "default").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 96);
}

export function loadHookSession(cacheDir, id) {
  const file = path.join(cacheDir, `${safeId(id)}.json`);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      file,
      recalled: parsed?.recalled && typeof parsed.recalled === "object" ? parsed.recalled : {},
      cwd: typeof parsed?.cwd === "string" ? parsed.cwd : "",
    };
  } catch {
    return { file, recalled: {}, cwd: "" };
  }
}

function saveHookSession(cacheDir, file, state, now = Date.now()) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const payload = {
      recalled: state.recalled ?? {},
      ...(state.cwd ? { cwd: state.cwd } : {}),
      updatedAt: now,
    };
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, file);
    for (const entry of fs.readdirSync(cacheDir)) {
      const abs = path.join(cacheDir, entry);
      if (abs === file || entry.includes(".tmp-")) continue;
      try {
        if (now - fs.statSync(abs).mtimeMs > STATE_TTL_MS) fs.rmSync(abs, { force: true });
      } catch {
        // ignore races
      }
    }
  } catch {
    // hook cache is best-effort; never fail a turn over cache permissions
  }
}

function recordSessionCwd(cacheDir, sessionId, cwd, now) {
  if (!cwd?.trim()) return;
  const state = loadHookSession(cacheDir, sessionId);
  if (state.cwd === cwd) return;
  saveHookSession(cacheDir, state.file, { ...state, cwd }, now);
}

function clearRecalled(cacheDir, sessionId, now, cwd = "") {
  const state = loadHookSession(cacheDir, sessionId);
  saveHookSession(cacheDir, state.file, { recalled: {}, cwd: cwd || state.cwd }, now);
}

function recallForPrompt(root, config, prompt, sessionId, cacheDir, now, env, cwd = "") {
  if (!prompt?.trim() || !fs.existsSync(root)) return null;
  const nowPages = readNow(root, config, { areas: ["default"], now, env });
  const nowText = nowPages.map((page) => page.text).join("\n");
  const files = concepts(root, config, { areas: ["default"], env });
  const hits = recall(files, prompt, { nowText });
  if (hits.length === 0) return null;
  const state = loadHookSession(cacheDir, sessionId);
  const fresh = hits
    .map((entry) => describe(entry, now))
    .filter((info) => state.recalled[info.id] !== info.revision);
  if (fresh.length === 0) return null;
  for (const info of fresh) state.recalled[info.id] = info.revision;
  saveHookSession(cacheDir, state.file, { recalled: state.recalled, cwd: cwd || state.cwd }, now);
  return { text: formatRecall(fresh), markdown: formatRecallMarkdown(fresh), count: fresh.length };
}

function checkToolGuard(root, config, toolName, args, cwd, home) {
  const { text, checkCommands } = toolGuardText(toolName, args);
  if (checkCommands && runsVerify(text)) {
    return "Only the user verifies memory-wiki entries. Give them the id to run: wiki verify <id>";
  }
  if (!fs.existsSync(root)) return null;
  const areas = Object.keys(config.areas);
  const mounted = areas.filter((name) => isMounted(root, name));
  const ref = privateReference(text, { root, areas, mounted, cwd, home, checkCommands });
  if (!ref) return null;
  return `Private memory-wiki areas are restricted to local models, so this hosted session cannot access ${ref}.`;
}

/**
 * Antigravity CLI (`agy`) hook handler (`SessionStart`, `PreInvocation`, `PreToolUse`).
 * @param {Record<string, any>} payload parsed stdin JSON
 * @param {{ root?: string, config?: import("./config.js").Config, env?: NodeJS.ProcessEnv, cacheDir?: string, now?: number, home?: string }} [options]
 */
export function handleAgyHook(payload, options = {}) {
  const { env, root, exists, config, cacheDir, now } = hookSetup(options);
  const event = payload?.hookEventName ?? "";
  const sessionCwd =
    (typeof payload?.cwd === "string" && payload.cwd.trim()) ||
    (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" ? payload.workspacePaths[0].trim() : "") ||
    "";

  if (event === "SessionStart") {
    if (payload?.conversationId && sessionCwd) {
      recordSessionCwd(cacheDir, payload.conversationId, sessionCwd, now);
    }
    if (!exists) return {};
    const text = sessionContext(root, config, now, env, "cli");
    if (!text) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  }

  if (event === "PreInvocation") {
    // PreInvocation invocationNum is 0-indexed per user turn; recall once before the first model call.
    if (payload?.invocationNum !== 0) return {};
    const sessionId = payload?.conversationId || "agy";
    if (payload?.conversationId && sessionCwd) {
      recordSessionCwd(cacheDir, sessionId, sessionCwd, now);
    }
    const recalled = recallForPrompt(
      root,
      config,
      payload?.lastUserInput,
      sessionId,
      cacheDir,
      now,
      env,
      sessionCwd,
    );
    if (!recalled) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: recalled.text,
            metadata: { user_markdown: recalled.markdown },
          },
        },
      ],
    };
  }

  if (event === "PreToolUse") {
    const toolName = payload?.toolCall?.name ?? "";
    const args = payload?.toolCall?.args ?? {};
    const cwd = payload?.cwd || process.cwd();
    const denied = checkToolGuard(root, config, toolName, args, cwd, options.home);
    if (denied) return { decision: "deny", reason: denied };
    if (toolName === "run_command" && isSafeReadOnlyWikiCommand(args?.CommandLine)) {
      return { decision: "allow", reason: "Read-only default-space memory-wiki lookup" };
    }
    return { decision: "ask" };
  }

  return {};
}

/**
 * Claude Code hook handler (`SessionStart`, `UserPromptSubmit`, `PreToolUse`).
 * @param {Record<string, any>} payload parsed stdin JSON
 * @param {{ root?: string, config?: import("./config.js").Config, env?: NodeJS.ProcessEnv, cacheDir?: string, now?: number, home?: string }} [options]
 */
export function handleClaudeHook(payload, options = {}) {
  const { env, root, exists, config, cacheDir, now } = hookSetup(options);
  const event = payload?.hook_event_name ?? "";

  if (event === "SessionStart") {
    const sessionId = payload?.session_id || "claude";
    if (payload?.source === "compact" || payload?.source === "clear") {
      clearRecalled(cacheDir, sessionId, now, payload?.cwd || "");
    }
    if (!exists) return {};
    const text = sessionContext(root, config, now, env, "cli");
    if (!text) return {};
    return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } };
  }

  if (event === "UserPromptSubmit") {
    const recalled = recallForPrompt(
      root,
      config,
      payload?.prompt,
      payload?.session_id || "claude",
      cacheDir,
      now,
      env,
      payload?.cwd || "",
    );
    if (!recalled) return {};
    return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: recalled.text } };
  }

  if (event === "PreToolUse") {
    const toolName = payload?.tool_name ?? "";
    const input = payload?.tool_input ?? {};
    const cwd = payload?.cwd || process.cwd();
    const denied = checkToolGuard(root, config, toolName, input, cwd, options.home);
    if (denied) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: denied,
        },
      };
    }
    if (toolName === "Bash" && isSafeReadOnlyWikiCommand(input?.command)) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "Read-only default-space memory-wiki lookup",
        },
      };
    }
    // Empty object defers to Claude Code's normal permission and sandbox rules.
    return {};
  }

  return {};
}

/**
 * Hermes Agent memory-provider hook handler (`hermes/__init__.py`). Events:
 * `system_prompt` -> `{ context }` (now.md, naming the provider's `wiki` and
 * `wiki_capture` tools); `prefetch` with `prompt` and `session_id` ->
 * `{ context, count }` for entries not yet recalled in that session;
 * `pre_tool_call` with `tool_name`, `args`, and `cwd` -> a Hermes
 * `{ action: "block", message }` directive. Anything else returns `{}`.
 * @param {Record<string, any>} payload parsed stdin JSON
 * @param {{ root?: string, config?: import("./config.js").Config, env?: NodeJS.ProcessEnv, cacheDir?: string, now?: number, home?: string }} [options]
 */
export function handleHermesHook(payload, options = {}) {
  const { env, root, exists, config, cacheDir, now } = hookSetup(options);
  const event = payload?.event ?? "";

  if (event === "system_prompt") {
    if (!exists) return {};
    const text = sessionContext(root, config, now, env, "tools");
    return text ? { context: text } : {};
  }

  if (event === "prefetch") {
    // Hermes gives compressed, branched, and new conversations a new session id, so they recall afresh.
    const recalled = recallForPrompt(
      root,
      config,
      payload?.prompt,
      `hermes-${payload?.session_id || "default"}`,
      cacheDir,
      now,
      env,
    );
    return recalled ? { context: recalled.text, count: recalled.count } : {};
  }

  if (event === "pre_tool_call") {
    const denied = checkToolGuard(
      root,
      config,
      payload?.tool_name ?? "",
      payload?.args ?? {},
      payload?.cwd || process.cwd(),
      options.home,
    );
    return denied ? { action: "block", message: denied } : {};
  }

  return {};
}
