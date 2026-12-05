---
name: memory-wiki
description: Look up or record what a name, term, project, current focus, or past investigation means in the user's memory-wiki, their long-term memory. Use before guessing at unfamiliar jargon, and when asked to remember something.
---

# memory-wiki

The user keeps an [OKF](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) v0.3 wiki of Markdown files, by default in `~/.local/share/memory-wiki` (`wiki root` prints it). It holds four kinds of concept plus an optional `now.md` (current stack and focus, under 2,000 bytes):

| `type` | Holds |
| --- | --- |
| `Concept` | A term, idea or piece of jargon and what it means here |
| `Entity` | A person, team, host, service, tool or repository |
| `Project` | Something being built or run: its goal, state and parts |
| `Investigation` | A question, what was tried, what was found, what is open |

## Read

Use the `wiki` tool in omp when you have one; otherwise run `wiki` through your shell tool. Antigravity, Claude Code, and omp already inject `now.md` at session start and recall named entries automatically on each turn.

In omp's bash, `wiki` runs the omp tool, not this CLI, and takes the name as a flag: `wiki lookup --query <name>`, `wiki search --query <words>`, `wiki show --query <id>`. Run `wiki --help` before the first call. Everywhere else:

```sh
wiki lookup <name>            # exact title or alias; near names when there is none
wiki search <words>           # full text with snippets; --type T --tag TAG --status S --stale
wiki show <id>                # one concept with its text, e.g. wiki show concepts/sparse-bundle
wiki list --type Project      # also: --tag TAG --status draft --stale --limit N
wiki recent                   # newest log.md entries
wiki now                      # current stack and focus (now.md)
wiki status                   # entry counts, drafts, stale count, and area states
wiki lint                     # conformance, links, and staleness check
```

Every result carries a status, a trust tier, and a stale mark when its review date has passed:

- `draft`: written but not confirmed by the user. `deprecated`: kept for history; follow `superseded_by`.
- `unverified`, `machine-confirmed`, `human-reviewed`: who confirmed the current text.

Say so when an answer rests on a draft, unverified or stale concept. When the wiki and the repository or the user disagree, the wiki is the stale one: follow them and update it.

## Write

Record something when the user asks you to remember it, and record corrections and durable new entities or vocabulary without asking first; the user amends the wiki by hand when they disagree. Leave broader cross-session synthesis and drift checks to overnight `wiki dream`. Use `wiki_capture` in omp when you have one; otherwise:

```sh
wiki capture --type Concept --title 'Sparse bundle' \
  --description 'A macOS disk image kept as a directory of band files.' \
  --alias sparsebundle --tag macos --source memory-wiki/README.md \
  --body-file - <<'EOF'
Body Markdown here. Link related concepts with relative links such as
[git-guard](../entities/git-guard.md).
EOF

wiki capture --id concepts/sparse-bundle --description '…' --alias sparse-image
wiki capture --type Investigation --title 'Sync latency' --stale-after 2026-12-19 \
  --description 'Open check on Forgejo push latency.' --body '…'
wiki deprecate concepts/old-name --superseded-by sparse-bundle.md
wiki now --set <<'EOF'
## Stack
...
EOF
```

- Pass `--by <producer>/<model>` when you know it; otherwise `wiki` infers the harness when possible.
- **Look up and read before updating:** run `wiki lookup` first so you update an existing entry instead of adding a duplicate. Always run `wiki show <id>` before passing `--body` / `--body-file` on an update (`--body` replaces the entire body; omit it when only updating `description` or lists).
- **One canonical entry per thing:** give each tool, app, host, service, or repo one `Entity`, each term or convention one `Concept`, each top-level codebase one `Project`, and each bounded question or decision one `Investigation`. Fold sub-works, host quirks, and policy choices into the owning entry instead of minting new files.
- **Skip transient scratchpads:** keep per-work build logs, commit SHAs, and transient PR/branch state in the repo, or set `--stale-after` on temporary checkpoints.
- **Short recallable titles and aliases:** use the short canonical noun a prompt will actually mention, or add concise aliases. Prompt recall matches titles and aliases (not filenames); 1–2 character all-lowercase names never auto-recall, and all-caps acronyms match case-sensitively.
- **`--description` is one sentence:** it is all that a lookup or recall returns. Put detail in the body.
- **`--source` format:** use URLs (`https://...`), repo-relative file paths (`<repo>/<path>`, e.g. `dotfiles/hosts/README.md`, which feeds `wiki dream` drift detection), or `session:<harness>/<id>`. Never pass bare OS paths starting with `/` (OKF treats leading `/` as bundle-root-relative).
- On update (`--id`), `--alias`, `--tag`, and `--source` **append** to existing lists by default (pass `--replace-lists` only when intentionally replacing them).
- Link related concepts in the body with relative Markdown links, such as `[git-guard](../entities/git-guard.md)` — never `[[wikilinks]]`.
- **Preserve verified entries:** everything you write is a `draft`, and editing a `stable` entry demotes it back to `draft` — don't edit `stable` entries for cosmetic tweaks. Only the user verifies: never run `wiki verify` or `wiki review`, and never write `verified` or `status: stable` into a file.
- Never record credentials, keys, or tokens (default-space `wiki capture` refuses secret patterns and links into private areas).

## Private areas

`personal` and `work` are encrypted areas that the user unlocks. They are readable only while unlocked and only by a model that runs on the user's machine; a session on a hosted model is refused. Do not try to unlock one, read its directory, or pass `--area` to reach it from such a session. Nothing about a private area goes into the default space.
