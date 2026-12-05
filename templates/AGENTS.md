# Maintaining this wiki

This directory is an [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) v0.3 bundle. This file has no `type`, so it is not a concept.

## What goes where

| `type` | Directory | Holds |
| --- | --- | --- |
| `Concept` | `concepts/` | A term, idea or piece of jargon and what it means here |
| `Entity` | `entities/` | A person, team, host, service, tool or repository |
| `Project` | `projects/` | Something being built or run: its goal, state and parts |
| `Investigation` | `investigations/` | A question, what was tried, what was found, what is open |

`now.md` (optional, capped at 2,000 bytes) holds the small always-on working context: current stack and active focus bullets, with `stale_after` frontmatter and no `type`.

`personal/` and `work/` are private areas with the same layout inside. They are encrypted disk images, empty while locked. A private concept may link to the default space. Nothing in the default space links into a private area or mentions what it holds.

## Rules

- Read with `wiki lookup <name>`, `wiki search <words>`, `wiki show <id>`, `wiki recent`, and `wiki now`. They report each concept's status, trust tier and staleness; say so when you rely on a draft, unverified or stale concept.
- Write with `wiki capture`, `wiki deprecate`, or `wiki now --set`, which keep `index.md` and `log.md` current and commit atomically. Pass `--by <producer>/<model>`. Run `wiki show <id>` before passing `--body` on an update (`--body` replaces the whole body; lists append unless `--replace-lists` is passed).
- Only a person verifies. Everything `wiki capture` writes is `status: draft`, and editing a `stable` entry demotes it back to `draft` — don't edit `stable` entries for cosmetic tweaks. Never run `wiki verify` or `wiki review`, and never write `verified` or `status: stable` yourself.
- One canonical file per tool/host/service/repo (`Entity`), term/convention (`Concept`), top-level codebase (`Project`), or bounded question/decision (`Investigation`). Fold sub-works, host-specific config quirks, and policy decisions into the owning entry; keep scratchpads and transient PR/task state in the repo (or set `stale_after` on temporary checkpoints).
- Use the short canonical noun a prompt will mention as `title`, put the definition in `description` (one sentence — what lookup and recall return), and list other names in `x-memory-wiki-aliases` (1–2 character all-lowercase names never auto-recall; all-caps acronyms match case-sensitively).
- Link concepts with relative Markdown links, such as `[git-guard](../entities/git-guard.md)`. `[[wikilinks]]` are not links in OKF.
- Record provenance in `sources` using URLs (`https://...`), repo-relative file paths (`<repo>/<path>`), or `session:<harness>/<id>` — never bare OS paths starting with `/`. Set `stale_after` when a review date or checkpoint expiry is known.
- To retire a concept, run `wiki deprecate <id> --superseded-by <path>` (keeping the file with `status: deprecated`).
- Keep keys you do not know. Do not reformat frontmatter you did not change.
