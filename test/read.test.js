import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  concepts,
  describe,
  findConcept,
  findProfile,
  formatNowContext,
  formatRecall,
  formatSummary,
  lint,
  lookup,
  readNow,
  readRecent,
  recall,
  scan,
  search,
} from "../src/index.js";
import { conceptLinks, extractLinks, resolveTarget } from "../src/links.js";
import { staleness, trustTier } from "../src/okf.js";
import { NOW, concept, tempWiki } from "./helpers.js";

test("only current verification events give the trust tier (§5.3)", () => {
  const human = { by: "human:ada", at: "2026-06-25T09:00:00Z" };
  const process = { by: "process:nightly", at: "2026-06-26T02:00:00Z" };
  assert.equal(trustTier({}), "unverified");
  assert.equal(trustTier({ verified: human }), "human-reviewed", "a bare mapping is one event");
  assert.equal(trustTier({ verified: [process] }), "machine-confirmed");
  assert.equal(
    trustTier({ verified: [{ by: "team:finance", at: human.at }] }),
    "machine-confirmed",
  );
  const rewritten = { generated: { by: "agent/1", at: "2026-06-25T12:00:00Z" } };
  assert.equal(trustTier({ ...rewritten, verified: [human] }), "unverified");
  assert.equal(trustTier({ ...rewritten, verified: [human, process] }), "machine-confirmed");
  assert.equal(trustTier({ verified: [{ by: "human:ada" }] }), "unverified", "an event needs at");
  assert.equal(
    trustTier({ generated: { by: "agent/1", at: "yesterday" }, verified: [human] }),
    "unverified",
    "an unreadable change time leaves no event provably current",
  );
});

test("stale_after that does not parse is never fresh (§5.5)", () => {
  const now = NOW.getTime();
  assert.equal(staleness({}, now), false);
  assert.equal(staleness({ stale_after: "" }, now), false);
  assert.equal(
    staleness({ stale_after: "2026-11-21" }, now),
    true,
    "a date is the start of that day, UTC",
  );
  assert.equal(staleness({ stale_after: "2026-11-22" }, now), false);
  assert.equal(staleness({ stale_after: "2026-11-21T13:00:00+02:00" }, now), true);
  assert.equal(staleness({ stale_after: "2026-11-22T00:00:00" }, now), "malformed", "no offset");
  assert.equal(staleness({ stale_after: "next week" }, now), "malformed");
});

test("which files are concepts (§3.1, §3.2)", (t) => {
  const { root, config } = tempWiki(t, {
    "index.md": "---\ntype: Concept\n---\n",
    "README.md": "# No frontmatter\n",
    "now.md": '---\nstale_after: "2026-12-01"\n---\n\n* Current focus.\n',
    "notes/untyped.md": "---\ntitle: No type\n---\n",
    "notes/kept.md": "---\ntype: Concept\n---\n",
    "notes/diagram.png": "",
    ".hidden/secret.md": "---\ntype: Concept\n---\n",
    "notes/.draft.md": "---\ntype: Concept\n---\n",
  });
  const outside = path.join(root, "..", `${path.basename(root)}-outside.md`);
  fs.writeFileSync(outside, "---\ntype: Concept\ntitle: Outside\n---\n");
  t.after(() => fs.rmSync(outside));
  fs.symlinkSync(outside, path.join(root, "notes", "escape.md"));

  const { files, problems } = scan(root, config);
  const kinds = Object.fromEntries(files.map((file) => [file.rel, file.kind]));
  assert.deepEqual(kinds, {
    "README.md": "page",
    "index.md": "index",
    "notes/diagram.png": "asset",
    "notes/kept.md": "concept",
    "notes/untyped.md": "page",
    "now.md": "page",
  });
  assert.deepEqual(problems, [
    { rel: "notes/escape.md", problem: "symbolic link leaves the bundle root" },
  ]);
  assert.equal(concepts(root, config)[0].title, "kept", "a missing title comes from the file name");
});

test("links resolve from the file or from the bundle root (§6)", () => {
  const from = "concepts/a.md";
  assert.deepEqual(resolveTarget("b.md", from), { kind: "internal", rel: "concepts/b.md" });
  assert.deepEqual(resolveTarget("../entities/c.md#top", from), {
    kind: "internal",
    rel: "entities/c.md",
  });
  assert.deepEqual(resolveTarget("/entities/my%20c.md", from), {
    kind: "internal",
    rel: "entities/my c.md",
  });
  assert.deepEqual(resolveTarget("../../elsewhere.md", from), { kind: "outside" });
  assert.deepEqual(resolveTarget("https://example.com/x.md", from), { kind: "url" });
  assert.deepEqual(resolveTarget("#section", from), { kind: "self" });
});

test("code, footnotes and wikilinks are not links (§6.1)", () => {
  const markdown = [
    "See [one](one.md) and ![shot](img/shot.png), `[not](code.md)`.",
    "A [reference link][ref], a [[wikilink]], a claim.[^src]",
    "```",
    "[fenced](fenced.md)",
    "```",
    "[ref]: <two.md>",
    "[^src]: A footnote, not a definition",
  ].join("\n");
  assert.deepEqual(
    extractLinks(markdown).map((link) => link.target),
    ["one.md", "img/shot.png", "two.md"],
  );
});

test("conceptLinks lists the concepts a body links to and the ones linking back", (t) => {
  const { root, config } = tempWiki(t, {
    "projects/wiki.md": concept(
      "type: Project\ntitle: Wiki",
      "Uses [Tern](../entities/tern), [itself](wiki.md), [docs](https://example.com) and [gone](../entities/gone.md).\n",
    ),
    "entities/tern.md": concept("type: Entity\ntitle: Tern", "Hosts the [wiki plugin](/projects/wiki.md).\n"),
    "concepts/other.md": concept("type: Concept\ntitle: Other", "Mentions [Tern](../entities/tern.md).\n"),
  });
  const files = concepts(root, config);
  const byId = (id) => files.find((file) => file.id === id);
  assert.deepEqual(conceptLinks(files, byId("projects/wiki")), {
    links: [{ id: "entities/tern", title: "Tern" }],
    backlinks: [{ id: "entities/tern", title: "Tern" }],
  });
  assert.deepEqual(
    conceptLinks(files, byId("entities/tern")).backlinks.map((brief) => brief.id).sort(),
    ["concepts/other", "projects/wiki"],
  );
});

const GLOSSARY = {
  "concepts/sparse-bundle.md": concept(
    "type: Concept\ntitle: Sparse bundle\ndescription: A disk image kept as band files.\nx-memory-wiki-aliases: [sparsebundle]\ntags: [macos, disk]",
    "Made with hdiutil.\n",
  ),
  "concepts/ci.md": concept("type: Concept\ntitle: Continuous integration\nx-llm-wiki-aliases: CI"),
  "concepts/map.md": concept("type: Concept\ntitle: MAP\ndescription: Managed Agent Protocol."),
  "entities/pi.md": concept("type: Entity\ntitle: Pi\ndescription: Local coding harness."),
  "entities/git-guard.md": concept(
    "type: Entity\ntitle: git-guard\ndescription: Keeps listed terms out of repositories.\nstatus: draft",
  ),
  "concepts/old.md": concept(
    "type: Concept\ntitle: Band file\ndescription: Legacy disk image term.\nstatus: deprecated\nsuperseded_by: sparse-bundle.md",
  ),
};

test("lookup matches titles and both current and legacy aliases", (t) => {
  const { root, config } = tempWiki(t, GLOSSARY);
  const files = concepts(root, config);
  const ids = (term) => lookup(files, term).exact.map((file) => file.id);
  assert.deepEqual(ids("SPARSE-BUNDLE"), ["concepts/sparse-bundle"]);
  assert.deepEqual(ids("sparsebundle"), ["concepts/sparse-bundle"]);
  assert.deepEqual(ids("Git Guard"), ["entities/git-guard"]);
  assert.deepEqual(ids("ci"), ["concepts/ci"], "legacy x-llm-wiki-aliases scalar still loads");
  const near = lookup(files, "sparse bundel");
  assert.deepEqual(near.exact, []);
  assert.equal(near.candidates[0].id, "concepts/sparse-bundle", "a typo still finds the name");
});

test("recall returns stable and draft concepts, respects acronym case, and skips entries explained in now.md", (t) => {
  const { root, config } = tempWiki(t, {
    ...GLOSSARY,
    "concepts/bundle.md": concept("type: Concept\ntitle: Bundle"),
  });
  const files = concepts(root, config);
  const ids = (text, opts) => recall(files, text, opts).map((file) => file.id);
  assert.deepEqual(ids("Is a sparse bundle encrypted?"), ["concepts/sparse-bundle"]);
  assert.deepEqual(ids("ship the bundle"), ["concepts/bundle"]);
  assert.deepEqual(ids("does git-guard run here"), ["entities/git-guard"], "drafts are recalled");
  assert.match(formatRecall(recall(files, "git-guard").map((file) => describe(file))), /git-guard \(Entity, unverified, draft\)/);
  assert.deepEqual(ids("what is a band file"), [], "deprecated concepts are not recalled");
  assert.deepEqual(ids("the CI is red"), ["concepts/ci"]);
  assert.deepEqual(ids("ci sono due file"), [], "a two-letter name needs its capitals");
  assert.deepEqual(ids("map over the array"), [], "a 3-letter all-caps acronym needs its capitals");
  assert.deepEqual(ids("use MAP for tools"), ["concepts/map"]);
  const withShortLower = concepts(
    tempWiki(t, {
      "concepts/short.md": concept(
        "type: Concept\ntitle: Short term\nx-memory-wiki-aliases: [sb, Xi]",
      ),
    }).root,
    config,
  );
  assert.deepEqual(
    recall(withShortLower, "mention sb here").map((file) => file.id),
    [],
    "1-2 char all-lowercase aliases never auto-recall",
  );
  assert.deepEqual(
    recall(withShortLower, "mention Xi here").map((file) => file.id),
    ["concepts/short"],
    "short names with capitals match verbatim",
  );
  assert.deepEqual(
    ids("Is a sparse bundle encrypted?", { nowText: "## Stack\n\n* **Sparse bundle**: encrypted image." }),
    [],
    "already explained in now.md",
  );
  assert.deepEqual(ids("bundles and sparsebundles"), [], "names match whole words");
});

test("lookup and recall index bullet definitions from type: Glossary files and let dedicated concepts win", (t) => {
  const { root, config } = tempWiki(t, {
    ...GLOSSARY,
    "glossary.md": concept(
      "type: Glossary\ntitle: Glossary\ndescription: Short definitions.",
      [
        "# Glossary",
        "",
        "* **Cobalt** (CobaltA, `CobaltB`): Release train for desktop builds.",
        "* **PRR** (Production readiness): Launch readiness review.",
        "* **Sparse bundle** (sb): Short glossary duplicate that the concept page overrides.",
        "",
        "```markdown",
        "* **Ignored**: Inside a code fence.",
        "```",
        "",
      ].join("\n"),
    ),
  });
  const files = concepts(root, config);

  const cobalt = lookup(files, "cobalta");
  assert.equal(cobalt.exact.length, 1);
  assert.equal(cobalt.exact[0].id, "glossary#cobalt");
  assert.equal(cobalt.exact[0].description, "Release train for desktop builds.");
  assert.deepEqual(cobalt.exact[0].aliases, ["CobaltA", "CobaltB"]);
  assert.equal(findConcept(files, root, cobalt.exact[0].id)?.id, "glossary");

  // Dedicated concept beats a glossary bullet of the same name.
  assert.deepEqual(
    lookup(files, "sparse bundle").exact.map((file) => file.id),
    ["concepts/sparse-bundle"],
  );
  // Alias unique to the glossary still resolves via the glossary bullet.
  assert.deepEqual(
    lookup(files, "sb").exact.map((file) => file.id),
    ["glossary#sparse-bundle"],
  );

  const hits = recall(files, "Ship PRR on CobaltB with a sparse bundle and Ignored");
  assert.deepEqual(
    hits.map((file) => file.id),
    ["glossary#prr", "glossary#cobalt", "concepts/sparse-bundle"],
  );
  assert.match(
    formatRecall(hits.map((file) => describe(file))),
    /Cobalt \(Glossary, unverified\): Release train for desktop builds\. \[glossary#cobalt\]/,
  );
  // All-caps and capitalized single-word glossary entries require verbatim case match;
  // multi-word phrases remain case-insensitive, and the glossary container does not self-recall.
  assert.deepEqual(recall(files, "run prr stats on cobalt and check the glossary"), []);
  assert.deepEqual(
    recall(files, "Check production readiness on Cobalt").map((file) => file.id),
    ["glossary#prr", "glossary#cobalt"],
  );
});

test("search uses word boundaries for short terms, supports multiple tags, and demotes deprecated", (t) => {
  const { root, config } = tempWiki(t, {
    ...GLOSSARY,
    "projects/backup.md": concept(
      "type: Project\ntitle: Backups\ntags: [macos]",
      "Uses a sparse bundle over a pipe on the NAS.\n",
    ),
  });
  const files = concepts(root, config);
  const found = search(files, "sparse bundle");
  assert.deepEqual(
    found.map((result) => result.file.id),
    ["concepts/sparse-bundle", "projects/backup"],
  );
  assert.equal(found[1].snippet, "Uses a sparse bundle over a pipe on the NAS.");
  assert.deepEqual(
    search(files, "pi").map((result) => result.file.id),
    ["entities/pi"],
    'short word "pi" does not match "pipe"',
  );
  assert.deepEqual(
    search(files, "bundle", { type: "project" }).map((result) => result.file.id),
    ["projects/backup"],
  );
  assert.deepEqual(
    search(files, "", { tags: ["macos", "disk"] }).map((result) => result.file.id),
    ["concepts/sparse-bundle"],
  );
  assert.deepEqual(
    search(files, "disk image").map((result) => result.file.id),
    ["concepts/sparse-bundle", "concepts/old"],
    "active entries rank ahead of deprecated ones",
  );
});

test("describe and formatSummary surface status, tier, staleness, superseded_by, generated, and revision", (t) => {
  const { root, config } = tempWiki(t, {
    "concepts/a.md": concept(
      'type: Concept\ntitle: A\nstatus: deprecated\nsuperseded_by: b.md\nstale_after: "2026-01-01"\ngenerated: { by: "omp/test", at: "2026-01-01T00:00:00Z" }\nverified: { by: "human:ada", at: "2026-01-01" }',
    ),
  });
  const info = describe(concepts(root, config)[0], NOW.getTime());
  assert.equal(info.status, "deprecated");
  assert.equal(info.tier, "human-reviewed");
  assert.equal(info.stale, true);
  assert.equal(info.superseded_by, "b.md");
  assert.equal(info.generated_by, "omp/test");
  assert.equal(info.generated_at, "2026-01-01T00:00:00Z");
  assert.match(info.revision, /^[0-9a-f]{16}$/);
  assert.match(formatSummary(info), /superseded_by: b\.md/);
});

test("readNow and readRecent load now.md and log.md", (t) => {
  const { root, config } = tempWiki(t, {
    "now.md": '---\nstale_after: "2026-11-20"\n---\n\n## Stack\n\n* Hyperion macOS.\n',
    "log.md": "# Update Log\n\n## 2026-11-21\n\n* **Creation**: Added A.\n\n## 2026-11-20\n\n* **Init**: Created.\n",
  });
  const pages = readNow(root, config, { now: NOW.getTime() });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].ref, "now.md");
  assert.equal(pages[0].stale, true);
  assert.match(pages[0].revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(readRecent(root, config, { limit: 1 }), [
    { area: "default", date: "2026-11-21", entry: "**Creation**: Added A." },
  ]);
});

test("the live profile entry gets a pointer even without now.md, and lint flags extra or malformed markers", (t) => {
  const { root, config } = tempWiki(t, {
    "entities/aaa-old.md": concept(
      "type: Entity\ntitle: Old Ada\ndescription: Before.\nstatus: deprecated\nx-memory-wiki-profile: true",
    ),
    "entities/ada.md": concept("type: Entity\ntitle: Ada\ndescription: The user.\nx-memory-wiki-profile: true"),
    "entities/zed.md": concept("type: Entity\ntitle: Zed\ndescription: Another.\nx-memory-wiki-profile: true"),
    "entities/yes.md": concept('type: Entity\ntitle: Yes\ndescription: Quoted.\nx-memory-wiki-profile: "yes"'),
  });
  const profile = findProfile(concepts(root, config));
  assert.equal(profile.id, "entities/ada");

  assert.equal(formatNowContext([]), "");
  assert.match(formatNowContext([], { profile: profile.id }), /`entities\/ada`: read it with `wiki show entities\/ada`/);
  assert.match(
    formatNowContext([], { mode: "tools", profile: profile.id }),
    /`entities\/ada`: read it with the `wiki` tool \(`op: "show"`\).*`wiki_capture`/,
  );

  const warnings = lint(root, config, { now: NOW.getTime() })
    .filter((finding) => finding.level === "warning" && finding.message.includes("x-memory-wiki-profile"))
    .map(({ rel, message }) => `${rel}: ${message}`);
  assert.deepEqual(warnings, [
    "entities/yes.md: x-memory-wiki-profile is \"yes\"; only true marks the user's profile",
    "entities/zed.md: x-memory-wiki-profile also marks entities/ada.md, which is the user's profile",
  ]);
});

test("lint separates non-conformance from maintenance findings and checks now.md", (t) => {
  const { root, config } = tempWiki(
    t,
    {
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "log.md": "# Log\n\n## 21 Nov 2026\n\n* something\n",
      "now.md": '---\nstale_after: "2020-01-01"\n---\n\n* Old focus.\n',
      "concepts/index.md": "---\ntitle: nope\n---\n",
      "concepts/broken.md": "---\ntype: [unclosed\n---\n",
      "concepts/twice.md": "---\ntype: Concept\ntype: Entity\n---\n",
      "concepts/a.md": concept(
        'type: Concept\ntitle: A\ndescription: First.\nstale_after: "2020-01-01"\nverified: { by: "human:ada" }',
        "[gone](missing.md) [b](b.md) [secret](../work/concepts/x.md) [out](../../x.md)\n",
      ),
      "concepts/b.md": concept(
        "type: Concept\ntitle: B\ndescription: Second.\nx-memory-wiki-aliases: [A]",
      ),
      "stray.md": "no frontmatter\n",
    },
    { areas: { work: { passphrase: ["true"] } } },
  );
  const found = lint(root, config, { now: NOW.getTime() }).map(
    ({ level, rel, message }) => `${level} ${rel}: ${message.replace(/ \(§.*/, "")}`,
  );
  const expected = [
    'error concepts/a.md: line 1: link "../work/concepts/x.md" leads from the default space into a private area',
    "error concepts/broken.md: frontmatter:",
    "error concepts/index.md: only the bundle-root index.md may have frontmatter",
    "error concepts/twice.md: frontmatter: Map keys must be unique",
    'error log.md: date heading "21 Nov 2026" is not YYYY-MM-DD',
    'warning concepts/a.md: line 1: link "missing.md" has no target',
    'warning concepts/a.md: line 1: link "../../x.md" leaves the bundle root',
    "warning concepts/a.md: stale since 2020-01-01: check it again",
    "warning concepts/a.md: verified[0] needs by and at, so it is ignored",
    'warning concepts/b.md: "A" also names concepts/a.md',
    "warning now.md: stale since 2020-01-01: refresh now.md",
    "warning stray.md: not a concept: no frontmatter type",
    "info concepts/a.md: no other concept links here",
  ];
  for (const line of expected) {
    assert.ok(
      found.some((entry) => entry.startsWith(line)),
      `missing: ${line}\n${found.join("\n")}`,
    );
  }
  assert.equal(found.length, expected.length, found.join("\n"));
});
