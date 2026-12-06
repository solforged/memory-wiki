---
name: park
description: "Checkpoints durable session findings, open PRs or issues, blockers, and next steps into memory-wiki as a draft Project or Investigation entry. Use when pausing, handing off, or parking a long session."
---

# Park session state

Save durable session state to `memory-wiki` before pausing, handing off, or compacting a long session.

## Steps

1. Load the `memory-wiki` skill, then look up any existing entry matching the topic, repository, issue, or investigation (`wiki` tool in omp, or `wiki lookup` / `wiki search` in the shell). If you will update an existing entry's body, read it first with `wiki show <id>` (`--body` replaces the entire body).
2. Create or update one concise draft entry (`wiki_capture` in omp, or `wiki capture` in the shell) holding only durable state — prefer updating the owning `Project` or creating a time-bounded `Investigation` with `stale_after` / `--stale-after` set about 14 days out (rather than minting permanent `Project` entries for sub-works or short-lived tasks):
   - current status and verified decisions or findings;
   - open pull requests, issues, and blockers with exact numbers and repositories;
   - deferred experiments or checks to revisit later;
   - saved diagram or artifact paths, if any (cite repo files in `sources` as `<repo>/<path>`, never bare `/` OS paths);
   - concrete next steps.
3. Never run `wiki verify` or `wiki review`, and never record credentials or private-area details in the default space.
4. When `context_notes` is available, replace it with a compact block (at most 20 lines) holding only the checkout or worktree path, branch, active PR or issue IDs, the wiki entry ID just updated, saved artifact paths, and the immediate next step.
5. Report the wiki entry ID, what was captured, and whether uncommitted changes remain in the checkout.
