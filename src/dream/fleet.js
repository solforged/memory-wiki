// Multi-host dream digest transport over Git refs (refs/dream/hosts/<host>).
// Leaf hosts publish a rolling orphan commit containing digest.json without
// touching HEAD or the working tree; the primary fetches peer refs and filters
// turns by per-host timestamps.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gitIn } from "../git.js";
import { privateReference } from "../policy.js";
import { DEFAULT_LOOKBACK_DAYS, countSubstantiveTurns, scrubSecrets } from "./harvest.js";

export const DREAM_REF_PREFIX = "refs/dream/hosts/";
export const DREAM_DIGEST_FILE = "digest.json";
export const DREAM_PRIMARY_REF = "refs/dream/primary";
export const DREAM_PRIMARY_FILE = "last-run.json";

const gitEnv = (env) => ({ ...env, MEMORY_WIKI_DEFAULT_ONLY: "1", GIT_TERMINAL_PROMPT: "0" });

function gitOrThrow(root, args, { env, input, label = args[0] } = {}) {
  const res = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: gitEnv(env ?? process.env),
    ...(input !== undefined ? { input } : {}),
  });
  if (res.status !== 0) {
    throw new Error(`git ${label} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout;
}

function sanitizeSessions(host, sessions, maxChars) {
  const ordered = sessions
    .map((s) => ({
      host,
      source: String(s.source || "unknown"),
      sessionId: String(s.sessionId || ""),
      cwd: typeof s.cwd === "string" ? s.cwd : "",
      title: typeof s.title === "string" ? s.title : "",
      maxTs: Number.isFinite(s.maxTs) ? s.maxTs : 0,
      turns: (s.turns ?? [])
        .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.text === "string" && t.text.trim())
        .map((t) => ({ role: t.role, text: scrubSecrets(t.text), ts: Number.isFinite(t.ts) ? t.ts : 0 })),
    }))
    .filter((s) => s.turns.some((t) => t.role === "user"))
    .sort((a, b) => b.maxTs - a.maxTs || a.source.localeCompare(b.source) || a.sessionId.localeCompare(b.sessionId));

  const bounded = [];
  let used = 0;
  for (const s of ordered) {
    const kept = [];
    for (let i = s.turns.length - 1; i >= 0; i--) {
      const cost = s.turns[i].text.length + 48;
      if (used + cost > maxChars && (bounded.length > 0 || kept.length > 0)) break;
      kept.unshift(s.turns[i]);
      used += cost;
    }
    if (kept.some((t) => t.role === "user")) bounded.push({ ...s, turns: kept });
    if (used >= maxChars) break;
  }
  return bounded;
}

export const digestContentHash = (host, sessions) =>
  createHash("sha256").update(JSON.stringify({ version: 1, host, sessions })).digest("hex");

function pushOrphanJson(root, { remote, ref, filename, payload, message, env }) {
  gitOrThrow(root, ["remote", "get-url", remote], { env, label: `remote "${remote}"` });
  const blobSha = gitOrThrow(root, ["hash-object", "-w", "--stdin"], {
    env,
    input: `${JSON.stringify(payload, null, 2)}\n`,
  }).trim();
  const treeSha = gitOrThrow(root, ["mktree"], {
    env,
    input: `100644 blob ${blobSha}\t${filename}\n`,
  }).trim();
  const commit = spawnSync("git", [...gitIn(root), "commit-tree", treeSha, "-m", message], {
    encoding: "utf8",
    env: gitEnv(env),
  });
  if (commit.status !== 0) {
    throw new Error(`git commit-tree failed: ${(commit.stderr || commit.stdout).trim()}`);
  }
  const commitSha = commit.stdout.trim();
  gitOrThrow(root, ["push", "--quiet", "--force", remote, `${commitSha}:${ref}`], {
    env,
    label: `push ${remote} ${ref}`,
  });
  return commitSha;
}

/** Publishes a scrubbed rolling transcript digest as an orphan commit on `refs/dream/hosts/<host>`. */
export function publishLeafDigest(
  root,
  { remote = "origin", host, sessions = [], previousHash = null, force = false, dryRun = false, maxChars = 48_000, now = new Date(), env = process.env } = {},
) {
  if (!host || !/^[a-z0-9][a-z0-9._-]*$/i.test(host)) throw new Error(`invalid dream host "${host ?? ""}"`);
  const ref = `${DREAM_REF_PREFIX}${host}`;
  const bounded = sanitizeSessions(host, sessions, maxChars);
  const contentHash = digestContentHash(host, bounded);
  const base = { host, remote, ref, contentHash, sessions: bounded.length, ...countSubstantiveTurns(bounded) };

  if (!force && previousHash === contentHash) return { status: "noop", reason: "digest unchanged", pushed: false, ...base };
  if (!force && !previousHash && bounded.length === 0) {
    return { status: "noop", reason: "no recent transcripts to publish", pushed: false, ...base };
  }

  const payload = { version: 1, host, generatedAt: now.toISOString(), sessions: bounded };
  if (dryRun) return { status: "dry-run", pushed: false, payload, ...base };

  const commitSha = pushOrphanJson(root, {
    remote,
    ref,
    filename: DREAM_DIGEST_FILE,
    payload,
    message: `Publish dream digest from ${host}`,
    env,
  });
  return { status: "published", pushed: true, commit: commitSha, ...base };
}

/** Publishes the primary host's latest dream run summary to `refs/dream/primary` so leaves can inspect it. */
export function publishPrimaryDigest(root, { remote = "origin", host, run, env = process.env } = {}) {
  if (!run || typeof run !== "object") throw new Error("primary dream run summary is required");
  const payload = {
    version: 1,
    host: String(host || "primary"),
    id: run.id ?? null,
    at: run.at ?? null,
    status: run.status ?? "completed",
    model: run.model ?? null,
    summary: scrubSecrets(run.summary ?? ""),
    commits: run.commits ?? [],
    digest: scrubSecrets(run.digest ?? ""),
  };
  const commit = pushOrphanJson(root, {
    remote,
    ref: DREAM_PRIMARY_REF,
    filename: DREAM_PRIMARY_FILE,
    payload,
    message: `Publish dream summary from ${payload.host}`,
    env,
  });
  return { ref: DREAM_PRIMARY_REF, commit, payload };
}

const primaryLocalRef = (remote) => `refs/dream-remote/${remote}/primary`;

/** Reads the cached primary dream summary fetched into `refs/dream-remote/<remote>/primary` (zero network). */
export function readPrimaryDigest(root, { remote = "origin", env = process.env } = {}) {
  const res = spawnSync("git", ["-C", root, "show", `${primaryLocalRef(remote)}:${DREAM_PRIMARY_FILE}`], {
    encoding: "utf8",
    env: gitEnv(env),
  });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    return parsed && typeof parsed === "object" && typeof parsed.digest === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** Fetches `refs/dream/primary` from `remote` into local cache and returns the parsed summary, or null if absent. */
export function fetchPrimaryDigest(root, { remote = "origin", env = process.env } = {}) {
  const check = spawnSync("git", ["-C", root, "remote", "get-url", remote], {
    encoding: "utf8",
    env: gitEnv(env),
  });
  if (check.status !== 0) return null;
  const res = spawnSync(
    "git",
    ["-C", root, "fetch", "--quiet", remote, `+${DREAM_PRIMARY_REF}:${primaryLocalRef(remote)}`],
    { encoding: "utf8", env: gitEnv(env) },
  );
  if (res.status !== 0) return null;
  return readPrimaryDigest(root, { remote, env });
}

/** Fetches peer `refs/dream/hosts/*` digests and returns unseen turns per peer host. */
export function fetchRemoteDigests(
  root,
  config,
  { remote = "origin", selfHost = null, watermarks = {}, now = Date.now(), days = null, home, env = process.env } = {},
) {
  gitOrThrow(root, ["remote", "get-url", remote], { env, label: `remote "${remote}"` });
  const localPrefix = `refs/dream-remote/${remote}/`;
  gitOrThrow(root, ["fetch", "--quiet", "--prune", remote, `+${DREAM_REF_PREFIX}*:${localPrefix}*`], {
    env,
    label: `fetch ${remote} dream digests`,
  });
  const refsOut = gitOrThrow(root, ["for-each-ref", "--format=%(refname) %(objectname)", localPrefix], { env });

  const areas = Object.keys(config?.areas ?? {});
  const sessions = [];
  const hosts = [];
  const nextWatermarks = { ...watermarks };
  let skippedTainted = 0;

  for (const line of refsOut.split("\n").filter(Boolean)) {
    const [refName, sha] = line.trim().split(/\s+/);
    const host = refName?.startsWith(localPrefix) ? refName.slice(localPrefix.length) : "";
    if (!host || !sha || host === selfHost) continue;

    let parsed;
    try {
      parsed = JSON.parse(gitOrThrow(root, ["show", `${sha}:${DREAM_DIGEST_FILE}`], { env }));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed?.sessions)) continue;

    const hasWatermark = Number.isFinite(watermarks[host]) && watermarks[host] > 0;
    const sinceMs =
      days !== null ? now - days * 86_400_000 : hasWatermark ? watermarks[host] : now - DEFAULT_LOOKBACK_DAYS * 86_400_000;
    let maxSeenTs = hasWatermark ? watermarks[host] : 0;
    const hostSessions = [];

    for (const raw of parsed.sessions) {
      if (!Array.isArray(raw?.turns)) continue;
      const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
      const turns = [];
      let tainted = false;
      for (const t of raw.turns) {
        if ((t?.role !== "user" && t?.role !== "assistant") || typeof t.text !== "string") continue;
        const ts = Number.isFinite(t.ts) ? t.ts : 0;
        if (ts > maxSeenTs) maxSeenTs = ts;
        if (areas.length > 0 && privateReference(t.text, { root, areas, mounted: [], cwd, home })) {
          tainted = true;
          break;
        }
        if (ts > sinceMs || (ts === 0 && !hasWatermark)) turns.push({ role: t.role, text: scrubSecrets(t.text), ts });
      }
      if (tainted) {
        skippedTainted++;
        continue;
      }
      if (!turns.some((t) => t.role === "user")) continue;
      hostSessions.push({
        host,
        source: String(raw.source || "unknown"),
        sessionId: String(raw.sessionId || ""),
        cwd,
        title: typeof raw.title === "string" ? raw.title : "",
        turns,
        maxTs: Math.max(Number.isFinite(raw.maxTs) ? raw.maxTs : 0, ...turns.map((t) => t.ts)),
      });
    }

    if (maxSeenTs > 0) nextWatermarks[host] = maxSeenTs;
    sessions.push(...hostSessions);
    hosts.push({
      host,
      generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : null,
      sessions: hostSessions.length,
      substantiveTurns: countSubstantiveTurns(hostSessions).substantiveTurns,
      watermark: maxSeenTs || null,
    });
  }

  return { sessions, hosts, nextWatermarks, skippedTainted };
}
