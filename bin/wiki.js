#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Fast path for harness lifecycle hooks: avoids loading write/area/sync modules
// on every PreToolUse invocation.
if (process.argv[2] === "hook" && !process.argv.includes("--help") && !process.argv.includes("-h")) {
  const target = process.argv[3];
  if (target !== "agy" && target !== "claude" && target !== "hermes") {
    process.stderr.write('wiki: hook expects "agy", "claude", or "hermes"\nRun wiki --help for usage.\n');
    process.exit(2);
  }
  const [{ wikiRoot }, { handleAgyHook, handleClaudeHook, handleHermesHook }] = await Promise.all([
    import("../src/config.js"),
    import("../src/hooks.js"),
  ]);
  const handle = { agy: handleAgyHook, claude: handleClaudeHook, hermes: handleHermesHook }[target];
  const raw = fs.readFileSync(0, "utf8").trim();
  let payload = {};
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stdout.write("{}\n");
      process.exit(0);
    }
  }
  process.stdout.write(`${JSON.stringify(handle(payload, { root: wikiRoot() }))}\n`);
  process.exit(0);
}

const wiki = await import("../src/index.js");

const USAGE = `Usage: wiki <command> [options]

Read
  lookup <name>        concepts with that title or alias; failing that, near names
  search [words]       full-text search  [--type T] [--tag TAG]... [--status S] [--stale] [--limit N]
  show <id>            one concept: status, trust tier, staleness and its text
  list                 concepts          [--type T] [--tag TAG]... [--status S] [--stale] [--limit N]
  recall [text]        stable and draft concepts whose names a text mentions (stdin without text)
  recent               newest log.md entries [--limit N]
  now                  show current context (now.md); --set replaces it from stdin or --body
  status               entry counts, drafts, now.md, and private area states
  context              machine-readable snapshot for agent harnesses (--json)

Write
  capture              create a concept, or update one with --id, as a draft
      [--by ACTOR] --type Concept|Entity|Project|Investigation --title TEXT --description TEXT
      [--alias NAME]... [--tag TAG]... [--source URL]... [--replace-lists]
      [--body TEXT | --body-file FILE|-] [--resource URI] [--stale-after DATE] [--slug NAME]
      [--preview] [--if-match SHA256]
  deprecate <id>       retire a concept [--by ACTOR] [--superseded-by PATH] [--preview] [--if-match SHA256]
  verify <id>          record that you confirmed a concept; asks on the terminal
  review               interactively review and verify pending drafts on the terminal
  index                regenerate index.md files after edits by hand

Maintain
  init                 create the wiki
  lint [--strict]      conformance, links, staleness; --strict also fails on warnings
  dream [run|status|undo|schedule]
                       off-hours default-space consolidation (standalone, primary, or leaf digest push)
      run:      [--now] [--dry-run] [--force] [--days N] [--role ROLE] [--remote NAME] [--model ID] [--thinking LVL]
      status:   [--pull] [--remote NAME]  (leaf: --pull fetches primary's last dream digest)
      schedule: [status|install|uninstall] [--role ROLE] [--interval SEC]  (macOS launchd LaunchAgent)
  sync [run|status|schedule]
                       sync the default-space Git repository with a remote (e.g. tailnet Forgejo)
      run:      [--remote NAME] [--pull|--push]
      schedule: [status|install|uninstall] [--remote NAME] [--interval SEC]  (macOS launchd)
  area [status]        private areas, and whether each is unlocked
  area create|unlock|lock|restore|sync <name>
      lock: [--all] [--force] [--sync]   sync: [--remote URL|DIR] [--pull|--push] [--force]
      restore: [--from HOST|FILE] [--remote URL|DIR]
  hook <agy|claude|hermes>
                       run a harness lifecycle hook (JSON on stdin -> stdout)
  root                 print the wiki's directory

Options
  --area NAME   "default" (when omitted), a private area, or "all"; repeatable.
                A private area is read only when named, and only while unlocked.
  --json        machine-readable output

The wiki is $MEMORY_WIKI_HOME, else memory-wiki under $XDG_DATA_HOME (~/.local/share).
Set MEMORY_WIKI_DEFAULT_ONLY=1 to forbid private areas in hosted-agent environments.`;

class UsageError extends Error {}

function parse(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        area: { type: "string", multiple: true },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        type: { type: "string" },
        tag: { type: "string", multiple: true },
        status: { type: "string" },
        stale: { type: "boolean" },
        limit: { type: "string" },
        by: { type: "string" },
        id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        alias: { type: "string", multiple: true },
        source: { type: "string", multiple: true },
        "replace-lists": { type: "boolean" },
        body: { type: "string" },
        "body-file": { type: "string" },
        resource: { type: "string" },
        "stale-after": { type: "string" },
        slug: { type: "string" },
        "superseded-by": { type: "string" },
        set: { type: "boolean" },
        preview: { type: "boolean" },
        "if-match": { type: "string" },
        strict: { type: "boolean" },
        all: { type: "boolean" },
        force: { type: "boolean" },
        sync: { type: "boolean" },
        remote: { type: "string" },
        from: { type: "string" },
        host: { type: "string" },
        pull: { type: "boolean" },
        push: { type: "boolean" },
        "allow-dirty": { type: "boolean" },
        now: { type: "boolean" },
        "dry-run": { type: "boolean" },
        days: { type: "string" },
        model: { type: "string" },
        thinking: { type: "string" },
        role: { type: "string" },
        interval: { type: "string" },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function inferActor(explicit, env = process.env) {
  if (explicit?.trim()) return explicit.trim();
  if (env.MEMORY_WIKI_ACTOR?.trim()) return env.MEMORY_WIKI_ACTOR.trim();
  if (env.ANTIGRAVITY_AGENT) return "antigravity/cli";
  if (env.CLAUDECODE) return "claude-code/cli";
  if (env.HERMES_AGENT) return "hermes/cli";
  if (env.PI_CODING_AGENT_DIR) return "pi/cli";
  if (env.OMP_PROFILE) return "omp/cli";
  return "";
}

const print = (value) => process.stdout.write(`${value}\n`);
const json = (value) => print(JSON.stringify(value, null, 2));

function parseLimit(raw, fallback) {
  if (raw === undefined) return fallback;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new UsageError("--limit takes a positive number");
  }
  return limit;
}

async function main() {
  const { values: flags, positionals } = parse(process.argv.slice(2));
  const [command, ...rest] = positionals;
  if (flags.help || !command) {
    print(USAGE);
    return flags.help ? 0 : 2;
  }
  const root = wiki.wikiRoot();
  if (command === "root") {
    print(root);
    return 0;
  }
  if (command === "hook") {
    const [target] = rest;
    if (target !== "agy" && target !== "claude" && target !== "hermes") {
      throw new UsageError('hook expects "agy", "claude", or "hermes"');
    }
    const handle = {
      agy: wiki.handleAgyHook,
      claude: wiki.handleClaudeHook,
      hermes: wiki.handleHermesHook,
    }[target];
    const raw = fs.readFileSync(0, "utf8").trim();
    let payload = {};
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        print("{}");
        return 0;
      }
    }
    print(JSON.stringify(handle(payload, { root })));
    return 0;
  }
  if (command === "init") {
    wiki.init(root);
    print(`Created the wiki in ${root}`);
    return 0;
  }
  if (!fs.existsSync(root)) throw new Error(`no wiki at ${root}; run: wiki init`);
  const config = wiki.loadConfig(root);
  const areas = flags.area ?? ["default"];
  const now = Date.now();
  const describe = (file) => wiki.describe(file, now);
  const read = () => wiki.concepts(root, config, { areas });
  const text = () => {
    if (rest.length === 0) throw new UsageError(`${command} needs an argument`);
    return rest.join(" ");
  };
  const show = (infos, none) =>
    print(infos.length > 0 ? infos.map(wiki.formatSummary).join("\n") : none);

  switch (command) {
    case "lookup": {
      const found = wiki.lookup(read(), text());
      const exact = found.exact.map(describe);
      const candidates = found.candidates.map(describe);
      if (flags.json) json({ term: text(), exact, candidates });
      else if (exact.length > 0) show(exact);
      else {
        print(`Nothing is named "${text()}".`);
        if (candidates.length > 0)
          print(`Near names:\n${candidates.map(wiki.formatSummary).join("\n")}`);
      }
      return 0;
    }
    case "search": {
      const limit = parseLimit(flags.limit, 10);
      const query = rest.join(" ");
      if (!query.trim() && !flags.type && !flags.tag?.length && !flags.status && !flags.stale) {
        throw new UsageError("search needs words or a filter (--type, --tag, --status, --stale)");
      }
      const results = wiki
        .search(read(), query, {
          type: flags.type,
          tags: flags.tag,
          status: flags.status,
          stale: flags.stale,
          limit,
          now,
        })
        .map(({ file, score, snippet }) => ({ ...describe(file), score, snippet }));
      if (flags.json) json(results);
      else if (results.length === 0) print("No concept matches.");
      else {
        print(
          results
            .map((result) =>
              result.snippet
                ? `${wiki.formatSummary(result)}\n  > ${result.snippet}`
                : wiki.formatSummary(result),
            )
            .join("\n"),
        );
      }
      return 0;
    }
    case "list": {
      const limit = flags.limit !== undefined ? parseLimit(flags.limit, 0) : undefined;
      const wantedTags = (flags.tag ?? []).map((item) => item.toLowerCase());
      let infos = read()
        .filter((file) => !flags.type || file.type.toLowerCase() === flags.type.toLowerCase())
        .filter((file) => !flags.status || file.status.status.toLowerCase() === flags.status.toLowerCase())
        .filter((file) => {
          if (wantedTags.length === 0) return true;
          const fileTags = new Set(file.tags.map((item) => item.toLowerCase()));
          return wantedTags.every((wanted) => fileTags.has(wanted));
        })
        .map(describe)
        .filter((info) => !flags.stale || Boolean(info.stale));
      if (limit !== undefined) infos = infos.slice(0, limit);
      if (flags.json) json(infos);
      else show(infos, "The wiki has no matching concepts.");
      return 0;
    }
    case "recall": {
      const prompt = rest.length > 0 ? rest.join(" ") : fs.readFileSync(0, "utf8");
      const nowText = wiki
        .readNow(root, config, { areas, now })
        .map((page) => page.text)
        .join("\n");
      const infos = wiki.recall(read(), prompt, { nowText }).map(describe);
      if (flags.json) json(infos);
      else if (infos.length > 0) print(wiki.formatRecall(infos));
      return 0;
    }
    case "recent": {
      const limit = parseLimit(flags.limit, 15);
      const items = wiki.readRecent(root, config, { areas, limit });
      if (flags.json) json(items);
      else if (items.length === 0) print("No log entries yet.");
      else {
        print(
          items
            .map((item) =>
              item.area === "default"
                ? `${item.date}  ${item.entry}`
                : `${item.date}  [${item.area}] ${item.entry}`,
            )
            .join("\n"),
        );
      }
      return 0;
    }
    case "now": {
      if (flags.set) {
        const body =
          flags.body !== undefined
            ? flags.body
            : flags["body-file"] !== undefined
              ? fs.readFileSync(flags["body-file"] === "-" ? 0 : flags["body-file"], "utf8")
              : rest.length > 0
                ? rest.join(" ")
                : fs.readFileSync(0, "utf8");
        const area = flags.area?.[0] ?? "default";
        const result = wiki.writeNow(root, config, {
          text: body,
          staleAfter: flags["stale-after"],
          area,
          areas: flags.area ?? ["default"],
          preview: Boolean(flags.preview),
          ifMatch: flags["if-match"],
        });
        if (flags.json || flags.preview) json(result);
        else print(`Updated ${result.ref} (${result.bytes}/${result.limit} bytes, refresh ${result.staleAfter}).`);
        return 0;
      }
      const pages = wiki.readNow(root, config, { areas, now });
      if (flags.json) json(pages);
      else if (pages.length === 0) print("No now.md in selected areas.");
      else {
        print(
          pages
            .map((page) => {
              const flagsText = [
                page.stale === true ? "stale" : page.stale === "malformed" ? "stale_after unreadable" : "",
                page.truncated ? "truncated" : "",
              ]
                .filter(Boolean)
                .join(", ");
              const head = `${page.ref} (${page.bytes}/${page.limit} bytes${page.staleAfter ? `, refresh ${page.staleAfter}` : ""}${flagsText ? `, ${flagsText}` : ""})`;
              return `${head}\n\n${page.text}`;
            })
            .join("\n\n---\n\n"),
        );
      }
      return 0;
    }
    case "status": {
      const all = read().map(describe);
      const drafts = all.filter((info) => info.status === "draft").length;
      const stale = all.filter((info) => Boolean(info.stale)).length;
      const nowPages = wiki.readNow(root, config, { areas, now });
      const areaStates = wiki.areaStatus(root, config);
      if (flags.json) {
        json({
          root,
          defaultOnly: wiki.defaultOnly(),
          entries: all.length,
          drafts,
          stale,
          now: nowPages,
          areas: areaStates,
        });
      } else {
        const lines = [`${root}: ${all.length} entries, ${drafts} drafts, ${stale} stale`];
        for (const page of nowPages) {
          const marks = [page.stale && "stale", page.truncated && "cut off"].filter(Boolean).join(", ");
          lines.push(
            `${page.ref}: ${page.bytes}/${page.limit} bytes, refresh ${page.staleAfter ?? "never"}${marks ? ` (${marks})` : ""}`,
          );
        }
        for (const area of areaStates) {
          lines.push(
            `${area.name}: ${!area.exists ? "not created" : area.mounted ? "unlocked" : "locked"}`,
          );
        }
        print(lines.join("\n"));
      }
      return 0;
    }
    case "context": {
      const all = read();
      const payload = {
        root,
        defaultOnly: wiki.defaultOnly(),
        localProviders: config.localProviders,
        now: wiki.readNow(root, config, { areas, now }),
        concepts: all.map(describe),
        areas: wiki.areaStatus(root, config).map(({ name, exists, mounted }) => ({
          name,
          exists,
          mounted,
        })),
      };
      json(payload);
      return 0;
    }
    case "show": {
      const files = read();
      const file = wiki.findConcept(files, root, text());
      if (!file) throw new Error(`no concept "${text()}" in ${areas.join(", ")}`);
      if (flags.json)
        json({ ...describe(file), frontmatter: file.fm, body: file.body, ...wiki.conceptLinks(files, file) });
      else
        print(
          `${wiki.formatSummary(describe(file))}\n\n${fs.readFileSync(file.abs, "utf8").trimEnd()}`,
        );
      return 0;
    }
    case "capture": {
      const by = inferActor(flags.by);
      if (!by) throw new UsageError("capture needs --by <producer>/<version> or <scheme>:<id>");
      let body = flags.body;
      if (flags["body-file"] !== undefined) {
        body = fs.readFileSync(flags["body-file"] === "-" ? 0 : flags["body-file"], "utf8");
      }
      const captureAreas = flags.area ?? ["default"];
      const result = wiki.capture(
        root,
        config,
        {
          by,
          id: flags.id,
          type: flags.type,
          title: flags.title,
          description: flags.description,
          body,
          aliases: flags.alias,
          tags: flags.tag,
          sources: flags.source,
          replaceLists: Boolean(flags["replace-lists"]),
          resource: flags.resource,
          staleAfter: flags["stale-after"],
          slug: flags.slug,
          area: flags.area?.[0],
        },
        {
          areas: captureAreas,
          preview: Boolean(flags.preview),
          ifMatch: flags["if-match"],
        },
      );
      if (flags.json || flags.preview) json(result);
      else {
        print(`${result.created ? "Created" : "Updated"} ${result.id} as a draft: ${result.path}`);
        for (const warning of result.warnings ?? []) print(`Warning: ${warning}`);
      }
      return 0;
    }
    case "deprecate": {
      // A person who confirmed outside a terminal (the Tern plugin) acts as themselves;
      // ignore MEMORY_WIKI_HUMAN_CONFIRMED inside agent shells so agents cannot forge human: attribution.
      const humanConfirmed = process.env.MEMORY_WIKI_HUMAN_CONFIRMED === "1" && !wiki.isAgentEnv();
      const by =
        flags.by?.trim() || (humanConfirmed ? config.human : inferActor(flags.by));
      if (!by) throw new UsageError("deprecate needs --by <producer>/<version> or <scheme>:<id>");
      const result = wiki.deprecate(root, config, text(), {
        by,
        supersededBy: flags["superseded-by"],
        areas,
        preview: Boolean(flags.preview),
        ifMatch: flags["if-match"],
      });
      if (flags.json || flags.preview) json(result);
      else print(`Deprecated ${result.id}${result.superseded_by ? ` (superseded by ${result.superseded_by})` : ""}`);
      return 0;
    }
    case "verify": {
      if (wiki.isAgentEnv()) {
        throw new Error("verify records a person's review and cannot run inside an agent session");
      }
      const verifyAreas = flags.area ?? (wiki.defaultOnly() ? ["default"] : ["all"]);
      const file = wiki.findConcept(wiki.concepts(root, config, { areas: verifyAreas }), root, text());
      if (!file) throw new Error(`no concept "${text()}"`);
      if (process.env.MEMORY_WIKI_HUMAN_CONFIRMED !== "1") {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          throw new Error("verify records a person's review, so it needs a terminal");
        }
        print(
          `${wiki.formatSummary(describe(file))}\n  written by ${file.fm.generated?.by ?? "unknown"}\n`,
        );
        const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await prompt.question(
          `Record ${config.human} as having confirmed this? [y/N] `,
        );
        prompt.close();
        if (!/^y(es)?$/i.test(answer.trim())) {
          print("Not verified.");
          return 1;
        }
      }
      const result = wiki.verify(root, config, file.id, { areas: verifyAreas });
      print(`Verified ${result.id}: ${result.status}, ${result.tier}`);
      return 0;
    }
    case "review": {
      if (wiki.isAgentEnv()) {
        throw new Error("review records a person's review and cannot run inside an agent session");
      }
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error("review records a person's review, so it needs a terminal");
      }
      const reviewAreas = flags.area ?? ["default"];
      const updatedMs = (file) => {
        const ts = Date.parse(file.fm.generated?.at ?? "");
        if (Number.isFinite(ts)) return ts;
        try {
          return fs.statSync(file.abs).mtimeMs;
        } catch {
          return 0;
        }
      };
      const drafts = wiki
        .concepts(root, config, { areas: reviewAreas })
        .filter((file) => file.status.status === "draft")
        .sort((a, b) => updatedMs(b) - updatedMs(a) || a.title.localeCompare(b.title));
      if (drafts.length === 0) {
        print("No drafts awaiting verification.");
        return 0;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let verifiedCount = 0;
      let deprecatedCount = 0;
      try {
        for (let i = 0; i < drafts.length; i++) {
          const file = drafts[i];
          const at = file.fm.generated?.at ? ` at ${file.fm.generated.at}` : "";
          print(`\n[${i + 1}/${drafts.length}] ${wiki.formatSummary(describe(file))}`);
          print(`  written by ${file.fm.generated?.by ?? "unknown"}${at}`);
          const dir = file.area === "default" ? root : `${root}/${file.area}`;
          const relInArea = file.area === "default" ? file.rel : file.rel.slice(file.area.length + 1);
          const diff = spawnSync("git", ["-C", dir, "log", "-n", "1", "-p", "--", relInArea], {
            encoding: "utf8",
          });
          if (diff.status === 0 && diff.stdout.trim()) {
            const snippet = diff.stdout.trim().split("\n").slice(0, 40).join("\n");
            print(`\n${snippet}\n`);
          } else {
            print(`\n${fs.readFileSync(file.abs, "utf8").trimEnd()}\n`);
          }
          const answer = (
            await rl.question(`Review as ${config.human}? [v]erify / [d]eprecate / [s]kip / [q]uit: `)
          )
            .trim()
            .toLowerCase();
          if (answer === "q" || answer === "quit") break;
          if (answer === "v" || answer === "y" || answer === "yes") {
            const result = wiki.verify(root, config, file.id, { areas: [file.area] });
            print(`Verified ${result.id}: ${result.status}, ${result.tier}`);
            verifiedCount++;
          } else if (answer === "d" || answer === "deprecate") {
            const supersededBy = (
              await rl.question("Superseded by (relative path, Enter for none): ")
            ).trim();
            const result = wiki.deprecate(root, config, file.id, {
              by: config.human,
              supersededBy: supersededBy || undefined,
              areas: [file.area],
            });
            print(
              `Deprecated ${result.id}${result.superseded_by ? ` (superseded by ${result.superseded_by})` : ""}`,
            );
            deprecatedCount++;
          }
        }
      } finally {
        rl.close();
      }
      const depNote = deprecatedCount > 0 ? `, deprecated ${deprecatedCount}` : "";
      print(`Done: verified ${verifiedCount}${depNote} of ${drafts.length} drafts.`);
      return 0;
    }
    case "index": {
      const written = wiki.reindex(root, config, { areas });
      print(written.length > 0 ? written.join("\n") : "Every index.md is current.");
      return 0;
    }
    case "lint": {
      const findings = wiki.lint(root, config, { areas, now });
      const total = (level) => findings.filter((finding) => finding.level === level).length;
      if (flags.json) json(findings);
      else {
        for (const { level, rel, message } of findings)
          print(`${level.padEnd(7)} ${rel}: ${message}`);
        print(`${total("error")} errors, ${total("warning")} warnings, ${total("info")} notes`);
      }
      return total("error") > 0 || (flags.strict && total("warning") > 0) ? 1 : 0;
    }
    case "dream": {
      if (areas.some((area) => area !== "default")) {
        throw new UsageError("dream operates on the default space only (never private areas)");
      }
      const [sub = "run", subArg] = rest;
      const roleOverride = flags.role?.trim() || null;
      if (roleOverride && !wiki.DREAM_ROLES.has(roleOverride)) {
        throw new UsageError('--role must be "standalone", "primary", or "leaf"');
      }
      const effectiveRole = roleOverride ?? config.dream.role;
      const effectiveRemote = flags.remote?.trim() || config.dream.remote;
      if (sub === "status") {
        const info = wiki.dreamStatus(root, config, {
          pull: Boolean(flags.pull),
          remote: effectiveRemote,
        });
        if (flags.json) json(info);
        else {
          const sched = info.schedule.loaded ? "loaded" : info.schedule.installed ? "installed (not loaded)" : "not installed";
          const schedDetail =
            info.config.role === "leaf"
              ? `leaf`
              : `${info.config.window}, slots ${info.config.slots.join(", ")}`;
          const roleDetail =
            info.config.role === "standalone"
              ? "standalone"
              : `${info.config.role} (remote: ${info.config.remote}, host: ${info.host})`;
          const lines = [
            `Role:     ${roleDetail}`,
            `Schedule: ${sched} (${schedDetail})`,
          ];
          if (info.config.role === "leaf") {
            lines.push(`Published: ${info.lastPublishedAt ?? "never"}`);
          } else {
            lines.push(`Model:    ${info.config.model}${info.config.thinking ? ` (thinking: ${info.config.thinking})` : ""}`);
          }
          lines.push(`Last run: ${info.lastRunAt ?? "never"}`);
          if (info.config.role === "leaf") {
            lines.push(
              info.primaryRun
                ? `Primary:  ${info.primaryRun.host} (${info.primaryRun.at ?? "unknown"})`
                : `Primary:  not cached locally (run: wiki dream status --pull)`,
            );
          }
          const peers = Object.entries(info.remoteWatermarks ?? {});
          if (peers.length > 0) {
            lines.push(
              `Peers:    ${peers.map(([peer, ts]) => `${peer} (${new Date(ts).toISOString()})`).join(", ")}`,
            );
          }
          const digest = info.config.role === "leaf" ? info.primaryDigest : info.lastDigest;
          if (digest) lines.push("", digest.trimEnd());
          print(lines.join("\n"));
        }
        return 0;
      }
      if (sub === "undo") {
        const undone = wiki.undoDream(root, config);
        if (flags.json) json(undone);
        else print(`Reverted ${undone.runId} (${undone.reverted.length} commits): ${undone.reverted.map((s) => s.slice(0, 8)).join(", ")}`);
        return 0;
      }
      if (sub === "schedule") {
        const action = subArg ?? "status";
        let leafInterval = wiki.DEFAULT_LEAF_INTERVAL;
        if (flags.interval !== undefined) {
          leafInterval = Number(flags.interval);
          if (!Number.isInteger(leafInterval) || leafInterval < 300) {
            throw new UsageError("--interval takes an integer >= 300 (seconds)");
          }
        }
        const schedDetail =
          effectiveRole === "leaf"
            ? `leaf, interval ${leafInterval}s`
            : `${effectiveRole}, ${config.dream.window}, slots ${config.dream.slots.join(", ")}`;
        if (action === "status") {
          const st = wiki.launchAgentStatus();
          if (flags.json) {
            json({ ...st, role: effectiveRole, window: config.dream.window, slots: config.dream.slots, leafInterval });
          } else {
            print(`${st.label}: ${st.loaded ? "loaded" : st.installed ? "installed" : "not installed"} (${schedDetail})`);
          }
          return 0;
        }
        if (action === "install") {
          const res = wiki.installLaunchAgent({
            wikiBin: fileURLToPath(import.meta.url),
            role: effectiveRole,
            slots: config.dream.slots,
            leafInterval,
            cacheDir: wiki.dreamCacheDir(),
            wikiHome: process.env.MEMORY_WIKI_HOME?.trim() || null,
          });
          if (flags.json) json(res);
          else {
            const cadence =
              res.role === "leaf" ? `role: leaf, interval: ${res.leafInterval}s` : `role: ${res.role}, slots: ${res.slots.join(", ")}`;
            print(`Installed ${res.label} at ${res.plistPath} (${cadence}, log: ${res.logPath})`);
          }
          return 0;
        }
        if (action === "uninstall") {
          const res = wiki.uninstallLaunchAgent();
          if (flags.json) json(res);
          else print(res.removed ? `Uninstalled ${res.label}` : `${res.label} was not installed`);
          return 0;
        }
        throw new UsageError(`unknown dream schedule action "${action}"`);
      }
      if (sub !== "run") throw new UsageError(`unknown dream action "${sub}"`);
      let days = null;
      if (flags.days !== undefined) {
        days = Number(flags.days);
        if (!Number.isFinite(days) || days <= 0) throw new UsageError("--days takes a positive number");
      }
      const result = await wiki.runDream(root, config, {
        role: roleOverride,
        remote: effectiveRemote,
        host: flags.host?.trim() || null,
        bypassGuards: Boolean(flags.now),
        force: Boolean(flags.force),
        dryRun: Boolean(flags["dry-run"]),
        days,
        model: flags.model ?? null,
        thinking: flags.thinking === undefined ? undefined : flags.thinking === "none" ? null : flags.thinking,
      });
      if (flags.json) json(result);
      else if (result.status === "skipped" || result.status === "noop") print(`dream ${result.status}: ${result.reason}`);
      else if (result.role === "leaf") {
        const verb = result.status === "dry-run" ? "would publish" : "published";
        print(
          `dream ${verb}: ${result.stats.sessions} sessions (${result.stats.substantiveTurns} substantive turns) to ${result.remote} ${result.ref}`,
        );
      } else {
        print(result.digest.trimEnd());
        if (flags["dry-run"] && result.applied.length > 0) {
          for (const a of result.applied) print(`\n=== ${a.kind.toUpperCase()} ${a.id} ===\n${a.preview?.after?.trimEnd() ?? ""}`);
        }
      }
      return 0;
    }
    case "sync": {
      if (areas.some((area) => area !== "default")) {
        throw new UsageError("sync operates on the default space only (use: wiki area sync <name>)");
      }
      const [sub = "run", subArg] = rest;
      const remote = flags.remote?.trim() || "origin";
      if (sub === "status") {
        const info = wiki.gitSyncStatus(root, { remote });
        if (flags.json) json(info);
        else {
          const sched = info.schedule.loaded
            ? "loaded"
            : info.schedule.installed
              ? "installed (not loaded)"
              : "not installed";
          const syncCounts = info.hasRemoteRef
            ? `ahead ${info.ahead}, behind ${info.behind}`
            : info.remoteUrl
              ? "no remote branch yet"
              : "no remote configured";
          const lines = [
            `Remote:   ${info.remote}${info.remoteUrl ? ` (${info.remoteUrl})` : " (not configured)"}`,
            `Branch:   ${info.branch ?? "detached"} (${syncCounts}${info.dirty ? ", dirty" : ""})`,
            `Schedule: ${sched}`,
            `Last run: ${info.state.lastRunAt ?? "never"}${info.state.lastStatus ? ` (${info.state.lastStatus})` : ""}`,
          ];
          if (info.state.lastError) lines.push(`Error:    ${info.state.lastError}`);
          if (info.state.lastReason) lines.push(`Note:     ${info.state.lastReason}`);
          print(lines.join("\n"));
        }
        return 0;
      }
      if (sub === "schedule") {
        const action = subArg ?? "status";
        if (action === "status") {
          const st = wiki.syncLaunchAgentStatus();
          if (flags.json) json(st);
          else print(`${st.label}: ${st.loaded ? "loaded" : st.installed ? "installed" : "not installed"}`);
          return 0;
        }
        if (action === "install") {
          let interval = wiki.DEFAULT_SYNC_INTERVAL;
          if (flags.interval !== undefined) {
            interval = Number(flags.interval);
            if (!Number.isInteger(interval) || interval < 30) {
              throw new UsageError("--interval takes an integer >= 30 (seconds)");
            }
          }
          const res = wiki.installSyncLaunchAgent({
            wikiBin: fileURLToPath(import.meta.url),
            root,
            remote,
            interval,
            cacheDir: wiki.syncCacheDir(),
            wikiHome: process.env.MEMORY_WIKI_HOME?.trim() || null,
          });
          if (flags.json) json(res);
          else
            print(
              `Installed ${res.label} at ${res.plistPath} (remote: ${res.remote}, interval: ${res.interval}s, log: ${res.logPath})`,
            );
          return 0;
        }
        if (action === "uninstall") {
          const res = wiki.uninstallSyncLaunchAgent();
          if (flags.json) json(res);
          else print(res.removed ? `Uninstalled ${res.label}` : `${res.label} was not installed`);
          return 0;
        }
        throw new UsageError(`unknown sync schedule action "${action}"`);
      }
      if (sub !== "run") throw new UsageError(`unknown sync action "${sub}"`);
      if (flags.pull && flags.push) {
        throw new UsageError("sync takes at most one of --pull or --push");
      }
      const result = wiki.syncDefault(root, config, {
        remote,
        pullOnly: Boolean(flags.pull),
        pushOnly: Boolean(flags.push),
      });
      if (flags.json) json(result);
      else if (result.status === "skipped") print(`sync skipped: ${result.reason}`);
      else {
        const parts = [];
        if (result.pulled) parts.push(`pulled (${result.mergeMode})`);
        if (result.reindexed) parts.push("reindexed");
        if (result.pushed) parts.push(`pushed to ${result.remote}`);
        print(`Synced default space${parts.length > 0 ? `: ${parts.join(", ")}` : ": already up to date"}`);
      }
      return 0;
    }
    case "area": {
      const [action = "status", name] = rest;
      if (action === "status") {
        const status = wiki.areaStatus(root, config);
        if (flags.json) json(status);
        else {
          for (const area of status) {
            const state = !area.exists ? "not created" : area.mounted ? "unlocked" : "locked";
            print(`${area.name}: ${state}`);
          }
        }
        return 0;
      }
      if (action === "lock" && flags.all) {
        for (const area of wiki.areaStatus(root, config)) {
          if (flags.sync && area.mounted) {
            const synced = await wiki.syncArea(root, config, area.name, {
              remote: flags.remote,
              host: flags.host,
              forcePush: Boolean(flags.force),
              allowDirty: Boolean(flags["allow-dirty"]),
            });
            print(
              `Synced ${area.name}: ${synced.merged.length} merged, ${synced.pushed ? `uploaded ${synced.host}.bundle.age` : "up to date"}`,
            );
          }
          if (wiki.lockArea(root, config, area.name, { force: flags.force }))
            print(`Locked ${area.name}`);
        }
        return 0;
      }
      if (!name) throw new UsageError(`area ${action} needs an area name`);
      if (action === "create") {
        await wiki.createArea(root, config, name);
        print(`Created ${name}; it is locked. Unlock it with: wiki area unlock ${name}`);
      } else if (action === "unlock") {
        const unlocked = await wiki.unlockArea(root, config, name);
        print(unlocked ? `Unlocked ${name}` : `${name} is already unlocked`);
      } else if (action === "lock") {
        if (flags.sync && wiki.isMounted(root, name)) {
          const synced = await wiki.syncArea(root, config, name, {
            remote: flags.remote,
            host: flags.host,
            forcePush: Boolean(flags.force),
            allowDirty: Boolean(flags["allow-dirty"]),
          });
          print(
            `Synced ${name}: ${synced.merged.length} merged, ${synced.pushed ? `uploaded ${synced.host}.bundle.age` : "up to date"}`,
          );
        }
        const locked = wiki.lockArea(root, config, name, { force: flags.force });
        print(locked ? `Locked ${name}` : `${name} is already locked`);
      } else if (action === "sync") {
        if (flags.pull && flags.push) {
          throw new UsageError("area sync takes at most one of --pull or --push");
        }
        const result = await wiki.syncArea(root, config, name, {
          remote: flags.remote,
          host: flags.host,
          forcePush: Boolean(flags.force),
          pullOnly: Boolean(flags.pull),
          pushOnly: Boolean(flags.push),
          allowDirty: Boolean(flags["allow-dirty"]),
        });
        if (flags.json) json(result);
        else {
          const parts = [];
          if (result.merged.length > 0) {
            parts.push(
              `merged ${result.merged.map((m) => `${m.peer} (${m.mode})`).join(", ")}`,
            );
          } else if (result.pulled.length > 0) {
            parts.push(`checked ${result.pulled.join(", ")} (already up to date)`);
          }
          if (result.pushed) {
            parts.push(`uploaded ${result.host}.bundle.age (${result.bytes} bytes)`);
          }
          print(`Synced ${name}${parts.length > 0 ? `: ${parts.join("; ")}` : ": already up to date"}`);
        }
      } else if (action === "restore") {
        const result = await wiki.restoreArea(root, config, name, {
          from: flags.from,
          remote: flags.remote,
          host: flags.host,
        });
        if (flags.json) json(result);
        else {
          print(
            `Restored ${name} from ${result.source} (${result.branch}@${result.head.slice(0, 8)}); it is locked.`,
          );
        }
      } else {
        throw new UsageError(`unknown area command "${action}"`);
      }
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`wiki: ${error.message}\n`);
  if (error instanceof UsageError) process.stderr.write("Run wiki --help for usage.\n");
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
