package wiki

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseDocumentAndTrustTier(t *testing.T) {
	raw := `---
type: investigation
status: stable
description: Evaluating OKF v0.3 for personal knowledge.
generated:
  by: agent/1.0
  at: "2026-12-10T10:00:00Z"
verified:
  - by: "machine:lint"
    at: "2026-12-09T10:00:00Z"
  - by: "human:sol"
    at: "2026-12-11T12:00:00Z"
stale_after: "2026-12-20T00:00:00Z"
x-custom: preserved
---

# Investigation

## Snapshot

Short summary.

` + "```markdown\n## Fake Heading Inside Fence\n```" + `

Still in Snapshot.

## Details

Deeper body.
`

	doc, err := ParseDocument("investigations/okf.md", []byte(raw))
	if err != nil {
		t.Fatalf("ParseDocument failed: %v", err)
	}
	if !doc.IsConcept() {
		t.Fatalf("expected document to be recognized as concept")
	}
	if doc.TrustTier() != TrustHumanReviewed {
		t.Fatalf("TrustTier = %q, want %q", doc.TrustTier(), TrustHumanReviewed)
	}
	if !doc.IsStale(time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("expected concept to be stale at stale_after boundary")
	}
	if doc.IsStale(time.Date(2026, 12, 19, 23, 59, 0, 0, time.UTC)) {
		t.Fatalf("expected concept to be fresh before stale_after")
	}

	snap := doc.Section("Snapshot")
	if !strings.Contains(snap, "Still in Snapshot.") || strings.Contains(snap, "Deeper body.") {
		t.Fatalf("unexpected Snapshot section:\n%s", snap)
	}

	// Unclosed frontmatter and non-mapping YAML must fail explicitly.
	if _, err := ParseDocument("bad.md", []byte("---\ntype: note\nno closing")); err == nil {
		t.Fatalf("expected error for unclosed frontmatter")
	}
	if _, err := ParseDocument("list.md", []byte("---\n- a\n- b\n---\nbody")); err == nil {
		t.Fatalf("expected error for non-mapping frontmatter")
	}
}

func TestInitIdempotentAndLintClean(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "wiki")
	now := time.Date(2026, 12, 19, 17, 0, 0, 0, time.UTC)

	created, err := Init(dir, now)
	if err != nil {
		t.Fatalf("Init: %v", err)
	}
	if len(created) != 4 {
		t.Fatalf("created = %v, want 4 starter files", created)
	}

	// Second Init must not overwrite existing files.
	if err := os.WriteFile(filepath.Join(dir, "user.md"), []byte("---\ntype: profile\n---\n\n## Snapshot\n\nCustom user.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	created2, err := Init(dir, now)
	if err != nil {
		t.Fatalf("second Init: %v", err)
	}
	if len(created2) != 0 {
		t.Fatalf("second Init recreated files: %v", created2)
	}

	findings, err := Lint(dir, now)
	if err != nil {
		t.Fatalf("Lint: %v", err)
	}
	if len(findings) != 0 {
		t.Fatalf("expected fresh vault to lint cleanly, got: %v", findings)
	}
}

func TestAppendDailyLogNoTrailingNewlineAndNoDotfiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "wiki")
	now := time.Date(2026, 12, 19, 9, 15, 0, 0, time.Local)

	if _, err := Init(dir, now); err != nil {
		t.Fatal(err)
	}

	// Simulate an Obsidian edit without a trailing newline.
	dailyPath := filepath.Join(dir, "daily", "2026-12-19.md")
	if err := os.WriteFile(dailyPath, []byte("# 2026-12-19\n\n- 08:30 Morning coffee"), 0o644); err != nil {
		t.Fatal(err)
	}

	rel, err := AppendDailyLog(dir, "Reviewed OKF\tv0.3\nspec", now)
	if err != nil {
		t.Fatalf("AppendDailyLog: %v", err)
	}
	if rel != "daily/2026-12-19.md" {
		t.Fatalf("rel = %q, want daily/2026-12-19.md", rel)
	}

	raw, err := os.ReadFile(dailyPath)
	if err != nil {
		t.Fatal(err)
	}
	want := "# 2026-12-19\n\n- 08:30 Morning coffee\n- 09:15 Reviewed OKF v0.3 spec\n"
	if string(raw) != want {
		t.Fatalf("daily log =\n%q\nwant:\n%q", string(raw), want)
	}

	// Concurrent appends must not lose lines or drop dotfiles into the synced vault.
	var wg sync.WaitGroup
	errs := make(chan error, 10)
	for i := range 10 {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			if _, err := AppendDailyLog(dir, "concurrent entry", now.Add(time.Duration(n)*time.Minute)); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent AppendDailyLog failed: %v", err)
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			t.Fatalf("unexpected dotfile %q inside synced vault", e.Name())
		}
	}
}

func TestDetectModeAndProgressiveWake(t *testing.T) {
	root := t.TempDir()
	vault := filepath.Join(root, "wiki")
	codeRepo := filepath.Join(root, "repo")
	codeSubdir := filepath.Join(codeRepo, "pkg", "sub")
	researchDir := filepath.Join(root, "research")

	for _, d := range []string{codeSubdir, researchDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(codeRepo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 19, 17, 0, 0, 0, time.UTC)
	if _, err := Init(vault, now); err != nil {
		t.Fatal(err)
	}

	userMD := `---
type: profile
status: stable
---

# User

## Snapshot

Systems engineer building NixOS and AI workflows.

## Interests

Ancient linguistics and long-form historical research.
`
	if err := os.WriteFile(filepath.Join(vault, "user.md"), []byte(userMD), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vault, "investigations", "epigraphy.md"), []byte("---\ntype: investigation\nstatus: draft\ndescription: OCR benchmarks for inscriptions.\n---\n\n# Epigraphy\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := AppendDailyLog(vault, "Read three papers on inscriptions", now); err != nil {
		t.Fatal(err)
	}

	if got := DetectMode(vault, codeSubdir); got != ModeThin {
		t.Fatalf("DetectMode(codeSubdir) = %q, want thin", got)
	}
	if got := DetectMode(vault, vault); got != ModeRich {
		t.Fatalf("DetectMode(vault) = %q, want rich", got)
	}
	if got := DetectMode(vault, researchDir); got != ModeRich {
		t.Fatalf("DetectMode(researchDir) = %q, want rich", got)
	}

	thin, err := RenderWake(vault, WakeOptions{Mode: ModeAuto, Cwd: codeSubdir, Now: now})
	if err != nil {
		t.Fatalf("RenderWake thin: %v", err)
	}
	if !strings.Contains(thin, "mode: thin") || !strings.Contains(thin, "Systems engineer") {
		t.Fatalf("thin wake missing snapshot:\n%s", thin)
	}
	if strings.Contains(thin, "Ancient linguistics") || strings.Contains(thin, "Read three papers") {
		t.Fatalf("thin wake leaked deep interests or daily logs:\n%s", thin)
	}

	rich, err := RenderWake(vault, WakeOptions{Mode: ModeAuto, Cwd: researchDir, Now: now})
	if err != nil {
		t.Fatalf("RenderWake rich: %v", err)
	}
	for _, want := range []string{"mode: rich", "Ancient linguistics", "Read three papers", "investigations/epigraphy.md"} {
		if !strings.Contains(rich, want) {
			t.Fatalf("rich wake missing %q:\n%s", want, rich)
		}
	}

	// Hard byte budget must never be exceeded.
	capped, err := RenderWake(vault, WakeOptions{Mode: ModeRich, MaxBytes: 240, Now: now})
	if err != nil {
		t.Fatalf("RenderWake capped: %v", err)
	}
	if len(capped) > 240 || !strings.Contains(capped, "truncated") {
		t.Fatalf("capped wake len=%d (want <=240 with notice):\n%s", len(capped), capped)
	}
}

func TestLintOKFConformanceRules(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "wiki")
	now := time.Date(2026, 12, 19, 17, 0, 0, 0, time.UTC)
	if _, err := Init(dir, now); err != nil {
		t.Fatal(err)
	}

	// Untyped daily file with wikilinks should be ignored by OKF lint.
	if err := os.WriteFile(filepath.Join(dir, "daily", "2026-12-19.md"), []byte("# 2026-12-19\n\n- 10:00 Scratch [[untyped]]\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Reserved log.md with type: must error.
	if err := os.WriteFile(filepath.Join(dir, "log.md"), []byte("---\ntype: changelog\n---\n\n# Log\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Concept with broken link, invalid status, bad timestamp, missing superseded_by, and wikilink.
	badConcept := `---
type: project
status: bogus
stale_after: "2026-12-19"
superseded_by: missing.md
---

# Bad Concept

See [broken](nope.md) and [[wikilink]] and ` + "`[[ignored-inline]]`" + `.
`
	if err := os.WriteFile(filepath.Join(dir, "projects", "bad.md"), []byte(badConcept), 0o644); err != nil {
		t.Fatal(err)
	}

	findings, err := Lint(dir, now)
	if err != nil {
		t.Fatalf("Lint: %v", err)
	}

	joined := make([]string, len(findings))
	for i, f := range findings {
		joined[i] = f.String()
	}
	all := strings.Join(joined, "\n")

	for _, needle := range []string{
		"log.md",
		"invalid status",
		"not RFC 3339",
		"superseded_by",
		"broken link",
		"[[wikilink]]",
	} {
		if !strings.Contains(all, needle) {
			t.Fatalf("lint output missing %q:\n%s", needle, all)
		}
	}
	if strings.Contains(all, "daily/2026-12-19.md") {
		t.Fatalf("lint should skip untyped daily notes:\n%s", all)
	}
}

func TestSearchAndHookGuards(t *testing.T) {
	root := t.TempDir()
	vault := filepath.Join(root, "wiki")
	repo := filepath.Join(root, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Unknown harness must error even when vault does not exist.
	var out bytes.Buffer
	if err := RunHook("bogus", vault, strings.NewReader(`{}`), &out); err == nil {
		t.Fatalf("expected error for unknown harness")
	}

	// Uninitialized vault fails open with {}.
	out.Reset()
	if err := RunHook("agy", vault, strings.NewReader(`{}`), &out); err != nil {
		t.Fatalf("RunHook uninitialized: %v", err)
	}
	if strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} for uninitialized vault, got %q", out.String())
	}

	now := time.Date(2026, 12, 19, 17, 0, 0, 0, time.UTC)
	if _, err := Init(vault, now); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vault, "projects", "nix.md"), []byte("---\ntype: project\nstatus: stable\nstale_after: \"2026-12-01T00:00:00Z\"\ndescription: Fleet config.\n---\n\n# Nix\n\nTailscale mesh.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	hits, total, err := Search(vault, SearchOptions{Query: "tailscale", TypeFilter: "project", StaleOnly: true, Now: now})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if total != 1 || len(hits) != 1 || hits[0].RelPath != "projects/nix.md" {
		t.Fatalf("unexpected search hits: %+v (total=%d)", hits, total)
	}

	// Claude SessionStart uses stdin cwd to pick thin mode inside repo.
	out.Reset()
	stdin := `{"source":"startup","cwd":` + jsonQuote(repo) + `}`
	if err := RunHook("claude", vault, strings.NewReader(stdin), &out); err != nil {
		t.Fatalf("RunHook claude: %v", err)
	}
	var cl claudeHookOutput
	if err := json.Unmarshal(out.Bytes(), &cl); err != nil {
		t.Fatalf("invalid claude JSON: %v", err)
	}
	if cl.HookSpecificOutput == nil || !strings.Contains(cl.HookSpecificOutput.AdditionalContext, "mode: thin") {
		t.Fatalf("expected thin mode for repo cwd, got: %+v", cl)
	}

	// Subagent guards for both harnesses emit {}.
	for _, tc := range []struct {
		harness string
		stdin   string
	}{
		{"claude", `{"agent_type":"Explore"}`},
		{"agy", `{"is_subagent":true}`},
		{"agy", `{"parent_conversation_id":"abc"}`},
	} {
		out.Reset()
		if err := RunHook(tc.harness, vault, strings.NewReader(tc.stdin), &out); err != nil {
			t.Fatalf("RunHook %s subagent: %v", tc.harness, err)
		}
		if strings.TrimSpace(out.String()) != "{}" {
			t.Fatalf("%s subagent expected {}, got %q", tc.harness, out.String())
		}
	}

	// MEMO_DISABLE=1 emits {}.
	t.Setenv("MEMO_DISABLE", "1")
	out.Reset()
	if err := RunHook("agy", vault, strings.NewReader(`{}`), &out); err != nil {
		t.Fatalf("RunHook disabled: %v", err)
	}
	if strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("disabled expected {}, got %q", out.String())
	}
}

func TestLintWithExternalLintersAndDailyExclusion(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "wiki")
	now := time.Date(2026, 12, 19, 17, 0, 0, 0, time.UTC)
	if _, err := Init(dir, now); err != nil {
		t.Fatal(err)
	}
	if _, err := AppendDailyLog(dir, "raw daily scratch should never be passed to external linters", now); err != nil {
		t.Fatal(err)
	}

	binDir := t.TempDir()
	argsLog := filepath.Join(t.TempDir(), "args.txt")
	valeCfg := filepath.Join(t.TempDir(), "vale.ini")
	if err := os.WriteFile(valeCfg, []byte("MinAlertLevel = suggestion\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	writeStub := func(name, script string) {
		p := filepath.Join(binDir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeStub("rumdl", `
printf 'rumdl:%s\n' "$*" >> `+argsLog+`
case "$*" in
  *--stdin*)
    cat >/dev/null
    printf '[{"file":"<stdin>","line":1,"column":4,"rule":"MD063","message":"Heading should use sentence case: '\''Personal Knowledge Wiki'\'' -> '\''Personal knowledge wiki'\''","severity":"warning"}]'
    exit 1
    ;;
  *)
    printf '[{"file":"user.md","line":7,"column":3,"rule":"MD063","message":"Heading should use sentence case","severity":"warning"}]'
    exit 1
    ;;
esac
`)
	writeStub("vale", `
printf 'vale:%s\n' "$*" >> `+argsLog+`
printf '{"user.md":[{"Line":1,"Check":"LLMTics.HeadingDensity","Message":"dense","Severity":"suggestion"},{"Line":5,"Check":"LLMTics.EmDash","Message":"too many dashes","Severity":"warning"}]}'
exit 0
`)
	writeStub("typos", `
printf 'typos:%s\n' "$*" >> `+argsLog+`
printf '{"type":"typo","path":"now.md","line_num":4,"byte_offset":0,"typo":"grey","corrections":["gray"]}\n'
exit 2
`)

	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("MEMO_VALE_CONFIG", valeCfg)

	findings, err := LintWithOptions(dir, LintOptions{Now: now, External: true})
	if err != nil {
		t.Fatalf("LintWithOptions: %v", err)
	}

	var sawRumdl, sawRumdlTitle, sawValeErr, sawValeWarn, sawTypos bool
	for _, f := range findings {
		switch {
		case strings.Contains(f.Message, "[rumdl/MD063] Heading") && f.Severity == SeverityError:
			sawRumdl = true
		case f.Path == "index.md" && f.Line == 3 && strings.Contains(f.Message, "[rumdl/MD063] Frontmatter title should use sentence case") && f.Severity == SeverityError:
			sawRumdlTitle = true
		case strings.Contains(f.Message, "[vale/LLMTics.EmDash]") && f.Severity == SeverityError:
			sawValeErr = true
		case strings.Contains(f.Message, "[vale/LLMTics.HeadingDensity]") && f.Severity == SeverityWarning:
			sawValeWarn = true
		case strings.Contains(f.Message, `[typos] "grey" should be gray`) && f.Severity == SeverityError:
			sawTypos = true
		}
	}
	if !sawRumdl || !sawRumdlTitle || !sawValeErr || !sawValeWarn || !sawTypos {
		t.Fatalf("missing expected external findings: %v", findings)
	}

	rawArgs, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawArgs), "daily/") {
		t.Fatalf("external linters must skip daily/ logs, got args:\n%s", string(rawArgs))
	}

	// Clean body rumdl output (empty stdout, exit 0) must still run frontmatter title check.
	writeStub("rumdl", `
case "$*" in
  *--stdin*)
    cat >/dev/null
    printf '[{"file":"<stdin>","line":1,"column":4,"rule":"MD063","message":"Heading should use sentence case: '\''Bad Title'\'' -> '\''Bad title'\''","severity":"warning"}]'
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`)
	findings2, err := LintWithOptions(dir, LintOptions{Now: now, External: true})
	if err != nil {
		t.Fatalf("LintWithOptions clean-body: %v", err)
	}
	foundTitleOnly := false
	for _, f := range findings2 {
		if f.Path == "index.md" && f.Line == 3 && strings.Contains(f.Message, "Frontmatter title should use sentence case") {
			foundTitleOnly = true
		}
	}
	if !foundTitleOnly {
		t.Fatalf("expected frontmatter title finding even when body rumdl exits 0: %v", findings2)
	}

	// Explicit config with missing binary must return an explicit error.
	t.Setenv("PATH", t.TempDir())
	if _, err := LintWithOptions(dir, LintOptions{Now: now, External: true}); err == nil {
		t.Fatalf("expected error when MEMO_VALE_CONFIG is set but vale is missing")
	}
}

func jsonQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
