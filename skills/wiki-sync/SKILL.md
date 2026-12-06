---
name: wiki-sync
description: "Refreshes memory-wiki now.md and active Project entries from recent sessions, git history, and pull requests. Use when synchronizing the wiki with recent live work."
---

# Sync `memory-wiki`

Refresh `now.md` and active `Project` entries in `memory-wiki` from recent live evidence (default window: `24h`).

## Steps

1. Load the `memory-wiki` skill, then inspect current state with `wiki now`, `wiki recent`, and `wiki list --type Project` (or the `wiki` tool in omp).
2. Gather merged and open pull requests and active threads from the window using `gh` and `git log` across active repositories (plus `eval` `archive.sessions(project="*", since=...)` when running in omp).
3. Rewrite `now.md` (`wiki_capture` with `op: "now"` in omp, or `wiki now --set` in the shell) so it reflects the current stack and focus cleanly under 2,000 bytes; replace stale bullets instead of appending a changelog.
4. Update any active `Project` entry whose status, blockers, or active threads moved materially. Keep entries as drafts and never run `wiki verify` or `wiki review`.
5. Report what changed in `now.md`, which project entries were updated, and any stale items left for confirmation.
