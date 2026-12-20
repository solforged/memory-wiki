package wiki

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseGlossaryBulletsAndTables(t *testing.T) {
	body := `# Glossary

Intro sentence.

- ` + "`CAB`" + ` [exact]: Change Advisory Board; weekly approval gate for tier-0 deploys; see [cutover](../procedures/cutover.md).
- ` + "`fubar-sync`" + ` (` + "`fubar`" + `, ` + "`FUBAR sync`" + `): Legacy billing replicator bridging FooDB to BarQueue.
- **OR** [exact] — Operational Readiness checklist before launch.
- Plain non-glossary bullet: should be ignored.

` + "```markdown\n- `IGNORED`: Inside fenced code block.\n```" + `

| Term | Aliases | Description |
| --- | --- | --- |
| ` + "`LSM`" + ` | exact | Linux Security Module hook framework. |
| ` + "`ovnfs`" + ` | ` + "`overlay-nfs`" + ` | Copy-on-write agent checkout helper. |
`

	entries := ParseGlossaryEntries("entities/glossary.md", "wiki", body)
	if len(entries) != 5 {
		t.Fatalf("got %d entries, want 5: %+v", len(entries), entries)
	}

	if entries[0].Term != "CAB" || !entries[0].Triggers[0].Exact || entries[0].RelPath != "procedures/cutover.md" {
		t.Fatalf("unexpected CAB entry: %+v", entries[0])
	}
	if strings.HasSuffix(entries[0].Description, ";") {
		t.Fatalf("expected trailing punctuation trimmed before see-link: %q", entries[0].Description)
	}
	if entries[1].Term != "fubar-sync" || len(entries[1].Triggers) != 3 {
		t.Fatalf("unexpected fubar-sync entry: %+v", entries[1])
	}
	if entries[2].Term != "OR" || !entries[2].Triggers[0].Exact {
		t.Fatalf("unexpected OR entry: %+v", entries[2])
	}
	if entries[3].Term != "LSM" || !entries[3].Triggers[0].Exact {
		t.Fatalf("unexpected LSM table entry: %+v", entries[3])
	}
	if entries[4].Term != "ovnfs" || len(entries[4].Triggers) != 2 {
		t.Fatalf("unexpected ovnfs table entry: %+v", entries[4])
	}
}

func TestRecallAcronymsBoundariesBridgesAndDedupe(t *testing.T) {
	vault := filepath.Join(t.TempDir(), "wiki")
	seenDir := filepath.Join(t.TempDir(), "seen")
	now := time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)

	if _, err := Init(vault, now); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(vault, "procedures"), 0o755); err != nil {
		t.Fatal(err)
	}

	writeFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(vault, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writeFile("concepts/foo-service.md", `---
type: concept
status: stable
description: Internal ingestion pipeline for billing telemetry.
aliases:
  - FOO
  - foo-svc
---

# Foo service

Feeds events into [cutover pipeline](../procedures/cutover.md).
`)

	writeFile("concepts/bar-queue.md", `---
type: concept
status: stable
description: Ordered replay queue backing tier-0 settlements.
aliases:
  - bar-q
---

# Bar queue

Drained during [cutover pipeline](../procedures/cutover.md).
`)

	writeFile("procedures/cutover.md", `---
type: procedure
status: stable
description: Tier-0 production cutover runbook connecting Foo service and Bar queue.
aliases:
  - tier-0 cutover
---

# Cutover pipeline

Coordinates [Foo service](../concepts/foo-service.md) and [Bar queue](../concepts/bar-queue.md).
`)

	writeFile("concepts/retired.md", `---
type: concept
status: deprecated
description: Old term that should never recall.
aliases:
  - OLDTHING
---

# Retired
`)

	if _, err := AppendGlossaryTerm(vault, AddTermOptions{
		Term:        "OR",
		Description: "Operational Readiness review required before GA.",
		Exact:       true,
	}); err != nil {
		t.Fatalf("AppendGlossaryTerm OR: %v", err)
	}
	if _, err := AppendGlossaryTerm(vault, AddTermOptions{
		Term:        "CAB",
		Description: "Change Advisory Board approval gate.",
		Link:        "procedures/cutover.md",
	}); err != nil {
		t.Fatalf("AppendGlossaryTerm CAB: %v", err)
	}

	// Duplicate term must fail explicitly.
	if _, err := AppendGlossaryTerm(vault, AddTermOptions{
		Term:        "cab",
		Description: "Duplicate entry.",
	}); err == nil {
		t.Fatalf("expected error on duplicate glossary term")
	}

	// Lowercase "or", "cab", and "foo" must NOT trigger short ALL-CAPS acronyms;
	// substring "my-bar-q-test" must NOT trigger "bar-q"; deprecated must NOT fire.
	noHit, err := Recall(vault, "should we take a cab or call my-bar-q-test about OLDTHING?", RecallOptions{
		SessionID: "sess-1",
		SeenDir:   seenDir,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Recall no-hit: %v", err)
	}
	if len(noHit.Matches) != 0 || noHit.Text != "" {
		t.Fatalf("expected 0 matches on lowercase/substring/deprecated prompt, got: %+v", noHit)
	}

	// Exact acronyms + mixed-case alias should match and find the shared bridge page.
	res1, err := Recall(vault, "How does `FOO` interact with bar-q under OR?", RecallOptions{
		SessionID: "sess-1",
		SeenDir:   seenDir,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Recall turn 1: %v", err)
	}
	if len(res1.Matches) != 3 {
		t.Fatalf("turn 1 got %d matches, want 3: %+v", len(res1.Matches), res1.Matches)
	}
	if len(res1.Bridges) != 1 || res1.Bridges[0].RelPath != "procedures/cutover.md" {
		t.Fatalf("expected bridge procedures/cutover.md, got: %+v", res1.Bridges)
	}
	if !strings.Contains(res1.Text, "Related bridge:") || !strings.Contains(res1.Text, "procedures/cutover.md") {
		t.Fatalf("expected bridge in formatted recall:\n%s", res1.Text)
	}

	// Second turn in same session suppresses already-injected FOO/OR, while injecting
	// newly mentioned plural CABs cleanly.
	res2, err := Recall(vault, "Tell me more about FOO and CABs.", RecallOptions{
		SessionID: "sess-1",
		SeenDir:   seenDir,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Recall turn 2: %v", err)
	}
	if len(res2.Matches) != 1 || res2.Matches[0].Entry.Term != "CAB" {
		t.Fatalf("expected only newly mentioned CAB on turn 2, got: %+v", res2)
	}

	// Third turn with only previously seen terms emits empty recall.
	res3, err := Recall(vault, "Check FOO and CAB again.", RecallOptions{
		SessionID: "sess-1",
		SeenDir:   seenDir,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Recall turn 3: %v", err)
	}
	if len(res3.Matches) != 0 || res3.Text != "" {
		t.Fatalf("expected deduped empty recall on turn 3, got: %+v", res3)
	}

	// A different session gets the terms again cleanly.
	resOther, err := Recall(vault, "What is OR?", RecallOptions{
		SessionID: "sess-2",
		SeenDir:   seenDir,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Recall other session: %v", err)
	}
	if len(resOther.Matches) != 1 || resOther.Matches[0].Entry.Term != "OR" {
		t.Fatalf("expected OR in fresh session, got: %+v", resOther)
	}

	// Generated glossary must pass OKF v0.3 lint cleanly.
	findings, err := Lint(vault, now)
	if err != nil {
		t.Fatalf("Lint: %v", err)
	}
	if len(findings) != 0 {
		t.Fatalf("expected clean OKF lint after AppendGlossaryTerm, got: %v", findings)
	}
}

func TestRecallRepoLocalOverlayPrecedence(t *testing.T) {
	vault := filepath.Join(t.TempDir(), "wiki")
	repo := filepath.Join(t.TempDir(), "work-repo")
	now := time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)

	if _, err := Init(vault, now); err != nil {
		t.Fatal(err)
	}
	if _, err := AppendGlossaryTerm(vault, AddTermOptions{
		Term:        "CAB",
		Description: "Personal wiki definition.",
	}); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, ".agents"), 0o755); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(repo, "services", "billing")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	repoGlossary := "# Team glossary\n\n- `CAB`: Work repo Change Advisory Board override.\n- `ZORG`: Internal work deployment orchestrator.\n"
	if err := os.WriteFile(filepath.Join(repo, ".agents", "glossary.md"), []byte(repoGlossary), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Recall(vault, "How does CAB trigger ZORG?", RecallOptions{
		Cwd:      nested,
		NoDedupe: true,
		Now:      now,
	})
	if err != nil {
		t.Fatalf("Recall overlay: %v", err)
	}
	if len(res.Matches) != 2 {
		t.Fatalf("got %d matches, want 2: %+v", len(res.Matches), res.Matches)
	}
	if res.Matches[0].Entry.SourceScope != "repo" || !strings.Contains(res.Matches[0].Entry.Description, "Work repo") {
		t.Fatalf("expected repo overlay to override vault CAB, got: %+v", res.Matches[0])
	}
	if res.Matches[1].Entry.Term != "ZORG" || res.Matches[1].Entry.SourceScope != "repo" {
		t.Fatalf("expected repo ZORG match, got: %+v", res.Matches[1])
	}
}

func TestPromptHooksAgyAndClaude(t *testing.T) {
	vault := filepath.Join(t.TempDir(), "wiki")
	now := time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)
	if _, err := Init(vault, now); err != nil {
		t.Fatal(err)
	}
	if _, err := AppendGlossaryTerm(vault, AddTermOptions{
		Term:        "amarna",
		Description: "Bare-metal NixOS workstation running Hyprland and Secure Boot.",
	}); err != nil {
		t.Fatal(err)
	}

	// Redirect XDG_CACHE_HOME so dedupe state stays inside t.TempDir().
	t.Setenv("XDG_CACHE_HOME", t.TempDir())

	// agy PreInvocation invocationNum=0 injects systemMessage.
	var out bytes.Buffer
	agyTurn0 := `{"conversationId":"conv-1","invocationNum":0,"lastUserInput":"Check amarna firewall rules"}`
	if err := RunHookEvent("prompt", "agy", vault, strings.NewReader(agyTurn0), &out); err != nil {
		t.Fatalf("RunHookEvent agy turn 0: %v", err)
	}
	var agyOut agyHookOutput
	if err := json.Unmarshal(out.Bytes(), &agyOut); err != nil {
		t.Fatalf("invalid agy output %q: %v", out.String(), err)
	}
	if len(agyOut.InjectSteps) != 1 || agyOut.InjectSteps[0].SystemMessage == nil ||
		!strings.Contains(agyOut.InjectSteps[0].SystemMessage.SystemMessage, "amarna") {
		t.Fatalf("unexpected agy prompt hook output: %+v", agyOut)
	}

	// agy PreInvocation invocationNum=1 (mid-turn tool loop) must emit {}.
	out.Reset()
	agyTurn1 := `{"conversationId":"conv-2","invocationNum":1,"lastUserInput":"Check amarna firewall rules"}`
	if err := RunHookEvent("prompt", "agy", vault, strings.NewReader(agyTurn1), &out); err != nil {
		t.Fatalf("RunHookEvent agy invocationNum=1: %v", err)
	}
	if strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} for agy invocationNum=1, got %q", out.String())
	}

	// agy follow-up turn in conv-1 with same term must dedupe to {}.
	out.Reset()
	if err := RunHookEvent("prompt", "agy", vault, strings.NewReader(agyTurn0), &out); err != nil {
		t.Fatalf("RunHookEvent agy repeat: %v", err)
	}
	if strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} for repeated term in same conversation, got %q", out.String())
	}

	// Claude UserPromptSubmit injects hookSpecificOutput.additionalContext.
	out.Reset()
	clPrompt := `{"session_id":"cl-1","prompt":"Reboot amarna safely"}`
	if err := RunHookEvent("prompt", "claude", vault, strings.NewReader(clPrompt), &out); err != nil {
		t.Fatalf("RunHookEvent claude prompt: %v", err)
	}
	var clOut claudeHookOutput
	if err := json.Unmarshal(out.Bytes(), &clOut); err != nil {
		t.Fatalf("invalid claude output %q: %v", out.String(), err)
	}
	if clOut.HookSpecificOutput == nil ||
		clOut.HookSpecificOutput.HookEventName != "UserPromptSubmit" ||
		!strings.Contains(clOut.HookSpecificOutput.AdditionalContext, "amarna") {
		t.Fatalf("unexpected claude prompt hook output: %+v", clOut)
	}
}
