// Default-space Git sync (e.g. tailnet Forgejo hub for Macs + mobile Obsidian)
// and macOS launchd LaunchAgent scheduling. Always operates on the default
// space only (MEMORY_WIKI_DEFAULT_ONLY=1); private areas use age-encrypted
// WebDAV bundles in src/sync.js.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forget } from "./bundle.js";
import { gitIn } from "./git.js";
import { renderIndexes, withWriteLock } from "./write.js";

export const SYNC_LAUNCH_AGENT_LABEL = "io.sowilo.memory-wiki.sync";
// The label before the io.sowilo rename; install and uninstall remove it.
const LEGACY_SYNC_LAUNCH_AGENT_LABEL = "local.memory-wiki.sync";
export const DEFAULT_SYNC_INTERVAL = 600;
export const DEFAULT_SYNC_THROTTLE = 15;

export function syncCacheDir(env = process.env) {
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "memory-wiki", "sync");
}

function stateFile(cacheDir) {
  return path.join(cacheDir, "state.json");
}

export function loadGitSyncState(cacheDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(cacheDir), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveGitSyncState(cacheDir, state) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = stateFile(cacheDir);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function acquireSyncLock(cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const lockDir = path.join(cacheDir, "sync.lock");
  const pidFile = path.join(lockDir, "pid");
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(pidFile, String(process.pid));
      return () => fs.rmSync(lockDir, { recursive: true, force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (err) {
            stale = err.code !== "EPERM";
          }
        } else {
          stale = true;
        }
      } catch {
        stale = true;
      }
      if (!stale) return null;
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  }
  return null;
}

function nonInteractiveEnv(env) {
  return { ...env, MEMORY_WIKI_DEFAULT_ONLY: "1", GIT_TERMINAL_PROMPT: "0" };
}

function gitRun(dir, args, env) {
  return spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
}

function gitWrite(dir, args, env) {
  return spawnSync("git", [...gitIn(dir), ...args], { encoding: "utf8", env });
}

function isRepoRoot(dir, env) {
  const top = gitRun(dir, ["rev-parse", "--show-toplevel"], env);
  return top.status === 0 && fs.realpathSync(top.stdout.trim()) === fs.realpathSync(dir);
}

function currentBranch(dir, env) {
  const res = gitRun(dir, ["symbolic-ref", "--short", "HEAD"], env);
  return res.status === 0 ? res.stdout.trim() : null;
}

function revParse(dir, ref, env) {
  const res = gitRun(dir, ["rev-parse", "--verify", "--quiet", ref], env);
  return res.status === 0 ? res.stdout.trim() : null;
}

function dirtyLines(dir, env) {
  const res = gitRun(dir, ["status", "--porcelain"], env);
  if (res.status !== 0) {
    throw new Error(`git status failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line && !/^\?\?\s+\.wiki-write\.lock\/?$/.test(line));
}

function parseLog(text) {
  let title = "# Update Log";
  /** @type {Map<string, string[]>} */
  const sections = new Map();
  let currentDate = null;
  for (const rawLine of String(text ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (currentDate === null && /^#\s+/.test(trimmed)) {
      title = trimmed;
      continue;
    }
    const heading = /^##\s+(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
    if (heading) {
      currentDate = heading[1];
      if (!sections.has(currentDate)) sections.set(currentDate, []);
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bullet && currentDate) {
      sections.get(currentDate).push(bullet[1]);
      continue;
    }
    return null;
  }
  return { title, sections };
}

/**
 * Deterministically merges two OKF `log.md` files by `## YYYY-MM-DD` section
 * (newest dates first, deduplicating bullets per date). Returns null if either
 * file contains non-standard prose so caller falls back to manual resolution.
 */
export function mergeLogMarkdown(ours, theirs) {
  const a = parseLog(ours);
  const b = parseLog(theirs);
  if (!a || !b) return null;
  const dates = [...new Set([...a.sections.keys(), ...b.sections.keys()])].sort((x, y) =>
    y.localeCompare(x),
  );
  const lines = [a.title || b.title || "# Update Log"];
  for (const date of dates) {
    const merged = [];
    const seen = new Set();
    for (const entry of [...(a.sections.get(date) ?? []), ...(b.sections.get(date) ?? [])]) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      merged.push(entry);
    }
    if (merged.length === 0) continue;
    lines.push("", `## ${date}`, "", ...merged.map((entry) => `* ${entry}`));
  }
  return `${lines.join("\n")}\n`;
}

function isGeneratedPath(rel) {
  return rel === "index.md" || rel.endsWith("/index.md") || rel === "log.md";
}

function writeChangedIndexes(root, config, env) {
  const changed = [];
  for (const [abs, text] of renderIndexes(root, config, "default", env)) {
    let previous = null;
    try {
      previous = fs.readFileSync(abs, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (previous === text) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    forget(abs);
    changed.push(abs);
  }
  return changed;
}

function resolveGeneratedConflicts(root, config, unmerged, env) {
  if (!unmerged.every(isGeneratedPath)) return false;
  const toStage = [...unmerged];
  if (unmerged.includes("log.md")) {
    const ours = gitRun(root, ["show", ":2:log.md"], env);
    const theirs = gitRun(root, ["show", ":3:log.md"], env);
    if (ours.status !== 0 || theirs.status !== 0) return false;
    const merged = mergeLogMarkdown(ours.stdout, theirs.stdout);
    if (merged === null) return false;
    const abs = path.join(root, "log.md");
    fs.writeFileSync(abs, merged);
    forget(abs);
  }
  if (unmerged.includes("index.md")) {
    const base = gitRun(root, ["show", ":2:index.md"], env);
    const alt = base.status === 0 ? base : gitRun(root, ["show", ":3:index.md"], env);
    if (alt.status === 0) {
      const abs = path.join(root, "index.md");
      fs.writeFileSync(abs, alt.stdout);
      forget(abs);
    }
  }
  const indexChanged = writeChangedIndexes(root, config, env);
  for (const abs of indexChanged) {
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (!toStage.includes(rel)) toStage.push(rel);
  }
  const add = gitRun(root, ["add", "--", ...toStage], env);
  if (add.status !== 0) {
    throw new Error(`git add failed while resolving generated conflicts: ${(add.stderr || add.stdout).trim()}`);
  }
  const commit = gitWrite(root, ["commit", "--quiet", "--no-edit"], env);
  if (commit.status !== 0) {
    throw new Error(`git commit failed while resolving generated conflicts: ${(commit.stderr || commit.stdout).trim()}`);
  }
  return true;
}

/**
 * Syncs the default-space wiki Git repository with a remote (e.g. tailnet Forgejo):
 * 1. Fetches outside the write lock (non-interactive).
 * 2. Acquires `.wiki-write.lock` to fast-forward or merge, auto-resolving `index.md`
 *    and `log.md` conflicts and aborting cleanly on any content conflict.
 * 3. Regenerates `index.md` files if incoming commits (such as mobile edits) left them stale.
 * 4. Pushes local commits to the remote.
 */
export function syncDefault(
  root,
  config,
  {
    remote = "origin",
    branch: branchOverride = null,
    pullOnly = false,
    pushOnly = false,
    cacheDir,
    env = process.env,
    now = new Date(),
  } = {},
) {
  if (pullOnly && pushOnly) {
    throw new Error("sync takes at most one of --pull or --push");
  }
  const safeEnv = nonInteractiveEnv(env);
  const dir = cacheDir ?? syncCacheDir(safeEnv);
  const at = now.toISOString();

  if (!isRepoRoot(root, safeEnv)) {
    throw new Error(`${root} is not a Git repository`);
  }
  const branch = branchOverride?.trim() || currentBranch(root, safeEnv);
  if (!branch) {
    throw new Error(`${root} is on a detached HEAD; check out a branch before syncing`);
  }
  const remoteUrlRes = gitRun(root, ["remote", "get-url", remote], safeEnv);
  if (remoteUrlRes.status !== 0) {
    throw new Error(
      `no git remote "${remote}" configured in ${root}; add one with: git -C ${root} remote add ${remote} <url>`,
    );
  }
  const remoteUrl = remoteUrlRes.stdout.trim();

  const release = acquireSyncLock(dir);
  if (!release) {
    return {
      status: "skipped",
      reason: "another sync is already in progress",
      at,
      root,
      remote,
      remoteUrl,
      branch,
    };
  }

  const prev = loadGitSyncState(dir);
  const persist = (patch) => {
    const next = { ...prev, ...patch, lastRunAt: at, remote, remoteUrl, branch };
    if (patch.lastStatus === "ok") {
      next.lastSucceededAt = at;
      next.lastError = null;
      next.conflicts = [];
    }
    saveGitSyncState(dir, next);
  };

  try {
    const dirtyBefore = dirtyLines(root, safeEnv);
    if (dirtyBefore.length > 0) {
      const sample = dirtyBefore
        .slice(0, 5)
        .map((line) => line.trim())
        .join(", ");
      const reason = `working tree has uncommitted changes (${sample})`;
      persist({ lastStatus: "skipped", lastReason: reason });
      return { status: "skipped", reason, at, root, remote, remoteUrl, branch };
    }

    if (!pushOnly) {
      const fetch = gitRun(root, ["fetch", "--quiet", "--prune", remote], safeEnv);
      if (fetch.status !== 0) {
        const err = `git fetch ${remote} failed: ${(fetch.stderr || fetch.stdout).trim()}`;
        persist({ lastStatus: "error", lastError: err });
        throw new Error(err);
      }
    }

    const remoteRef = `refs/remotes/${remote}/${branch}`;
    let headBefore = null;
    let headAfter = null;
    let remoteSha = null;
    let pulled = false;
    let mergeMode = null;
    let reindexed = false;

    const lockedOutcome = withWriteLock(root, () => {
      const dirtyNow = dirtyLines(root, safeEnv);
      if (dirtyNow.length > 0) {
        return { dirty: dirtyNow.join(", ") };
      }

      headBefore = revParse(root, "HEAD", safeEnv);
      if (!headBefore) throw new Error(`${root} has no commits yet`);
      remoteSha = revParse(root, remoteRef, safeEnv);

      if (!pushOnly && remoteSha && remoteSha !== headBefore) {
        const alreadyMerged =
          gitRun(root, ["merge-base", "--is-ancestor", remoteSha, "HEAD"], safeEnv).status === 0;
        if (!alreadyMerged) {
          const canFf =
            gitRun(root, ["merge-base", "--is-ancestor", "HEAD", remoteSha], safeEnv).status === 0;
          if (canFf) {
            const ff = gitRun(root, ["merge", "--quiet", "--ff-only", remoteRef], safeEnv);
            if (ff.status !== 0) {
              throw new Error(`git merge --ff-only failed: ${(ff.stderr || ff.stdout).trim()}`);
            }
            pulled = true;
            mergeMode = "fast-forward";
          } else {
            const merge = gitWrite(
              root,
              ["merge", "--quiet", "--no-edit", "-m", `Merge wiki changes from ${remote}`, remoteRef],
              safeEnv,
            );
            if (merge.status === 0) {
              pulled = true;
              mergeMode = "merge";
            } else {
              const unmerged = gitRun(root, ["diff", "--name-only", "--diff-filter=U"], safeEnv)
                .stdout.trim()
                .split("\n")
                .filter(Boolean);
              if (unmerged.length > 0 && resolveGeneratedConflicts(root, config, unmerged, safeEnv)) {
                pulled = true;
                mergeMode = "merge-auto";
              } else {
                gitRun(root, ["merge", "--abort"], safeEnv);
                return { conflicts: unmerged };
              }
            }
          }
        }
      }

      if (pulled) {
        const changed = writeChangedIndexes(root, config, safeEnv);
        if (changed.length > 0) {
          const add = gitRun(root, ["add", "--", ...changed], safeEnv);
          if (add.status !== 0) {
            throw new Error(`git add after reindex failed: ${(add.stderr || add.stdout).trim()}`);
          }
          const commit = gitWrite(root, ["commit", "--quiet", "-m", "Rebuild the index", "--", ...changed], safeEnv);
          if (commit.status !== 0) {
            throw new Error(`git commit after reindex failed: ${(commit.stderr || commit.stdout).trim()}`);
          }
          reindexed = true;
        }
      }

      headAfter = revParse(root, "HEAD", safeEnv);
      return { ok: true };
    });

    if (lockedOutcome.dirty) {
      const reason = "working tree changed during fetch; skipping merge";
      persist({ lastStatus: "skipped", lastReason: reason });
      return { status: "skipped", reason, at, root, remote, remoteUrl, branch };
    }
    if (lockedOutcome.conflicts) {
      const list = lockedOutcome.conflicts.join(", ") || "unknown files";
      const err = `merge conflicts in ${list}; merge aborted to keep the wiki clean. Resolve manually with: git -C ${root} merge ${remote}/${branch}`;
      persist({ lastStatus: "conflict", lastError: err, conflicts: lockedOutcome.conflicts });
      throw new Error(err);
    }

    let pushed = false;
    if (!pullOnly && (pushOnly || !remoteSha || headAfter !== remoteSha)) {
      const hasUpstream =
        gitRun(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], safeEnv).status === 0;
      const pushArgs = ["push", "--quiet"];
      if (!hasUpstream) pushArgs.push("-u");
      pushArgs.push(remote, `HEAD:refs/heads/${branch}`);
      const push = gitRun(root, pushArgs, safeEnv);
      if (push.status !== 0) {
        const err = `git push ${remote} failed: ${(push.stderr || push.stdout).trim()}`;
        persist({ lastStatus: "error", lastError: err });
        throw new Error(err);
      }
      pushed = true;
    }

    persist({
      lastStatus: "ok",
      lastReason: null,
      head: headAfter,
      pulled,
      mergeMode,
      reindexed,
      pushed,
    });
    return {
      status: "ok",
      at,
      root,
      remote,
      remoteUrl,
      branch,
      headBefore,
      head: headAfter,
      pulled,
      mergeMode,
      reindexed,
      pushed,
    };
  } catch (error) {
    const latest = loadGitSyncState(dir);
    if (latest.lastRunAt !== at) {
      persist({ lastStatus: "error", lastError: error.message });
    }
    throw error;
  } finally {
    release();
  }
}

export function gitSyncStatus(
  root,
  { remote = "origin", cacheDir, home = os.homedir(), env = process.env } = {},
) {
  const safeEnv = nonInteractiveEnv(env);
  const dir = cacheDir ?? syncCacheDir(safeEnv);
  const isRepo = isRepoRoot(root, safeEnv);
  const branch = isRepo ? currentBranch(root, safeEnv) : null;
  const remoteRes = isRepo ? gitRun(root, ["remote", "get-url", remote], safeEnv) : null;
  const remoteUrl = remoteRes?.status === 0 ? remoteRes.stdout.trim() : null;
  const head = isRepo ? revParse(root, "HEAD", safeEnv) : null;
  const dirty = isRepo ? dirtyLines(root, safeEnv).length > 0 : false;

  let ahead = 0;
  let behind = 0;
  let hasRemoteRef = false;
  if (isRepo && branch && remoteUrl) {
    const remoteRef = `refs/remotes/${remote}/${branch}`;
    if (revParse(root, remoteRef, safeEnv)) {
      hasRemoteRef = true;
      const counts = gitRun(root, ["rev-list", "--left-right", "--count", `HEAD...${remoteRef}`], safeEnv);
      if (counts.status === 0) {
        const [a, b] = counts.stdout.trim().split(/\s+/).map(Number);
        ahead = Number.isFinite(a) ? a : 0;
        behind = Number.isFinite(b) ? b : 0;
      }
    }
  }

  return {
    root,
    isRepo,
    remote,
    remoteUrl,
    branch,
    head,
    dirty,
    hasRemoteRef,
    ahead,
    behind,
    cacheDir: dir,
    schedule: syncLaunchAgentStatus({ home }),
    state: loadGitSyncState(dir),
  };
}

const xmlEscape = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const syncLaunchAgentPath = (home = os.homedir()) =>
  path.join(home, "Library", "LaunchAgents", `${SYNC_LAUNCH_AGENT_LABEL}.plist`);

function stableNodeBin(fallback, home) {
  const user = path.basename(home);
  for (const p of [
    `/etc/profiles/per-user/${user}/bin/node`,
    "/run/current-system/sw/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return fallback;
}

export function renderSyncLaunchAgentPlist({
  nodeBin,
  wikiBin,
  root,
  remote = "origin",
  interval = DEFAULT_SYNC_INTERVAL,
  throttle = DEFAULT_SYNC_THROTTLE,
  logPath,
  pathEnv,
  wikiHome = null,
}) {
  // launchd runs the job through libexec/<label>, so Login Items lists it by its label rather than as node.
  const wrapper = path.resolve(path.dirname(wikiBin), "..", "libexec", SYNC_LAUNCH_AGENT_LABEL);
  const args = [wrapper, nodeBin, wikiBin, "sync", ...(remote !== "origin" ? ["--remote", remote] : [])];
  const watchPaths = [path.join(root, ".git", "refs", "heads"), path.join(root, ".git", "packed-refs")];
  const envXml = [
    ["PATH", pathEnv],
    ["MEMORY_WIKI_DEFAULT_ONLY", "1"],
    ["GIT_TERMINAL_PROMPT", "0"],
    ...(wikiHome ? [["MEMORY_WIKI_HOME", wikiHome]] : []),
  ]
    .map(([k, v]) => `\t\t<key>${xmlEscape(k)}</key>\n\t\t<string>${xmlEscape(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${SYNC_LAUNCH_AGENT_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${args.map((a) => `\t\t<string>${xmlEscape(a)}</string>`).join("\n")}
\t</array>
\t<key>WatchPaths</key>
\t<array>
${watchPaths.map((p) => `\t\t<string>${xmlEscape(p)}</string>`).join("\n")}
\t</array>
\t<key>StartInterval</key>
\t<integer>${interval}</integer>
\t<key>ThrottleInterval</key>
\t<integer>${throttle}</integer>
\t<key>EnvironmentVariables</key>
\t<dict>
${envXml}
\t</dict>
\t<key>ProcessType</key>
\t<string>Background</string>
\t<key>LowPriorityIO</key>
\t<true/>
\t<key>Nice</key>
\t<integer>10</integer>
\t<key>StandardOutPath</key>
\t<string>${xmlEscape(logPath)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

export function installSyncLaunchAgent({
  nodeBin,
  wikiBin,
  root,
  remote = "origin",
  interval = DEFAULT_SYNC_INTERVAL,
  throttle = DEFAULT_SYNC_THROTTLE,
  cacheDir,
  wikiHome = null,
  home = os.homedir(),
}) {
  if (process.platform !== "darwin") throw new Error("launchd scheduling is macOS-only");
  const resolvedNode = nodeBin ?? stableNodeBin(process.execPath, home);
  const plistPath = syncLaunchAgentPath(home);
  const logPath = path.join(cacheDir, "launchd.log");
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const user = path.basename(home);
  const pathEnv = [
    ...new Set([
      path.join(home, ".local", "bin"),
      `/etc/profiles/per-user/${user}/bin`,
      "/run/current-system/sw/bin",
      path.dirname(resolvedNode),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]),
  ].join(":");
  fs.writeFileSync(
    plistPath,
    renderSyncLaunchAgentPlist({
      nodeBin: resolvedNode,
      wikiBin,
      root,
      remote,
      interval,
      throttle,
      logPath,
      pathEnv,
      wikiHome,
    }),
  );

  const domain = `gui/${process.getuid()}`;
  removeLegacySyncLaunchAgent(domain, home);
  spawnSync("launchctl", ["bootout", `${domain}/${SYNC_LAUNCH_AGENT_LABEL}`], { encoding: "utf8" });
  const res = spawnSync("launchctl", ["bootstrap", domain, plistPath], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`launchctl bootstrap failed: ${(res.stderr || res.stdout).trim()}`);
  return { label: SYNC_LAUNCH_AGENT_LABEL, plistPath, logPath, interval, throttle, remote };
}

function removeLegacySyncLaunchAgent(domain, home) {
  spawnSync("launchctl", ["bootout", `${domain}/${LEGACY_SYNC_LAUNCH_AGENT_LABEL}`], { encoding: "utf8" });
  fs.rmSync(path.join(home, "Library", "LaunchAgents", `${LEGACY_SYNC_LAUNCH_AGENT_LABEL}.plist`), { force: true });
}

export function uninstallSyncLaunchAgent({ home = os.homedir() } = {}) {
  if (process.platform !== "darwin") throw new Error("launchd scheduling is macOS-only");
  const plistPath = syncLaunchAgentPath(home);
  removeLegacySyncLaunchAgent(`gui/${process.getuid()}`, home);
  spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${SYNC_LAUNCH_AGENT_LABEL}`], { encoding: "utf8" });
  const removed = fs.existsSync(plistPath);
  if (removed) fs.rmSync(plistPath, { force: true });
  return { label: SYNC_LAUNCH_AGENT_LABEL, plistPath, removed };
}

export function syncLaunchAgentStatus({ home = os.homedir() } = {}) {
  const plistPath = syncLaunchAgentPath(home);
  const installed = fs.existsSync(plistPath);
  if (process.platform !== "darwin") {
    return { label: SYNC_LAUNCH_AGENT_LABEL, plistPath, installed, loaded: false };
  }
  const res = spawnSync("launchctl", ["print", `gui/${process.getuid()}/${SYNC_LAUNCH_AGENT_LABEL}`], {
    encoding: "utf8",
  });
  return { label: SYNC_LAUNCH_AGENT_LABEL, plistPath, installed, loaded: res.status === 0 };
}
