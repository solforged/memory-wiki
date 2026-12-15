# memory-wiki

A personal wiki that agents use as long-term memory. The wiki is an [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) v0.3 bundle: a directory of Markdown files with YAML frontmatter, in its own Git repository. This repository holds what reads and writes it:

| Part | Path | Does |
| --- | --- | --- |
| Library, `wiki` CLI, and harness hooks | `src/`, `bin/wiki.js` | Look up, search, capture, deprecate, review/verify, `now.md`, lint, private areas, and `agy`/`claude` lifecycle hooks |
| Agent Skills | `skills/` | `memory-wiki`, `park`, and `wiki-sync` skills for Antigravity, Claude Code, Codex, and omp |
| omp extension | `omp/extension.ts` | `now.md` in the cached system prompt, `wiki` and `wiki_capture` tools, `/wiki`, prompt recall, and local-model guards |
| Hermes Agent memory provider | `hermes/` | `now.md` in the system prompt, `wiki` and `wiki_capture` tools, prompt recall, and private-area guards over the default space |
| Tern plugin | `tern/` | Picker, entry and review blocks with Verify, recall IDs that open the entry block, lock and unlock commands, lookups for Carly |

## Install

Needs Node.js 22.13 or later. Private areas need macOS.

```sh
node scripts/install.js        # installs deps, links wiki CLI, skills, omp and Tern plugins, Hermes provider
wiki init                      # first machine only; other Macs clone your wiki repo instead
```

`scripts/install.js` is idempotent (supports `--dry-run`) and never auto-creates sparse bundles on a new host; instead it reports which private areas are missing so you can restore them.

omp and the Antigravity CLI discover `~/.agents/skills/memory-wiki` directly; Claude Code and the Antigravity App read it when `~/.agents/skills/` is bridged into their skill folders. The wiki is `$MEMORY_WIKI_HOME`, else `memory-wiki` under `$XDG_DATA_HOME` (`~/.local/share`).

### Antigravity (`agy`) and Claude Code hooks

Add a `memory-wiki` entry to `~/.gemini/config/hooks.json` so Antigravity loads `now.md` at `SessionStart`, runs deduplicated prompt recall before the first model call of each user turn (`PreInvocation`, `invocationNum === 0`), auto-approves read-only `wiki` commands, and hard-blocks `wiki verify` and private-area access (`PreToolUse`):

```json
{
  "memory-wiki": {
    "SessionStart": [
      { "type": "command", "command": "~/.local/bin/wiki hook agy", "timeout": 5 }
    ],
    "PreInvocation": [
      { "type": "command", "command": "~/.local/bin/wiki hook agy", "timeout": 5 }
    ],
    "PreToolUse": [
      {
        "matcher": "run_command|run_workflow|read_file|write_file|edit_file|view_file|write_to_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir",
        "hooks": [
          { "type": "command", "command": "~/.local/bin/wiki hook agy", "timeout": 5 }
        ]
      }
    ]
  }
}
```

Claude Code supports the same guardrails, `now.md` injection (clearing the recall cache on `compact`/`clear`), and prompt recall with `wiki hook claude` on `SessionStart`, `UserPromptSubmit`, and `PreToolUse` (matcher `Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob`). When Claude Code's OS sandbox is enabled, deny reads/writes to private-area mountpoints (`personal`, `work`, `.vaults`, `.memory-wiki.local.yml`), set `MEMORY_WIKI_DEFAULT_ONLY=1` in Claude's `env`, and allow writes to `~/.local/share/memory-wiki` so `wiki capture` can commit drafts.

### Hermes Agent memory provider

`scripts/install.js` links `hermes/` into `$HERMES_HOME/plugins/memory-wiki` (`~/.hermes` by default). Select it as the one external memory provider; Hermes's built-in `MEMORY.md`/`USER.md` keep working beside it:

```sh
hermes config set memory.provider memory-wiki    # then restart Hermes
hermes memory status
```

The provider runs `node bin/wiki.js` from this checkout, so Node.js must be on Hermes's `PATH` (the desktop app bundles it). It puts `now.md` in the system prompt, recalls entries a prompt names once per session (a compressed, branched, or new conversation recalls afresh; Hermes shows a 🧠 memory-wiki line), and adds `wiki` and `wiki_capture` tools shaped like omp's, writing drafts as `hermes/<model>`. Every profile shares the one wiki, and its profile entry stands in for Hermes's `USER.md` (nomos turns the built-in `MEMORY.md`/`USER.md` stores off). `wiki dream` harvests the turns of every profile's local and direct-message sessions from its `state.db`, leaving out subagent, cron, and kanban runs, group chats, hidden sessions, rewound turns, compression summaries, and runtime notices.

Hermes reads and writes the default space only, as hosted harnesses do: the provider runs the CLI with `MEMORY_WIKI_DEFAULT_ONLY=1`, the CLI treats `HERMES_AGENT` (which Hermes sets for its child processes) as a hosted harness, and a `pre_tool_call` hook blocks `wiki verify` and private-area paths in `terminal`, `execute_code`, file, and search tool calls.

## What the wiki holds

A concept is one file. `wiki capture` writes four types, each to its own directory:

| `type` | Directory | Holds |
| --- | --- | --- |
| `Concept` | `concepts/` | A term, idea or piece of jargon and what it means here |
| `Entity` | `entities/` | A person, team, host, service, tool or repository |
| `Project` | `projects/` | Something being built or run |
| `Investigation` | `investigations/` | A question, what was tried and found, what is open |

An optional `now.md` at the bundle root (capped at 2,000 bytes) holds the small always-on working context injected at session start. Files of any other `type` are read like these. `description` is the one sentence a lookup or recall returns, `x-memory-wiki-aliases` (plus legacy `x-llm-wiki-aliases`) lists alternate names, and `sources` cites URLs, `<repo>/<path>` files (used by `wiki dream` drift checks; avoid leading `/` OS paths), or `session:<harness>/<id>`.

One entry, usually an `Entity` about you, can be your profile: add `x-memory-wiki-profile: true` to its frontmatter (then `wiki index`). Harnesses get a one-line pointer to it beside `now.md` and read it on demand when your background, circumstances, or preferences matter, and `wiki dream` folds durable facts about you into it. Like the rest of the default space, it is read by hosted models. `wiki lint` warns when more than one live entry carries the mark.

Prompt recall matches whole-word titles and aliases (not filenames), requires exact case for `<3`-character names and all-caps acronyms (1–2 character all-lowercase names never auto-recall), and skips entries defined as headings or bold bullets (`- **Title**: …`) in `now.md`. `wiki --help` lists every command.

## Drafts and verification

Whatever an agent writes is `status: draft`, with `generated` naming the actor. Drafts are found by `wiki lookup` and `wiki search` and recalled into prompts, always marked as drafts. Live agents capture explicit requests, corrections, and durable new terms without asking (leaving broader synthesis and drift checks to `wiki dream`); default-space writes refuse secrets and private-area links and warn on broken links, `[[wikilinks]]`, or `/` OS source paths.

Each write is its own commit in the wiki's Git repository, so you amend one by editing the file (then `wiki index`), reverting its commit, or deprecating it. Promote drafts with `wiki verify <id>`, triage pending drafts newest-first (verify or deprecate) with `wiki review`, or use `/wiki verify <id>` in omp. That records a `verified` event under your `human:` actor and sets `status: stable`.

When an agent revises a verified concept it returns to draft. Its earlier verification stays in the file as history and no longer counts, as OKF §5.3 requires. To retire a concept without deleting history, use `wiki deprecate <id> --superseded-by <path>`.

Every change is serialized with a lockfile and recorded as one Git commit in the wiki's repository, plus a `log.md` entry and regenerated `index.md` files. If Git refuses the commit, for example through a hook, the change is undone.

These commits are not signed, whatever `commit.gpgSign` says: they are made unattended, and a signature would say you wrote them. They use the wiki repository's Git identity, or `memory-wiki <memory-wiki@localhost>` where it has none. Your Git hooks run on them as on any commit.

## Syncing the default space and using Obsidian on mobile

The default space is a standard Git repository (private areas under `.vaults/`, `personal/`, and `work/` stay gitignored and use the encrypted WebDAV flow below). Point `origin` at a private Git host such as a tailnet Forgejo instance (which accepts unattended unsigned commits without triggering GitHub signed-push hooks), then run `wiki sync`:

```sh
wiki sync                        # fetch, merge/ff, auto-resolve index.md & log.md, reindex, push
wiki sync --pull                 # fetch & merge only (reindexes if remote edits arrived)
wiki sync --push                 # push only
wiki sync status                 # remote, ahead/behind, schedule, and last sync outcome
wiki sync schedule install       # macOS launchd agent: watches refs/heads (15s debounce) + 10m poll
wiki sync schedule uninstall
```

- `wiki sync` shares `.wiki-write.lock` with `wiki capture` and `wiki dream`, skips cleanly when the working tree has uncommitted changes, and aborts cleanly (never leaving conflict markers) if a concept file has a real merge conflict.
- Background `launchd` runs set `MEMORY_WIKI_DEFAULT_ONLY=1` and `GIT_TERMINAL_PROMPT=0`; use HTTPS with a scoped token in macOS Keychain (or an unattended SSH key) so pushes never block on interactive prompts.
- The schedules install LaunchAgents labeled `io.sowilo.memory-wiki.sync` and `io.sowilo.memory-wiki.dream`. Each runs through a script of the same name in `libexec/`, so **Login Items** lists the jobs by those names. Running `schedule install` again replaces an agent from before the rename, labeled `local.memory-wiki.*`.
- **Obsidian vault config:** Track `.obsidian/app.json` with `useMarkdownLinks: true`, `newLinkFormat: "relative"`, `propertiesInDocument: "hidden"`, and `userIgnoreFilters` for `personal/`, `work/`, and `AGENTS.md`. Gitignore `.obsidian/workspace*.json`, `.obsidian/cache`, `.obsidian/plugins/`, and `.trash/`.
- **Obsidian on iOS:** Clone the Forgejo repo in Working Copy (as an External Repository opened by Obsidian) or GitSync, paired with silent iOS Shortcuts automations on Obsidian open (Pull) and close (Commit & Push). Macs regenerate `index.md` automatically on the next `wiki sync`.

## Private areas

`.memory-wiki.yml` in the wiki names the private areas, `personal` and `work` by default. Each is an AES-256 encrypted sparse bundle under `.vaults/`, mounted at `<wiki>/<name>` while unlocked. Locked, the mountpoint is an empty directory: no file names and no text are on disk outside the image.

Each area's `passphrase` setting is a command that prints its passphrase. By default that is `op read` on an existing item in the 1Password `Private` vault (`llm-wiki personal` / `llm-wiki work`), so each unlock asks for your approval:

```sh
op item create --category password --vault Private --title 'llm-wiki work' \
  --generate-password='letters,digits,32'
wiki area create work
wiki area unlock work
wiki area lock work            # or: wiki area lock --all
```

- Every command — including `lint` and `index` — covers a private area only when it names it (`--area work` or `--area all`).
- Setting `MEMORY_WIKI_DEFAULT_ONLY=1` disables all private area reads, writes, unlocks, restores, and syncs in the CLI itself.
- Each area has its own Git repository, `index.md`, `log.md`, and `.gitattributes` (`log.md merge=union`) inside the image. The default space records nothing about it, and `wiki lint` reports any link from the default space into an area as an error.
- The area's repository sets `guard.exempt`, which a git-guard that supports it reads as "skip the term checks, refuse every push".

### Syncing and backing up private areas across Macs

Never sync `.vaults/*.sparsebundle` through live file sync (iCloud, Synology Drive, Syncthing) or copy an image while unlocked. Instead, each Mac keeps its own local sparse bundle and exchanges committed Git history (including binary attachments such as PDFs, SVGs, and PNGs) as per-host `age`-encrypted Git bundles (`<host>.bundle.age`) on a WebDAV server (such as a Synology NAS over Tailscale) or a local directory:

1. Generate an `age` keypair per area (`age-keygen`), store the private `AGE-SECRET-KEY-1...` in a custom `age_identity` field on the area's 1Password item, and add the public recipient and identity command to `.memory-wiki.yml`:

```yaml
areas:
  personal:
    image: .vaults/personal.sparsebundle
    size: 2g
    passphrase: [op, read, "op://Private/llm-wiki personal/password"]
    age_recipient: age1...
    age_identity: [op, read, "op://Private/llm-wiki personal/age_identity"]
```

2. Keep machine-local transport settings (such as your NAS WebDAV URL and credential command) in the gitignored `.memory-wiki.local.yml` so internal hostnames never enter your wiki Git repository:

```yaml
sync:
  remote: https://dsm.example.ts.net/memory-wiki
  username: memory-wiki
  password: [op, read, "op://Private/NAS memory-wiki WebDAV/password"]
```

3. Sync from an unlocked area, or sync as you lock:

```sh
wiki area sync personal          # fetch & merge peers, then upload <host>.bundle.age
wiki area lock --sync personal   # sync first, then lock
wiki area restore personal       # on a second Mac: create a fresh local image from the newest bundle
```

Exports encrypt to the public `age1...` recipient (no extra Touch ID prompt) and skip uploading when `HEAD` is unchanged. Peer bundles are decrypted only inside the mounted encrypted volume — never in `/tmp` — and `index.md` merge conflicts regenerate automatically. Back up the NAS share with Btrfs Snapshot Replication + Hyper Backup (or offsite snapshots) for 3-2-1 recovery.

### Only local models read them

Across harnesses, private areas are open only to a model that runs on this machine (a provider listed in `local_providers` answering on loopback, with every configured auxiliary role also local in `omp`):

- **Antigravity (`agy`) & Claude Code**: `PreToolUse` hooks block paths into private areas (including `..` traversals and ancestor-cwd relative paths), the wiki root while an area is unlocked, `wiki --area`, `wiki area unlock`, and `wiki verify`/`review`. The `wiki` CLI also enforces default-only access and blocks `verify`/`review` whenever hosted-agent environment variables (`ANTIGRAVITY_AGENT`, `HERMES_AGENT`, hosted `CLAUDECODE`) are present.
- **omp**: enforces the same `tool_call` guards, refuses private reads/writes on hosted models, tracks session taint, and withholds context if a tainted session switches to a hosted model.
- **Hermes Agent**: stays in the default space whatever model it runs, since gateways and auxiliary models can send context off the machine; its `pre_tool_call` hook applies the `agy`/Claude Code guards.

These are guardrails for cooperative agents, not a sandbox:

- While an area is unlocked, every process running as you can read it. Keep unlock windows short.
- A command that builds a private path dynamically at run time is not recognized.
- Use a dedicated all-local profile (`omp --profile private --offline --no-session` or `--session-dir` inside the unlocked area) for private work so transcripts and auxiliary roles stay local.

The Tern plugin searches unlocked private areas only through **Wiki: Look up private…** (window-only prompt and picker, opening entries in a preview). Its Carly functions and its search, entry, and review blocks read the default space only, since agents can read a block's surface.

### Verifying in Tern

- **Wiki: Review drafts** lists drafts and stale entries in a block.
- **Wiki: Look up…** opens a ranked default-space search picker over the focused pane (matching titles, aliases, `#tag` / `tag:` filters, descriptions, and full text, with type scopes, pinned `Synthesis` maps when browsing, and a live preview); choosing an entry opens it in a block beside the focused pane showing its text, trust, links both ways, and frontmatter.
- Entry and review blocks open beside the focused pane, in its tab.
- In omp, recall draws as a folded **Recall** row naming the entries; opened, each title links to its entry file. Following a link to a default-space entry file opens the entry block; a link with a line, such as the block's Open file, opens the editor.
- Both blocks verify and deprecate with `MEMORY_WIKI_HUMAN_CONFIRMED=1`: a click stands in for the terminal confirmation `wiki verify` asks for and records your `human` actor.

An agent that can click a block's buttons can therefore verify too, as can an agent that types into your terminal.

## Overnight dreaming (`wiki dream`)

`wiki dream` runs a single-pass off-hours consolidation over the default space (`MEMORY_WIKI_DEFAULT_ONLY=1`): it incrementally harvests non-tainted `omp`, Claude Code, Antigravity, Hermes Agent, and legacy Pi transcripts, redacts credential-like tokens, checks local `~/src/*` source drift and `wiki lint`, exits at zero cost on quiet nights, calls `omp --print --no-session --no-tools --no-extensions --no-skills --no-rules --no-context-files --no-title` (default `openai-codex/gpt-6.1-terra`), and applies validated draft writes, `now.md` refreshes (when missing or stale), and atomic commits.

```sh
wiki dream --dry-run --days 7   # preview consolidation over the past week without writing
wiki dream --now                # run immediately outside the 02:00–06:00 AC-power window
wiki dream status [--pull]      # role, last run digest (leaf: --pull fetches primary's summary), watermarks, launchd
wiki dream undo                 # git-revert the most recent dream batch
wiki dream schedule install     # install macOS launchd agent (03:15 & 05:00 local, or hourly for leaf)
```

For a multi-Mac fleet sharing a default-space Git hub (such as tailnet Forgejo), designate one always-on Mac as the primary dreamer in the shared `.memory-wiki.yml` (so that host runs as `primary` and every other Mac automatically runs as `leaf`), or override `dream.role` per host in `.memory-wiki.local.yml`:

```yaml
# In .memory-wiki.yml (shared across all Macs):
dream:
  primary: sigil
```

Leaf hosts push a single rolling orphan commit containing a scrubbed `digest.json` to `refs/dream/hosts/<host>` without touching `HEAD`, `main`, or Obsidian clients. The primary dreamer tracks per-host turn timestamps so each Mac's sessions consolidate once, and pushes its latest summary to `refs/dream/primary` for leaves to read with `wiki dream status` (fetched on leaf pushes or via `--pull`).

Override defaults per host in `.memory-wiki.local.yml` (`dream.role`, `dream.remote`, `dream.model`, `dream.thinking`, `dream.window`, `dream.slots`, `dream.exclude_paths`, `dream.repo_roots`, `dream.max_writes`; host name comes from `sync.host` or hostname).

## Develop

Toolchains come from `mise.toml` (Node.js, oxlint, `age` for the area-sync tests, Bun for the Obsidian plugin):

```sh
mise install
mise run install   # node scripts/install.js
mise run test      # full suite, including a macOS encrypted sparsebundle test
mise run lint
```
