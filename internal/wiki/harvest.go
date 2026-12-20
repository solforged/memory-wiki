package wiki

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	HarvestStateVer        = 1
	DefaultHarvestLookback = 24 * time.Hour
	MaxTurnRunes           = 4000
	MaxSessionRunes        = 24000
	DreamMarker            = "<!-- memo-dream -->"
)

// HarvestOptions configures deterministic transcript harvesting into spool/.
type HarvestOptions struct {
	HomeDir   string        // Override user home directory (defaults to os.UserHomeDir)
	StatePath string        // Override host-local cursor file (outside vault)
	Host      string        // Override host slug (defaults to short os.Hostname)
	Lookback  time.Duration // Max age for untracked files on first sight (<=0 disables cutoff)
	DryRun    bool          // Inspect without writing spool files or advancing state
	Now       time.Time
}

// HarvestResult reports what a Harvest run scanned and wrote.
type HarvestResult struct {
	BatchRelPath    string   // First batch written (convenience for single-batch runs)
	BatchRelPaths   []string // All batches written in this run
	FilesScanned    int
	SessionsHarvest int
	TurnsHarvested  int
	SkippedNoDream  int
	DryRun          bool
}

type harvestState struct {
	Version int                         `json:"version"`
	Files   map[string]harvestFileState `json:"files"`
}

type harvestFileState struct {
	Offset          int64  `json:"offset"`
	Size            int64  `json:"size"`
	ModTime         string `json:"mod_time"`
	SessionID       string `json:"session_id,omitempty"`
	Workspace       string `json:"workspace,omitempty"`
	WakeMode        string `json:"wake_mode,omitempty"`
	HasUserExplicit bool   `json:"has_user_explicit,omitempty"`
	NoDream         bool   `json:"no_dream,omitempty"`
}

type transcriptCandidate struct {
	harness string
	path    string
}

var (
	wakeHeaderRE = regexp.MustCompile(`Wiki memory \([^,]+,\s*mode:\s*(thin|rich)\)`)
	noDreamRE    = regexp.MustCompile(`(?i)(?:^|[\s(])#nodream(?:\b|$)`)
	claudeCmdRE  = regexp.MustCompile(`(?s)<command-name>(.*?)</command-name>.*?<command-args>(.*?)</command-args>`)
	pemBlockRE   = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	secretTokRE  = regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{24,}|ops_[A-Za-z0-9_-]{20,}|AGE-SECRET-KEY-[A-Z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b`)
)

// DefaultHarvestStatePath returns the host-local watermark file outside ~/wiki.
func DefaultHarvestStatePath(homeDir string) string {
	if xdg := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); xdg != "" {
		return filepath.Join(xdg, "memory-wiki", "harvest-state.json")
	}
	return filepath.Join(homeDir, ".local", "state", "memory-wiki", "harvest-state.json")
}

// Harvest scans unprocessed top-level transcripts from agy, omp, and claude-code,
// strips tool calls/outputs and secrets, and writes one immutable spool batch to
// <vaultDir>/spool/ before advancing the host-local cursor file.
func Harvest(vaultDir string, opts HarvestOptions) (HarvestResult, error) {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}

	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		var err error
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return HarvestResult{}, fmt.Errorf("resolve home directory: %w", err)
		}
	}

	statePath := strings.TrimSpace(opts.StatePath)
	if statePath == "" {
		statePath = DefaultHarvestStatePath(homeDir)
	}

	host := strings.TrimSpace(opts.Host)
	if host == "" {
		if hn, err := os.Hostname(); err == nil {
			host = strings.Split(hn, ".")[0]
		}
		if host == "" {
			host = "host"
		}
	}

	state, err := loadHarvestState(statePath)
	if err != nil {
		return HarvestResult{}, err
	}

	candidates := discoverTranscripts(homeDir)
	cutoff := time.Time{}
	if opts.Lookback > 0 {
		cutoff = now.Add(-opts.Lookback)
	}

	var res HarvestResult
	res.DryRun = opts.DryRun
	var sessions []HarvestedSession
	stateChanged := false

	for _, cand := range candidates {
		info, err := os.Stat(cand.path)
		if err != nil || info.IsDir() || info.Size() == 0 {
			continue
		}

		canon := canonicalPath(cand.path)
		prev, hadPrev := state.Files[canon]
		if !hadPrev && !cutoff.IsZero() && info.ModTime().Before(cutoff) {
			continue
		}
		if hadPrev && info.Size() == prev.Offset {
			continue
		}

		res.FilesScanned++
		nextState := prev
		if !hadPrev || info.Size() < prev.Offset {
			nextState = harvestFileState{}
		}

		raw, newOffset, err := readCompleteLinesFromOffset(cand.path, nextState.Offset)
		if err != nil {
			return res, fmt.Errorf("read %s: %w", cand.path, err)
		}
		if len(raw) == 0 {
			continue
		}

		var parsedTurns []HarvestedTurn
		switch cand.harness {
		case "agy":
			parsedTurns = parseAgyDelta(cand.path, raw, &nextState)
		case "omp":
			parsedTurns = parseOmpDelta(vaultDir, cand.path, raw, &nextState)
		case "claude":
			parsedTurns = parseClaudeDelta(vaultDir, cand.path, raw, &nextState)
		}

		if nextState.NoDream {
			nextState.Offset = newOffset
			nextState.Size = info.Size()
			nextState.ModTime = info.ModTime().UTC().Format(time.RFC3339)
			state.Files[canon] = nextState
			stateChanged = true
			res.SkippedNoDream++
			continue
		}
		if cand.harness == "agy" && !nextState.HasUserExplicit {
			nextState.Offset = newOffset
			nextState.Size = info.Size()
			nextState.ModTime = info.ModTime().UTC().Format(time.RFC3339)
			state.Files[canon] = nextState
			stateChanged = true
			continue
		}

		// If a live session just recorded a user prompt without an assistant
		// reply yet, wait for the next harvest instead of stranding the prompt.
		if len(parsedTurns) > 0 && parsedTurns[len(parsedTurns)-1].Role == "user" && now.Sub(info.ModTime()) < 2*time.Minute {
			continue
		}

		nextState.Offset = newOffset
		nextState.Size = info.Size()
		nextState.ModTime = info.ModTime().UTC().Format(time.RFC3339)
		state.Files[canon] = nextState
		stateChanged = true

		// On first sight, drop turns older than the lookback window when timestamped.
		if !hadPrev && !cutoff.IsZero() {
			parsedTurns = filterTurnsAfter(parsedTurns, cutoff)
		}

		sess, ok := buildHarvestedSession(cand.harness, nextState, parsedTurns)
		if !ok {
			continue
		}
		sessions = append(sessions, sess)
		res.SessionsHarvest++
		res.TurnsHarvested += len(sess.Turns)
	}

	sort.Slice(sessions, func(i, j int) bool {
		if sessions[i].StartedAt != sessions[j].StartedAt {
			return sessions[i].StartedAt < sessions[j].StartedAt
		}
		if sessions[i].Harness != sessions[j].Harness {
			return sessions[i].Harness < sessions[j].Harness
		}
		return sessions[i].SessionID < sessions[j].SessionID
	})

	if opts.DryRun {
		return res, nil
	}

	if len(sessions) > 0 {
		chunks := splitSessionBatches(sessions, MaxSpoolBatchB)
		hostSlug := sanitizeFileSlug(host)
		harvestedAt := now.UTC().Format(time.RFC3339)
		for _, chunk := range chunks {
			rel, err := WriteSpoolBatch(vaultDir, SpoolBatch{
				Version:     SpoolSchemaVer,
				Host:        hostSlug,
				HarvestedAt: harvestedAt,
				Sessions:    chunk,
			}, now)
			if err != nil {
				return res, err
			}
			res.BatchRelPaths = append(res.BatchRelPaths, rel)
		}
		if len(res.BatchRelPaths) > 0 {
			res.BatchRelPath = res.BatchRelPaths[0]
		}
	}

	if stateChanged {
		if err := saveHarvestState(statePath, state); err != nil {
			return res, err
		}
	}

	return res, nil
}

func discoverTranscripts(homeDir string) []transcriptCandidate {
	var out []transcriptCandidate

	// Antigravity: ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl
	agyBrain := filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain")
	if entries, err := os.ReadDir(agyBrain); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(agyBrain, e.Name(), ".system_generated", "logs", "transcript.jsonl")
			if info, err := os.Stat(p); err == nil && !info.IsDir() {
				out = append(out, transcriptCandidate{harness: "agy", path: p})
			}
		}
	}

	// omp: ~/.omp/agent/sessions/<project>/*.jsonl (top-level only; skip nested subagent dirs)
	out = append(out, discoverDepth2JSONL(filepath.Join(homeDir, ".omp", "agent", "sessions"), "omp")...)

	// Claude Code: ~/.claude/projects/<project>/*.jsonl (top-level only; skip nested subagent dirs)
	out = append(out, discoverDepth2JSONL(filepath.Join(homeDir, ".claude", "projects"), "claude")...)

	sort.Slice(out, func(i, j int) bool {
		if out[i].harness != out[j].harness {
			return out[i].harness < out[j].harness
		}
		return out[i].path < out[j].path
	})
	return out
}

func discoverDepth2JSONL(root, harness string) []transcriptCandidate {
	dirs, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []transcriptCandidate
	for _, d := range dirs {
		if !d.IsDir() || strings.HasPrefix(d.Name(), ".") {
			continue
		}
		sub := filepath.Join(root, d.Name())
		files, err := os.ReadDir(sub)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || strings.HasPrefix(f.Name(), ".") || !strings.HasSuffix(strings.ToLower(f.Name()), ".jsonl") {
				continue
			}
			out = append(out, transcriptCandidate{harness: harness, path: filepath.Join(sub, f.Name())})
		}
	}
	return out
}

func readCompleteLinesFromOffset(filePath string, offset int64) ([]byte, int64, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, offset, err
	}
	defer f.Close()

	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return nil, offset, err
		}
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, offset, err
	}
	lastNL := bytes.LastIndexByte(data, '\n')
	if lastNL < 0 {
		return nil, offset, nil
	}
	complete := data[:lastNL+1]
	return complete, offset + int64(len(complete)), nil
}

type agyStep struct {
	Source    string `json:"source"`
	Type      string `json:"type"`
	CreatedAt string `json:"created_at"`
	Content   string `json:"content"`
}

func parseAgyDelta(filePath string, raw []byte, st *harvestFileState) []HarvestedTurn {
	if st.SessionID == "" {
		// .../<conv-id>/.system_generated/logs/transcript.jsonl
		st.SessionID = filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(filePath))))
	}
	var turns []HarvestedTurn
	for _, line := range bytes.Split(raw, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var step agyStep
		if err := json.Unmarshal(line, &step); err != nil {
			continue
		}
		switch {
		case step.Type == "SYSTEM_MESSAGE":
			if strings.Contains(step.Content, DreamMarker) {
				st.NoDream = true
			}
			if st.WakeMode == "" {
				if m := wakeHeaderRE.FindStringSubmatch(step.Content); m != nil {
					st.WakeMode = m[1]
				}
			}
		case step.Source == "USER_EXPLICIT" && step.Type == "USER_INPUT":
			st.HasUserExplicit = true
			text := extractAgyUserRequest(step.Content)
			if containsNoDream(text) || strings.Contains(step.Content, DreamMarker) {
				st.NoDream = true
			}
			if cleaned := cleanTurnText(text); cleaned != "" {
				turns = append(turns, HarvestedTurn{
					Role:      "user",
					Timestamp: step.CreatedAt,
					Text:      cleaned,
				})
			}
		case step.Source == "MODEL" && step.Type == "PLANNER_RESPONSE":
			if cleaned := cleanTurnText(step.Content); cleaned != "" {
				turns = append(turns, HarvestedTurn{
					Role:      "assistant",
					Timestamp: step.CreatedAt,
					Text:      cleaned,
				})
			}
		}
	}
	return turns
}

func extractAgyUserRequest(raw string) string {
	const openTag = "<USER_REQUEST>"
	const closeTag = "</USER_REQUEST>"
	if start := strings.Index(raw, openTag); start >= 0 {
		body := raw[start+len(openTag):]
		if end := strings.Index(body, closeTag); end >= 0 {
			return strings.TrimSpace(body[:end])
		}
		return strings.TrimSpace(body)
	}
	if cut := strings.Index(raw, "<ADDITIONAL_METADATA>"); cut >= 0 {
		raw = raw[:cut]
	}
	return strings.TrimSpace(raw)
}

type ompEvent struct {
	Type      string      `json:"type"`
	ID        string      `json:"id"`
	Cwd       string      `json:"cwd"`
	Timestamp string      `json:"timestamp"`
	Message   *ompMessage `json:"message"`
}

type ompMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

func parseOmpDelta(vaultDir, filePath string, raw []byte, st *harvestFileState) []HarvestedTurn {
	if st.SessionID == "" {
		st.SessionID = strings.TrimSuffix(filepath.Base(filePath), filepath.Ext(filePath))
	}
	var turns []HarvestedTurn
	for _, line := range bytes.Split(raw, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var ev ompEvent
		if err := json.Unmarshal(line, &ev); err != nil {
			continue
		}
		if ev.Type == "session" {
			if ev.ID != "" {
				st.SessionID = ev.ID
			}
			if ev.Cwd != "" {
				st.Workspace = ev.Cwd
				st.WakeMode = string(DetectMode(vaultDir, ev.Cwd))
			}
			continue
		}
		if ev.Type != "message" || ev.Message == nil {
			continue
		}
		switch ev.Message.Role {
		case "user":
			text := extractContentText(ev.Message.Content)
			if containsNoDream(text) || strings.Contains(text, DreamMarker) {
				st.NoDream = true
			}
			if cleaned := cleanTurnText(text); cleaned != "" {
				turns = append(turns, HarvestedTurn{
					Role:      "user",
					Timestamp: ev.Timestamp,
					Text:      cleaned,
				})
			}
		case "assistant":
			text := extractContentText(ev.Message.Content)
			if cleaned := cleanTurnText(text); cleaned != "" {
				turns = append(turns, HarvestedTurn{
					Role:      "assistant",
					Timestamp: ev.Timestamp,
					Text:      cleaned,
				})
			}
		}
	}
	return turns
}

type claudeEvent struct {
	Type        string      `json:"type"`
	IsSidechain bool        `json:"isSidechain"`
	IsMeta      bool        `json:"isMeta"`
	Cwd         string      `json:"cwd"`
	SessionID   string      `json:"sessionId"`
	Timestamp   string      `json:"timestamp"`
	Message     *ompMessage `json:"message"`
}

func parseClaudeDelta(vaultDir, filePath string, raw []byte, st *harvestFileState) []HarvestedTurn {
	if st.SessionID == "" {
		st.SessionID = strings.TrimSuffix(filepath.Base(filePath), filepath.Ext(filePath))
	}
	var turns []HarvestedTurn
	for _, line := range bytes.Split(raw, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var ev claudeEvent
		if err := json.Unmarshal(line, &ev); err != nil {
			continue
		}
		if ev.IsSidechain || ev.IsMeta {
			continue
		}
		if ev.SessionID != "" {
			st.SessionID = ev.SessionID
		}
		if ev.Cwd != "" && st.Workspace == "" {
			st.Workspace = ev.Cwd
			st.WakeMode = string(DetectMode(vaultDir, ev.Cwd))
		}
		if ev.Message == nil {
			continue
		}
		switch ev.Type {
		case "user":
			text := strings.TrimSpace(extractContentText(ev.Message.Content))
			if m := claudeCmdRE.FindStringSubmatch(text); m != nil {
				text = strings.TrimSpace(m[1] + " " + m[2])
			} else if strings.HasPrefix(text, "<") {
				continue
			}
			if containsNoDream(text) || strings.Contains(text, DreamMarker) {
				st.NoDream = true
			}
			if cleaned := cleanTurnText(text); cleaned != "" {
				turns = append(turns, HarvestedTurn{
					Role:      "user",
					Timestamp: ev.Timestamp,
					Text:      cleaned,
				})
			}
		case "assistant":
			text := extractContentText(ev.Message.Content)
			if cleaned := cleanTurnText(text); cleaned != "" {
				turns = append(turns, HarvestedTurn{
					Role:      "assistant",
					Timestamp: ev.Timestamp,
					Text:      cleaned,
				})
			}
		}
	}
	return turns
}

type contentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// extractContentText extracts only visible text blocks (or plain string content),
// dropping thinking, toolCall, tool_use, tool_result, and media blocks.
func extractContentText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err == nil {
			return s
		}
		return ""
	}
	if trimmed[0] == '[' {
		var blocks []contentBlock
		if err := json.Unmarshal(trimmed, &blocks); err != nil {
			return ""
		}
		var parts []string
		for _, b := range blocks {
			if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, strings.TrimSpace(b.Text))
			}
		}
		return strings.Join(parts, "\n\n")
	}
	return ""
}

func containsNoDream(text string) bool {
	return noDreamRE.MatchString(text)
}

func cleanTurnText(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\r\n", "\n"))
	if s == "" {
		return ""
	}
	s = redactSecrets(s)
	return truncateRunes(s, MaxTurnRunes)
}

func redactSecrets(s string) string {
	s = pemBlockRE.ReplaceAllString(s, "[REDACTED PRIVATE KEY]")
	s = secretTokRE.ReplaceAllString(s, "[REDACTED SECRET]")
	return s
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return s
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	marker := "\n... [truncated] ...\n"
	markerLen := len([]rune(marker))
	if maxRunes <= markerLen+20 {
		return string(runes[:maxRunes])
	}
	head := (maxRunes - markerLen) * 2 / 3
	tail := maxRunes - markerLen - head
	return strings.TrimSpace(string(runes[:head])) + marker + strings.TrimSpace(string(runes[len(runes)-tail:]))
}

func filterTurnsAfter(turns []HarvestedTurn, cutoff time.Time) []HarvestedTurn {
	var out []HarvestedTurn
	for _, t := range turns {
		if ts, ok := parseTurnTime(t.Timestamp); ok && ts.Before(cutoff) {
			continue
		}
		out = append(out, t)
	}
	return out
}

func parseTurnTime(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func buildHarvestedSession(harness string, st harvestFileState, rawTurns []HarvestedTurn) (HarvestedSession, bool) {
	if len(rawTurns) == 0 {
		return HarvestedSession{}, false
	}

	// Merge consecutive turns of the same role (for example, assistant narration
	// emitted across multiple tool steps before the final reply).
	var merged []HarvestedTurn
	for _, t := range rawTurns {
		if len(merged) > 0 && merged[len(merged)-1].Role == t.Role {
			merged[len(merged)-1].Text = truncateRunes(merged[len(merged)-1].Text+"\n\n"+t.Text, MaxTurnRunes)
			if t.Timestamp != "" {
				merged[len(merged)-1].Timestamp = t.Timestamp
			}
			continue
		}
		merged = append(merged, t)
	}

	hasUser := false
	hasAssistant := false
	var startedAt, endedAt string
	for _, t := range merged {
		if t.Role == "user" && !isTrivialControlCommand(t.Text) {
			hasUser = true
		}
		if t.Role == "assistant" {
			hasAssistant = true
		}
		if t.Timestamp != "" {
			if startedAt == "" {
				startedAt = t.Timestamp
			}
			endedAt = t.Timestamp
		}
	}
	if !hasUser || !hasAssistant {
		return HarvestedSession{}, false
	}

	capped, truncated := capSessionTurns(merged, MaxSessionRunes)
	return HarvestedSession{
		Harness:   harness,
		SessionID: st.SessionID,
		Workspace: st.Workspace,
		WakeMode:  st.WakeMode,
		StartedAt: startedAt,
		EndedAt:   endedAt,
		Turns:     capped,
		Truncated: truncated,
	}, true
}

func isTrivialControlCommand(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "/clear", "/compact", "/exit", "/quit", "/help", "/status", "/model":
		return true
	default:
		return false
	}
}

func capSessionTurns(turns []HarvestedTurn, maxRunes int) ([]HarvestedTurn, bool) {
	total := 0
	for _, t := range turns {
		total += len([]rune(t.Text))
	}
	if total <= maxRunes || len(turns) <= 2 {
		return turns, false
	}

	// Keep the opening context and the newest turns when a long session exceeds
	// the session prose budget.
	headBudget := maxRunes / 3
	tailBudget := maxRunes - headBudget

	var head []HarvestedTurn
	used := 0
	headEnd := 0
	for i, t := range turns {
		n := len([]rune(t.Text))
		if len(head) > 0 && used+n > headBudget {
			break
		}
		head = append(head, t)
		used += n
		headEnd = i + 1
	}

	var tailRev []HarvestedTurn
	used = 0
	for i := len(turns) - 1; i >= headEnd; i-- {
		n := len([]rune(turns[i].Text))
		if len(tailRev) > 0 && used+n > tailBudget {
			break
		}
		tailRev = append(tailRev, turns[i])
		used += n
	}

	out := make([]HarvestedTurn, 0, len(head)+len(tailRev))
	out = append(out, head...)
	for i := len(tailRev) - 1; i >= 0; i-- {
		out = append(out, tailRev[i])
	}
	return out, len(out) < len(turns)
}

func splitSessionBatches(sessions []HarvestedSession, maxBytes int) [][]HarvestedSession {
	if maxBytes <= 0 || len(sessions) <= 1 {
		return [][]HarvestedSession{sessions}
	}
	var chunks [][]HarvestedSession
	var cur []HarvestedSession
	curBytes := 0
	for _, s := range sessions {
		raw, _ := json.Marshal(s)
		sz := len(raw)
		if len(cur) > 0 && curBytes+sz > maxBytes {
			chunks = append(chunks, cur)
			cur = nil
			curBytes = 0
		}
		cur = append(cur, s)
		curBytes += sz
	}
	if len(cur) > 0 {
		chunks = append(chunks, cur)
	}
	return chunks
}

func loadHarvestState(statePath string) (harvestState, error) {
	st := harvestState{
		Version: HarvestStateVer,
		Files:   make(map[string]harvestFileState),
	}
	raw, err := os.ReadFile(statePath)
	if errors.Is(err, os.ErrNotExist) {
		return st, nil
	}
	if err != nil {
		return st, fmt.Errorf("read harvest state %s: %w", statePath, err)
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return st, fmt.Errorf("parse harvest state %s: %w", statePath, err)
	}
	if st.Files == nil {
		st.Files = make(map[string]harvestFileState)
	}
	return st, nil
}

func saveHarvestState(statePath string, st harvestState) error {
	st.Version = HarvestStateVer
	dir := filepath.Dir(statePath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create harvest state directory: %w", err)
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal harvest state: %w", err)
	}
	raw = append(raw, '\n')

	tmp := fmt.Sprintf("%s.tmp.%d", statePath, os.Getpid())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("write temporary harvest state: %w", err)
	}
	if err := os.Rename(tmp, statePath); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("replace harvest state: %w", err)
	}
	return nil
}
