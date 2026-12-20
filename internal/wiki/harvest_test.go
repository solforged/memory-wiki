package wiki

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHarvestMultiHarnessFilteringAndRedaction(t *testing.T) {
	root := t.TempDir()
	vault := filepath.Join(root, "wiki")
	home := filepath.Join(root, "home")
	repo := filepath.Join(root, "src", "glossa")
	statePath := filepath.Join(root, "state", "harvest.json")

	now := time.Date(2026, 12, 20, 7, 0, 0, 0, time.UTC)
	if _, err := Init(vault, now); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Antigravity: user chat in rich mode + subagent (must skip) + #nodream (must skip).
	agyParent := filepath.Join(home, ".gemini", "antigravity-cli", "brain", "conv-dune", ".system_generated", "logs", "transcript.jsonl")
	writeFileWithTime(t, agyParent, strings.Join([]string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-12-20T06:46:19Z","content":"<USER_REQUEST>\nwhat is the Golden Path in Dune? token ghp_1234567890abcdefghijklmno\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>"}`,
		`{"step_index":1,"source":"SYSTEM_SDK","type":"SYSTEM_MESSAGE","created_at":"2026-12-20T06:46:19Z","content":"Wiki memory (/Users/admin/wiki, mode: rich):"}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-20T06:46:25Z","thinking":"hidden","content":"Leto II prevents human extinction via the Scattering and Siona genes."}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","created_at":"2026-12-20T06:46:26Z","content":"raw tool output should never appear"}`,
	}, "\n")+"\n", now)

	agySubagent := filepath.Join(home, ".gemini", "antigravity-cli", "brain", "conv-sub", ".system_generated", "logs", "transcript.jsonl")
	writeFileWithTime(t, agySubagent, strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","created_at":"2026-12-20T06:47:00Z","content":"You are a subagent."}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-20T06:47:05Z","content":"Subagent reply."}`,
	}, "\n")+"\n", now)

	agyNoDream := filepath.Join(home, ".gemini", "antigravity-cli", "brain", "conv-private", ".system_generated", "logs", "transcript.jsonl")
	writeFileWithTime(t, agyNoDream, strings.Join([]string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-12-20T06:48:00Z","content":"<USER_REQUEST>\n#nodream keep this off the wiki\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-20T06:48:05Z","content":"Understood."}`,
	}, "\n")+"\n", now)

	// 2. omp: top-level repo session (strip toolCall/toolResult/thinking) + nested subagent (skip).
	ompSession := filepath.Join(home, ".omp", "agent", "sessions", "-src-glossa", "session-1.jsonl")
	writeFileWithTime(t, ompSession, strings.Join([]string{
		`{"type":"session","id":"omp-1","cwd":` + jsonQuote(repo) + `,"timestamp":"2026-12-20T06:10:00Z"}`,
		`{"type":"message","timestamp":"2026-12-20T06:11:00Z","message":{"role":"user","content":[{"type":"text","text":"Why pin fnox 1.54.0?"}]}}`,
		`{"type":"message","timestamp":"2026-12-20T06:11:05Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"secret"},{"type":"toolCall","name":"bash","arguments":{"command":"cat .env"}}]}}`,
		`{"type":"message","timestamp":"2026-12-20T06:11:06Z","message":{"role":"toolResult","content":[{"type":"text","text":"SECRET_TOOL_OUTPUT"}]}}`,
		`{"type":"message","timestamp":"2026-12-20T06:11:10Z","message":{"role":"assistant","content":[{"type":"text","text":"Pinned fnox 1.54.0 for --only support on Darwin and Linux."}]}}`,
	}, "\n")+"\n", now)

	ompNested := filepath.Join(home, ".omp", "agent", "sessions", "-src-glossa", "subagents", "sub.jsonl")
	writeFileWithTime(t, ompNested, `{"type":"message","timestamp":"2026-12-20T06:12:00Z","message":{"role":"user","content":"subagent"}}`+"\n", now)

	// 3. Claude Code: top-level session (skip sidechain/meta/injected tags) + old file outside lookback.
	claudeSession := filepath.Join(home, ".claude", "projects", "-wiki", "cl-1.jsonl")
	writeFileWithTime(t, claudeSession, strings.Join([]string{
		`{"type":"user","cwd":` + jsonQuote(vault) + `,"sessionId":"cl-1","timestamp":"2026-12-20T06:20:00Z","message":{"role":"user","content":"<local-command-caveat>injected</local-command-caveat>"}}`,
		`{"type":"user","isSidechain":true,"cwd":` + jsonQuote(vault) + `,"sessionId":"cl-1","timestamp":"2026-12-20T06:20:01Z","message":{"role":"user","content":"sidechain"}}`,
		`{"type":"user","cwd":` + jsonQuote(vault) + `,"sessionId":"cl-1","timestamp":"2026-12-20T06:20:02Z","message":{"role":"user","content":"Compare Stoic and Epicurean ethics."}}`,
		`{"type":"assistant","cwd":` + jsonQuote(vault) + `,"sessionId":"cl-1","timestamp":"2026-12-20T06:20:10Z","message":{"role":"assistant","content":[{"type":"tool_use","name":"Read"},{"type":"text","text":"Stoics treat virtue as the sole good; Epicureans center ataraxia."}]}}`,
	}, "\n")+"\n", now)

	claudeOld := filepath.Join(home, ".claude", "projects", "-wiki", "cl-old.jsonl")
	writeFileWithTime(t, claudeOld, strings.Join([]string{
		`{"type":"user","cwd":` + jsonQuote(vault) + `,"sessionId":"cl-old","timestamp":"2026-12-01T00:00:00Z","message":{"role":"user","content":"ancient prompt"}}`,
		`{"type":"assistant","cwd":` + jsonQuote(vault) + `,"sessionId":"cl-old","timestamp":"2026-12-01T00:00:05Z","message":{"role":"assistant","content":[{"type":"text","text":"ancient reply"}]}}`,
	}, "\n")+"\n", now.Add(-72*time.Hour))

	// Dry-run must report counts without creating spool files or state.
	dry, err := Harvest(vault, HarvestOptions{
		HomeDir:   home,
		StatePath: statePath,
		Host:      "hyperion",
		Lookback:  24 * time.Hour,
		DryRun:    true,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Harvest dry-run: %v", err)
	}
	if dry.SessionsHarvest != 3 || dry.SkippedNoDream != 1 {
		t.Fatalf("dry-run = %+v, want 3 sessions and 1 #nodream skipped", dry)
	}
	if entries, _ := ListSpool(vault); len(entries) != 0 {
		t.Fatalf("dry-run wrote spool batches: %+v", entries)
	}

	// Real harvest writes one spool batch and updates cursor state.
	res, err := Harvest(vault, HarvestOptions{
		HomeDir:   home,
		StatePath: statePath,
		Host:      "hyperion",
		Lookback:  24 * time.Hour,
		Now:       now,
	})
	if err != nil {
		t.Fatalf("Harvest: %v", err)
	}
	if res.SessionsHarvest != 3 || res.BatchRelPath == "" {
		t.Fatalf("Harvest result = %+v, want 3 sessions and non-empty batch path", res)
	}

	rendered, included, err := RenderSpool(vault, nil, 0)
	if err != nil {
		t.Fatalf("RenderSpool: %v", err)
	}
	if len(included) != 1 || included[0] != res.BatchRelPath {
		t.Fatalf("included = %v, want [%s]", included, res.BatchRelPath)
	}
	for _, want := range []string{
		"Golden Path in Dune",
		"[REDACTED SECRET]",
		"mode=rich",
		"Pinned fnox 1.54.0",
		"mode=thin",
		"Stoics treat virtue",
	} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("rendered spool missing %q:\n%s", want, rendered)
		}
	}
	for _, forbid := range []string{
		"ghp_1234567890",
		"raw tool output",
		"SECRET_TOOL_OUTPUT",
		"Subagent reply",
		"keep this off the wiki",
		"sidechain",
		"ancient prompt",
		"ADDITIONAL_METADATA",
	} {
		if strings.Contains(rendered, forbid) {
			t.Fatalf("rendered spool leaked forbidden text %q:\n%s", forbid, rendered)
		}
	}

	// Immediate second harvest finds nothing new.
	res2, err := Harvest(vault, HarvestOptions{
		HomeDir:   home,
		StatePath: statePath,
		Host:      "hyperion",
		Lookback:  24 * time.Hour,
		Now:       now.Add(time.Minute),
	})
	if err != nil {
		t.Fatalf("second Harvest: %v", err)
	}
	if res2.SessionsHarvest != 0 || res2.BatchRelPath != "" {
		t.Fatalf("expected 0 new sessions on second harvest, got %+v", res2)
	}
}

func TestHarvestIncrementalMidTurnGuardAndSpoolLifecycle(t *testing.T) {
	root := t.TempDir()
	vault := filepath.Join(root, "wiki")
	home := filepath.Join(root, "home")
	statePath := filepath.Join(root, "state", "harvest.json")

	t0 := time.Date(2026, 12, 20, 7, 0, 0, 0, time.UTC)
	if _, err := Init(vault, t0); err != nil {
		t.Fatal(err)
	}

	sessPath := filepath.Join(home, ".omp", "agent", "sessions", "-wiki", "live.jsonl")
	initial := strings.Join([]string{
		`{"type":"session","id":"live-1","cwd":` + jsonQuote(vault) + `,"timestamp":"2026-12-20T06:55:00Z"}`,
		`{"type":"message","timestamp":"2026-12-20T06:56:00Z","message":{"role":"user","content":"First question"}}`,
		`{"type":"message","timestamp":"2026-12-20T06:56:10Z","message":{"role":"assistant","content":[{"type":"text","text":"First answer"}]}}`,
	}, "\n") + "\n"
	writeFileWithTime(t, sessPath, initial, t0)

	r1, err := Harvest(vault, HarvestOptions{HomeDir: home, StatePath: statePath, Host: "hyperion", Lookback: 24 * time.Hour, Now: t0})
	if err != nil || r1.SessionsHarvest != 1 {
		t.Fatalf("first harvest failed: res=%+v err=%v", r1, err)
	}

	// User sends a follow-up while model is still generating (mtime 10s ago):
	// harvest must defer advancing the cursor so the prompt is not stranded.
	t1 := t0.Add(time.Minute)
	pendingPrompt := initial + `{"type":"message","timestamp":"2026-12-20T07:00:50Z","message":{"role":"user","content":"Follow-up question"}}` + "\n"
	writeFileWithTime(t, sessPath, pendingPrompt, t1.Add(-10*time.Second))

	rMid, err := Harvest(vault, HarvestOptions{HomeDir: home, StatePath: statePath, Host: "hyperion", Lookback: 24 * time.Hour, Now: t1})
	if err != nil {
		t.Fatalf("mid-turn harvest: %v", err)
	}
	if rMid.SessionsHarvest != 0 {
		t.Fatalf("mid-turn harvest should defer unanswered live prompt, got %+v", rMid)
	}

	// Assistant finishes replying: next harvest must capture ONLY the new pair.
	t2 := t1.Add(30 * time.Second)
	completed := pendingPrompt + `{"type":"message","timestamp":"2026-12-20T07:01:20Z","message":{"role":"assistant","content":[{"type":"text","text":"Follow-up answer"}]}}` + "\n"
	writeFileWithTime(t, sessPath, completed, t2)

	r2, err := Harvest(vault, HarvestOptions{HomeDir: home, StatePath: statePath, Host: "hyperion", Lookback: 24 * time.Hour, Now: t2})
	if err != nil || r2.SessionsHarvest != 1 || r2.BatchRelPath == r1.BatchRelPath {
		t.Fatalf("follow-up harvest failed: res=%+v err=%v", r2, err)
	}

	batch2, err := ReadSpoolBatch(vault, r2.BatchRelPath)
	if err != nil {
		t.Fatalf("ReadSpoolBatch: %v", err)
	}
	if len(batch2.Sessions) != 1 || len(batch2.Sessions[0].Turns) != 2 {
		t.Fatalf("expected 1 session with 2 delta turns, got %+v", batch2.Sessions)
	}
	if batch2.Sessions[0].Turns[0].Text != "Follow-up question" || batch2.Sessions[0].Turns[1].Text != "Follow-up answer" {
		t.Fatalf("unexpected delta turns: %+v", batch2.Sessions[0].Turns)
	}

	// Status and wake must report pending spool count and draft concept count.
	if err := os.WriteFile(filepath.Join(vault, "concepts", "golden-path.md"), []byte("---\ntype: concept\nstatus: draft\ndescription: Dune motif.\n---\n\n# Golden path\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, err := Status(vault, t2)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.PendingSpoolBatches != 2 || len(st.DraftConcepts) != 1 || st.DraftConcepts[0] != "concepts/golden-path.md" {
		t.Fatalf("unexpected status: %+v", st)
	}
	wake, err := RenderWake(vault, WakeOptions{Mode: ModeRich, Now: t2})
	if err != nil {
		t.Fatalf("RenderWake: %v", err)
	}
	if !strings.Contains(wake, "1 draft concept(s) awaiting review") || !strings.Contains(wake, "2 pending spool batch(es)") {
		t.Fatalf("wake missing draft/spool signals:\n%s", wake)
	}

	// Prune must reject path traversal and delete only explicitly named batches.
	if _, err := PruneSpool(vault, []string{"../user.md"}); err == nil {
		t.Fatalf("expected error on spool path traversal")
	}
	pruned, err := PruneSpool(vault, []string{r1.BatchRelPath})
	if err != nil || pruned != 1 {
		t.Fatalf("PruneSpool = %d, err=%v; want 1", pruned, err)
	}
	remaining, err := ListSpool(vault)
	if err != nil || len(remaining) != 1 || remaining[0].RelPath != r2.BatchRelPath {
		t.Fatalf("remaining spool = %+v, err=%v; want only %s", remaining, err, r2.BatchRelPath)
	}

	// RenderSpool with a tight maxBytes budget returns only the subset of batches
	// that fit so later batches stay queued rather than being silently dropped.
	b3, err := WriteSpoolBatch(vault, SpoolBatch{
		Host:        "amarna",
		HarvestedAt: t2.Add(time.Minute).UTC().Format(time.RFC3339),
		Sessions: []HarvestedSession{{
			Harness:   "omp",
			SessionID: "big-sess",
			Turns: []HarvestedTurn{
				{Role: "user", Text: strings.Repeat("a", 400)},
				{Role: "assistant", Text: strings.Repeat("b", 400)},
			},
		}},
	}, t2.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	_, subset, err := RenderSpool(vault, nil, 500)
	if err != nil {
		t.Fatalf("RenderSpool bounded: %v", err)
	}
	if len(subset) != 1 || subset[0] == b3 && len(remaining) == 0 {
		t.Fatalf("expected bounded render to include 1 of 2 batches, got %v", subset)
	}
}

func writeFileWithTime(t *testing.T, p, content string, mtime time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}
