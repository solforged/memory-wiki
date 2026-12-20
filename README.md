# memory-wiki (`memo`)

A lightweight Go CLI and Nix flake for a personal **Open Knowledge Format (OKF) v0.3** `llm-wiki` with progressive-disclosure session hooks for coding agents (`agy`, Claude Code, and `omp`).

Designed to sit directly on top of a plain Markdown vault synced via **Obsidian Sync** (desktop, Android, Termux, and `obsidian-headless`), with zero databases, zero background indexers, and zero custom Git merge machinery.

## Vault layout (OKF v0.3)

```text
~/wiki/
├── index.md           # Reserved OKF root index (okf_version: "0.3", no `type:`)
├── log.md             # Reserved OKF changelog (newest-first ## YYYY-MM-DD, no `type:`)
├── user.md            # OKF concept (type: profile) with `## Snapshot` for thin wake
├── now.md             # OKF concept (type: status, stale_after) for active focus
├── daily/             # Untyped daily activity and exploration logs (YYYY-MM-DD.md)
├── projects/          # OKF concepts (type: project)
├── concepts/          # OKF concepts (type: concept)
├── entities/          # OKF concepts (type: entity)
├── investigations/    # OKF concepts (type: investigation)
├── interests/         # OKF concepts (type: interest)
└── spool/             # Transient write-once JSON batches harvested for nightly dreaming
```

- **Thin vs. rich progressive disclosure:** `memo wake --mode auto` inspects the current working directory. Inside a code repository it injects only `user.md`'s `## Snapshot`, `now.md`, and the root `index.md` map (~150–300 tokens). Inside the wiki, `$HOME`, or a non-code workspace it injects full `user.md`, `now.md`, recent `daily/*.md` logs, and grouped concept summaries.
- **On-demand term recall:** `memo recall` (and `memo hook --event prompt`) matches unknown acronyms, procedures, and local entities in each user prompt against OKF frontmatter (`title`, `aliases`, `description`), `glossary.md` files, and any repo-local `.agents/glossary.md` overlay—injecting one-line glosses at most once per conversation without mutating the startup system prompt.
- **Obsidian compatibility:** Turn off `[[Wikilinks]]` and set Obsidian's link format to **Relative path to file** so every link stays valid CommonMark/OKF v0.3. `memo log` stores its advisory lock in `$TMPDIR`, keeping the synced vault free of dotfiles.

## Commands

```sh
memo init                                # Scaffold an OKF v0.3 vault at ~/wiki (or $MEMORY_DIR)
memo wake [--mode auto|thin|rich]        # Render bounded context for a session
memo recall [--cwd <dir>] [--session id] # Match glossary and concept terms for a prompt
memo term add [--exact] <term> <gloss>   # Append a term to entities/glossary.md
memo log "Finished OKF v0.3 migration"   # Append `- HH:MM ...` to daily/YYYY-MM-DD.md
memo lint [--strict] [--okf-only]        # Validate OKF v0.3 + rumdl (MD063), vale, and typos
memo status                              # Show concept counts, drafts, spool, stale, and un-tended days
memo search [--type project] [--stale] [regex]
memo harvest [--lookback 24h] [--dry-run] # Harvest agy/omp/claude transcripts into spool/
memo spool <list|render|prune> [flags]   # Inspect, render, or prune pending dream spool batches
memo hook [--event start|prompt] [--harness] <agy|claude> # Emit SessionStart or prompt-recall JSON
```

## Obsidian Sync & Termux

- **Headless / workstation sync:** Run `ob sync --path ~/wiki --continuous` via `obsidian-headless` as the sole sync client on a host, and disable Obsidian Desktop's built-in Sync plugin for that folder (Obsidian live-reloads disk changes automatically).
- **Android + Termux:** Sync the vault with the Android Obsidian app and point `MEMORY_DIR=~/storage/shared/<vault-path>` in Termux for one-line `memo log` captures.

## Development

```sh
nix develop -c go test ./...
nix flake check
```
