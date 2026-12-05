// Multi-harness transcript harvester (Pi, omp, Claude Code, Antigravity) and
// state store. Strips tool outputs, thinking, images, and recalled wiki blocks;
// redacts credential-like tokens; drops tainted or excluded sessions; and packs
// a bounded per-project digest.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hookCacheDir, loadHookSession } from "../hooks.js";
import { privateReference } from "../policy.js";

export const DREAM_MARKER = "<!-- memory-wiki-dream -->";
export const DEFAULT_LOOKBACK_DAYS = 7;
export const SECRET_RE =
  /\b(?:(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AGE-SECRET-KEY-1[0-9A-Z]{20,}|op:\/\/[^\s"'`<>]+|Bearer\s+[A-Za-z0-9._-]{24,})\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_USER_CHARS = 1200;
const MAX_ASSISTANT_CHARS = 1500;
const MAX_CODE_BLOCK_CHARS = 500;
const MAX_RUN_HISTORY = 20;
const TAINT_TYPES = new Set(["memory-private", "memory-wiki.private", "llm-wiki.private"]);
const TRIVIAL_USER =
  /^(ok|okay|k|yes|y|no|n|yep|nope|thanks|thank you|thx|ty|cool|nice|sure|got it|sounds good|lgtm|continue|go ahead|do it)[.!?]*$/i;

export const dreamCacheDir = (env = process.env) =>
  path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "memory-wiki", "dream");

export function expandHome(value, home = os.homedir()) {
  if (!value) return value;
  return value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
}

function normalizeDreamState(raw = {}) {
  const remoteWatermarks = {};
  if (raw?.remoteWatermarks && typeof raw.remoteWatermarks === "object" && !Array.isArray(raw.remoteWatermarks)) {
    for (const [host, ts] of Object.entries(raw.remoteWatermarks)) {
      if (typeof host === "string" && host.trim() && Number.isFinite(ts) && ts > 0) remoteWatermarks[host.trim()] = ts;
    }
  }
  return {
    version: 1,
    lastRunAt: typeof raw?.lastRunAt === "string" ? raw.lastRunAt : null,
    lastSucceededAt: typeof raw?.lastSucceededAt === "string" ? raw.lastSucceededAt : null,
    lastHygieneAt: typeof raw?.lastHygieneAt === "string" ? raw.lastHygieneAt : null,
    lastPublishedAt: typeof raw?.lastPublishedAt === "string" ? raw.lastPublishedAt : null,
    lastPublishedHash: typeof raw?.lastPublishedHash === "string" ? raw.lastPublishedHash : null,
    remoteWatermarks,
    runs: Array.isArray(raw?.runs) ? raw.runs.slice(0, MAX_RUN_HISTORY) : [],
  };
}

export function loadDreamState(cacheDir) {
  try {
    return normalizeDreamState(JSON.parse(fs.readFileSync(path.join(cacheDir, "state.json"), "utf8")));
  } catch {
    return normalizeDreamState();
  }
}

export function saveDreamState(cacheDir, state) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, "state.json");
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalizeDreamState(state), null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function listJsonlFiles(rootDir, isAgy) {
  const found = [];
  if (!rootDir || !fs.existsSync(rootDir)) return found;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(rootDir, entry.name);
    if (isAgy) {
      if (!entry.isDirectory()) continue;
      const file = path.join(full, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(file)) found.push(file);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      found.push(full);
      continue;
    }
    if (!entry.isDirectory()) continue;
    try {
      for (const child of fs.readdirSync(full, { withFileTypes: true })) {
        if (!child.name.startsWith(".") && child.isFile() && child.name.endsWith(".jsonl")) {
          found.push(path.join(full, child.name));
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return found;
}

function discoverFiles({ home, env, sourceDirs }) {
  const dirsBySource = sourceDirs ?? {
    pi: [
      ...(env.PI_CODING_AGENT_DIR ? [path.join(env.PI_CODING_AGENT_DIR, "sessions")] : []),
      path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "pi", "agent", "sessions"),
      path.join(home, ".pi", "agent", "sessions"),
    ],
    omp: [path.join(home, ".omp", "agent", "sessions")],
    claude: [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects")],
    agy: [path.join(home, ".gemini", "antigravity-cli", "brain")],
  };
  const seen = new Set();
  const files = [];
  for (const [source, dirs] of Object.entries(dirsBySource)) {
    for (const dir of dirs) {
      for (const candidate of listJsonlFiles(dir, source === "agy")) {
        let real;
        try {
          real = fs.realpathSync(candidate);
        } catch {
          continue;
        }
        if (seen.has(real)) continue;
        seen.add(real);
        files.push({ source, path: real });
      }
    }
  }
  return files;
}

function textBlocks(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b === "string" ? b : b?.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function agyUserText(raw) {
  if (typeof raw !== "string") return "";
  const blocks = [...raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)].map((m) => m[1].trim()).filter(Boolean);
  if (blocks.length > 0) return blocks.join("\n\n");
  return raw
    .replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/g, "")
    .trim();
}

function claudeUserText(raw) {
  return String(raw ?? "")
    .replace(/<(?:system-reminder|local-command-caveat)>[\s\S]*?<\/(?:system-reminder|local-command-caveat)>/g, "")
    .trim();
}

export function scrubSecrets(text) {
  return String(text ?? "").replace(new RegExp(SECRET_RE.source, "gi"), "[redacted]");
}

function condense(text, limit) {
  const clean = scrubSecrets(text)
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, (b) =>
      b.length > MAX_CODE_BLOCK_CHARS ? `${b.slice(0, 220)}\n…[code omitted]\n\`\`\`` : b,
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

function activeBranch(entries) {
  const byId = new Map();
  let leaf = null;
  for (const e of entries) {
    if (e.id) byId.set(e.id, e);
    if (e.isMessage) leaf = e;
  }
  if (!leaf?.id) return null;
  const keep = new Set();
  for (let cur = leaf; cur?.id && !keep.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : null) {
    keep.add(cur.id);
  }
  return keep;
}

function isExcluded(cwd, excludePaths, root, areas, home) {
  if (!cwd) return false;
  const norm = path.resolve(expandHome(cwd, home));
  const resolvedRoot = path.resolve(root);
  for (const name of [".vaults", ...areas]) {
    const blocked = path.join(resolvedRoot, name);
    if (norm === blocked || norm.startsWith(`${blocked}${path.sep}`)) return true;
  }
  return excludePaths.some((raw) => {
    const expanded = expandHome(raw, home);
    if (expanded.startsWith("/")) {
      const target = path.resolve(expanded);
      return norm === target || norm.startsWith(`${target}${path.sep}`);
    }
    return norm.toLowerCase().includes(expanded.toLowerCase());
  });
}

function parseTreeSession(filePath, source, sinceMs) {
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = "";
  let title = "";
  let tainted = false;
  let maxTs = 0;
  const graph = [];
  const messages = [];

  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === "session") {
      if (obj.id) sessionId = String(obj.id);
      if (typeof obj.cwd === "string") cwd = obj.cwd;
      continue;
    }
    if (obj?.type === "session_info" && obj.name?.trim()) title = obj.name.trim();
    if ((obj?.type === "title" || obj?.type === "title_change") && obj.title?.trim()) title = obj.title.trim();
    if (
      (obj?.type === "custom" && TAINT_TYPES.has(obj.customType) && obj.data?.tainted !== false) ||
      (obj?.type === "custom_message" && obj.details?.private === true)
    ) {
      tainted = true;
      continue;
    }
    const ts = Date.parse(obj?.timestamp ?? "");
    if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    const isMessage = obj?.type === "message" && (obj.message?.role === "user" || obj.message?.role === "assistant");
    if (obj?.id) graph.push({ id: String(obj.id), parentId: obj.parentId ? String(obj.parentId) : "", isMessage });
    if (!isMessage) continue;
    const text = textBlocks(obj.message.content);
    if (!text) continue;
    if (text.includes(DREAM_MARKER)) return { skip: "self" };
    messages.push({ id: obj.id ? String(obj.id) : "", role: obj.message.role, text, ts: Number.isFinite(ts) ? ts : 0 });
  }
  if (tainted) return { skip: "tainted" };

  const keep = activeBranch(graph);
  const turns = messages
    .filter((m) => (!keep || !m.id || keep.has(m.id)) && (m.ts === 0 || m.ts > sinceMs))
    .map((m) => ({
      role: m.role,
      text: condense(m.text, m.role === "user" ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS),
      ts: m.ts,
    }));
  return { skip: null, source, sessionId, cwd, title, turns, maxTs };
}

function parseClaudeSession(filePath, sinceMs, { root, areas, home }) {
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = "";
  let title = "";
  let maxTs = 0;
  const graph = [];
  const messages = [];

  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj?.sessionId === "string" && obj.sessionId.trim()) sessionId = obj.sessionId.trim();
    if (!cwd && typeof obj?.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
    if (obj?.type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
      title = obj.customTitle.trim();
    } else if (!title && obj?.type === "summary" && typeof obj.summary === "string" && obj.summary.trim()) {
      title = obj.summary.trim();
    }
    if (obj?.isSidechain === true) continue;

    const ts = Date.parse(obj?.timestamp ?? "");
    if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;

    const isUser = obj?.type === "user" && obj.message?.role === "user" && obj.isMeta !== true;
    const isAssistant =
      obj?.type === "assistant" && obj.message?.role === "assistant" && obj.isApiErrorMessage !== true;

    let text = "";
    if (isUser) text = claudeUserText(textBlocks(obj.message.content));
    else if (isAssistant) text = textBlocks(obj.message.content);

    const isMessage = Boolean(text);
    if (obj?.uuid) {
      graph.push({ id: String(obj.uuid), parentId: obj.parentUuid ? String(obj.parentUuid) : "", isMessage });
    }
    if (!isMessage) continue;
    if (text.includes(DREAM_MARKER)) return { skip: "self" };
    if (areas.length > 0 && privateReference(text, { root, areas, mounted: [], cwd, home })) {
      return { skip: "tainted" };
    }
    messages.push({
      id: obj.uuid ? String(obj.uuid) : "",
      role: isUser ? "user" : "assistant",
      text,
      ts: Number.isFinite(ts) ? ts : 0,
    });
  }

  const keep = activeBranch(graph);
  const turns = messages
    .filter((m) => (!keep || !m.id || keep.has(m.id)) && (m.ts === 0 || m.ts > sinceMs))
    .map((m) => ({
      role: m.role,
      text: condense(m.text, m.role === "user" ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS),
      ts: m.ts,
    }));
  return { skip: null, source: "claude", sessionId, cwd, title, turns, maxTs };
}

function parseAgySession(filePath, sinceMs, { root, areas, home, hookCache }) {
  const sessionId = path.basename(path.dirname(path.dirname(path.dirname(filePath))));
  const cwd = hookCache ? loadHookSession(hookCache, sessionId).cwd : "";
  let maxTs = 0;
  const turns = [];
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(obj?.created_at ?? "");
    if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    if (obj?.type === "USER_INPUT") {
      const content = agyUserText(obj.content);
      if (!content) continue;
      if (content.includes(DREAM_MARKER)) return { skip: "self" };
      if (areas.length > 0 && privateReference(content, { root, areas, mounted: [], cwd, home })) {
        return { skip: "tainted" };
      }
      if (!Number.isFinite(ts) || ts > sinceMs) {
        turns.push({ role: "user", text: condense(content, MAX_USER_CHARS), ts: Number.isFinite(ts) ? ts : 0 });
      }
    } else if (obj?.type === "PLANNER_RESPONSE" && !obj.tool_calls?.length && typeof obj.content === "string" && obj.content.trim()) {
      if (!Number.isFinite(ts) || ts > sinceMs) {
        turns.push({ role: "assistant", text: condense(obj.content, MAX_ASSISTANT_CHARS), ts: Number.isFinite(ts) ? ts : 0 });
      }
    }
  }
  return { skip: null, source: "agy", sessionId, cwd, title: "", turns, maxTs };
}

function formatTurn(turn) {
  const date = turn.ts > 0 ? ` [${new Date(turn.ts).toISOString().slice(0, 16).replace("T", " ")}Z]` : "";
  return `${turn.role === "user" ? "USER" : "ASSISTANT"}${date}: ${turn.text}`;
}

export function countSubstantiveTurns(sessions) {
  let totalUserTurns = 0;
  let substantiveTurns = 0;
  for (const s of sessions) {
    for (const t of s.turns ?? []) {
      if (t.role !== "user") continue;
      totalUserTurns++;
      if (t.text.trim().length >= 12 && !TRIVIAL_USER.test(t.text.trim())) {
        substantiveTurns++;
      }
    }
  }
  return { totalUserTurns, substantiveTurns };
}

export function packDigest(sessions, maxChars) {
  if (sessions.length === 0) return { text: "", truncated: false, included: [] };
  const byProject = new Map();
  for (const s of sessions) {
    const key = `${s.host || ""}:${s.cwd || `${s.source}:${s.sessionId}`}`;
    if (!byProject.has(key)) byProject.set(key, []);
    byProject.get(key).push(s);
  }
  for (const list of byProject.values()) list.sort((a, b) => b.maxTs - a.maxTs);
  const queues = [...byProject.values()].sort((a, b) => b[0].maxTs - a[0].maxTs);
  const ordered = [];
  while (queues.some((q) => q.length > 0)) {
    for (const q of queues) if (q.length > 0) ordered.push(q.shift());
  }

  const blocks = [];
  const included = [];
  let used = 0;
  let truncated = false;
  for (const s of ordered) {
    const head = [
      `### Session ${s.host ? `${s.host}:` : ""}${s.source}/${s.sessionId.slice(0, 12)}`,
      s.cwd ? `cwd=${s.cwd}` : "",
      s.title ? `title="${s.title}"` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    const lines = [head, ...s.turns.map(formatTurn)];
    const block = `${lines.join("\n")}\n`;
    if (used + block.length <= maxChars) {
      blocks.push(block);
      included.push(s);
      used += block.length;
      continue;
    }
    truncated = true;
    const budget = maxChars - used - head.length - 32;
    if (budget > 250) {
      const tail = [];
      let tailLen = 0;
      for (let i = s.turns.length - 1; i >= 0; i--) {
        const line = formatTurn(s.turns[i]);
        if (tailLen + line.length + 1 > budget) break;
        tail.unshift(line);
        tailLen += line.length + 1;
      }
      if (tail.length > 0) {
        blocks.push(`${[head, ...(tail.length < s.turns.length ? ["…(earlier turns omitted)…"] : []), ...tail].join("\n")}\n`);
        included.push(s);
      }
    }
    break;
  }
  return { text: blocks.join("\n"), truncated, included };
}

/**
 * Incrementally harvests recent non-private conversation turns since `lastRunAt`
 * (or the past `days` days). Untouched files (`mtimeMs <= sinceMs`) are skipped in O(1).
 */
export function harvestTranscripts(
  root,
  config,
  state,
  {
    now = Date.now(),
    days = null,
    home = os.homedir(),
    env = process.env,
    sourceDirs,
    hookCache = hookCacheDir(env),
    host = null,
  } = {},
) {
  const areas = Object.keys(config.areas ?? {});
  const sinceMs =
    days !== null
      ? now - days * 86_400_000
      : state.lastRunAt
        ? Date.parse(state.lastRunAt)
        : now - DEFAULT_LOOKBACK_DAYS * 86_400_000;

  const discovered = discoverFiles({ home, env, sourceDirs });
  const sessions = [];
  let skippedTainted = 0;
  let skippedExcluded = 0;
  let scannedFiles = 0;

  for (const item of discovered) {
    let stat;
    try {
      stat = fs.statSync(item.path);
    } catch {
      continue;
    }
    if (stat.size === 0 || stat.size > MAX_FILE_BYTES || stat.mtimeMs <= sinceMs) continue;
    scannedFiles++;

    let parsed;
    try {
      parsed =
        item.source === "agy"
          ? parseAgySession(item.path, sinceMs, { root, areas, home, hookCache })
          : item.source === "claude"
            ? parseClaudeSession(item.path, sinceMs, { root, areas, home })
            : parseTreeSession(item.path, item.source, sinceMs);
    } catch {
      continue;
    }
    if (parsed.skip === "tainted") {
      skippedTainted++;
      continue;
    }
    if (parsed.skip) continue;
    if (isExcluded(parsed.cwd, config.dream.excludePaths, root, areas, home)) {
      skippedExcluded++;
      continue;
    }
    if (
      areas.length > 0 &&
      parsed.turns.some((t) => privateReference(t.text, { root, areas, mounted: [], cwd: parsed.cwd || "", home }))
    ) {
      skippedTainted++;
      continue;
    }

    const userTurns = parsed.turns.filter((t) => t.role === "user");
    if (userTurns.length === 0) continue;
    sessions.push({
      ...(host ? { host } : {}),
      ...parsed,
      path: item.path,
      maxTs: parsed.maxTs || stat.mtimeMs,
    });
  }

  const { totalUserTurns, substantiveTurns } = countSubstantiveTurns(sessions);
  const packed = packDigest(sessions, config.dream.maxInputChars);
  return {
    sessions: packed.included,
    digestText: packed.text,
    truncated: packed.truncated,
    totalUserTurns,
    substantiveTurns,
    skippedTainted,
    skippedExcluded,
    discoveredFiles: discovered.length,
    scannedFiles,
  };
}
