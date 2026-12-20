package wiki

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

// WakeMode controls how much vault context is rendered on session start.
type WakeMode string

const (
	ModeAuto WakeMode = "auto"
	ModeThin WakeMode = "thin"
	ModeRich WakeMode = "rich"
)

func ParseWakeMode(raw string) (WakeMode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "auto":
		return ModeAuto, nil
	case "thin":
		return ModeThin, nil
	case "rich":
		return ModeRich, nil
	default:
		return "", fmt.Errorf("invalid wake mode %q (expected auto, thin, or rich)", raw)
	}
}

var (
	codeRepoMarkers = []string{
		".git",
		".jj",
		"flake.nix",
		"go.mod",
		"Cargo.toml",
		"package.json",
		"pyproject.toml",
	}
	dailyNameRE   = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})\.md$`)
	logDateHeadRE = regexp.MustCompile(`(?m)^##\s+(\d{4}-\d{2}-\d{2})\b`)
)

// ResolveDir resolves the vault root from an explicit flag, $MEMORY_DIR, or ~/wiki.
func ResolveDir(flagDir string) (string, error) {
	if s := strings.TrimSpace(flagDir); s != "" {
		return expandTilde(s)
	}
	if env := strings.TrimSpace(os.Getenv("MEMORY_DIR")); env != "" {
		return expandTilde(env)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Join(home, "wiki"), nil
}

func expandTilde(p string) (string, error) {
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if p == "~" {
			return home, nil
		}
		return filepath.Join(home, p[2:]), nil
	}
	return filepath.Abs(p)
}

func canonicalPath(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return resolved
	}
	return abs
}

func isWithinDir(target, base string) bool {
	rel, err := filepath.Rel(canonicalPath(base), canonicalPath(target))
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// DetectMode chooses ModeThin inside code repositories and ModeRich inside the
// wiki itself, $HOME, or non-code directories.
func DetectMode(vaultDir, cwd string) WakeMode {
	if strings.TrimSpace(cwd) == "" {
		var err error
		cwd, err = os.Getwd()
		if err != nil {
			return ModeThin
		}
	}
	if isWithinDir(cwd, vaultDir) {
		return ModeRich
	}

	home, _ := os.UserHomeDir()
	homeCanon := ""
	if home != "" {
		homeCanon = canonicalPath(home)
	}

	cur := canonicalPath(cwd)
	for {
		if homeCanon != "" && cur == homeCanon {
			return ModeRich
		}
		for _, marker := range codeRepoMarkers {
			if _, err := os.Stat(filepath.Join(cur, marker)); err == nil {
				return ModeThin
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ModeRich
}

// IsInitialized reports whether vaultDir exists and contains at least one core
// vault file (index.md, user.md, or now.md).
func IsInitialized(vaultDir string) bool {
	for _, name := range []string{"index.md", "user.md", "now.md"} {
		if _, err := os.Stat(filepath.Join(vaultDir, name)); err == nil {
			return true
		}
	}
	return false
}

// Init idempotently scaffolds an OKF v0.3 vault without overwriting existing files.
func Init(vaultDir string, now time.Time) ([]string, error) {
	subdirs := []string{"daily", "projects", "concepts", "entities", "investigations", "interests"}
	if err := os.MkdirAll(vaultDir, 0o755); err != nil {
		return nil, fmt.Errorf("create vault directory: %w", err)
	}
	for _, d := range subdirs {
		if err := os.MkdirAll(filepath.Join(vaultDir, d), 0o755); err != nil {
			return nil, fmt.Errorf("create %s: %w", d, err)
		}
	}

	today := now.Format("2006-01-02")
	staleAt := now.UTC().AddDate(0, 0, 14).Format(time.RFC3339)

	templates := []struct {
		rel     string
		content string
	}{
		{
			rel: "index.md",
			content: `---
okf_version: "0.3"
title: Personal knowledge wiki
description: Progressive-disclosure personal wiki covering identity, active focus, projects, concepts, entities, investigations, and interests.
---

# Knowledge index

- [User profile](user.md) — Durable portrait, working style, and core interests.
- [Now](now.md) — Current focus and active threads.
- [Changelog](log.md) — Chronological record of wiki updates.
- ` + "`daily/`" + ` — Raw timestamped daily activity and exploration logs (untyped scratch).
- ` + "`projects/`" + ` — Active and past projects.
- ` + "`concepts/`" + ` — Reusable ideas, frameworks, distinctions, and motifs.
- ` + "`entities/`" + ` — Named works, people, places, organizations, and tools.
- ` + "`investigations/`" + ` — Open-ended research questions and multi-session comparisons.
- ` + "`interests/`" + ` — Broader reading threads, domains, and ongoing curiosities.
`,
		},
		{
			rel: "log.md",
			content: fmt.Sprintf(`# Knowledge log

## %s

- Initialized OKF v0.3 personal wiki bundle.
`, today),
		},
		{
			rel: "user.md",
			content: `---
type: profile
status: draft
description: Compact user portrait for progressive disclosure across coding and research sessions.
---

# User profile

## Snapshot

Add 5-8 crisp lines here (who you are, core focus areas, and durable preferences). Coding sessions inject only this Snapshot section.

## Interests

Link or summarize deeper interests here and under ` + "`interests/`" + `.

## Working style

Record durable habits, communication preferences, and recurring tools.
`,
		},
		{
			rel: "now.md",
			content: fmt.Sprintf(`---
type: status
status: draft
stale_after: "%s"
description: Current focus, active projects, and recent threads.
---

# Now

## Current focus

- Summarize what you are working on this week.

## Active threads

- Link active pages under `+"`projects/`"+` or `+"`investigations/`"+`.
`, staleAt),
		},
	}

	var created []string
	for _, tpl := range templates {
		full := filepath.Join(vaultDir, tpl.rel)
		if _, err := os.Stat(full); err == nil {
			continue
		}
		if err := os.WriteFile(full, []byte(tpl.content), 0o644); err != nil {
			return created, fmt.Errorf("write %s: %w", tpl.rel, err)
		}
		created = append(created, tpl.rel)
	}
	return created, nil
}

// AppendDailyLog appends one timestamped bullet to daily/YYYY-MM-DD.md using an
// out-of-vault flock in os.TempDir() so no dotfiles pollute the synced vault.
func AppendDailyLog(vaultDir, text string, now time.Time) (string, error) {
	line := sanitizeSingleLine(text)
	if line == "" {
		return "", errors.New("log entry cannot be empty")
	}

	dailyDir := filepath.Join(vaultDir, "daily")
	if err := os.MkdirAll(dailyDir, 0o755); err != nil {
		return "", fmt.Errorf("create daily directory: %w", err)
	}

	dateStr := now.Format("2006-01-02")
	rel := filepath.ToSlash(filepath.Join("daily", dateStr+".md"))
	target := filepath.Join(dailyDir, dateStr+".md")
	entry := fmt.Sprintf("- %s %s\n", now.Format("15:04"), line)

	err := withTempVaultLock(vaultDir, func() error {
		f, err := os.OpenFile(target, os.O_CREATE|os.O_RDWR, 0o644)
		if err != nil {
			return fmt.Errorf("open %s: %w", rel, err)
		}
		defer f.Close()

		info, err := f.Stat()
		if err != nil {
			return err
		}
		if info.Size() == 0 {
			if _, err := io.WriteString(f, fmt.Sprintf("# %s\n\n%s", dateStr, entry)); err != nil {
				return err
			}
			return f.Sync()
		}

		var last [1]byte
		if _, err := f.ReadAt(last[:], info.Size()-1); err != nil {
			return err
		}
		if _, err := f.Seek(0, io.SeekEnd); err != nil {
			return err
		}
		if last[0] != '\n' {
			entry = "\n" + entry
		}
		if _, err := io.WriteString(f, entry); err != nil {
			return err
		}
		return f.Sync()
	})
	if err != nil {
		return "", err
	}
	return rel, nil
}

func withTempVaultLock(vaultDir string, fn func() error) error {
	sum := sha256.Sum256([]byte(canonicalPath(vaultDir)))
	lockPath := filepath.Join(os.TempDir(), "memo-wiki-"+hex.EncodeToString(sum[:8])+".lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("open lock file: %w", err)
	}
	defer f.Close()

	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("acquire flock: %w", err)
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return fn()
}

func sanitizeSingleLine(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\t", " ")
	return strings.TrimSpace(s)
}

// WalkMarkdown returns sorted slash-separated relative paths of all non-hidden
// Markdown files under vaultDir.
func WalkMarkdown(vaultDir string) ([]string, error) {
	var paths []string
	err := filepath.WalkDir(vaultDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if p != vaultDir && (strings.HasPrefix(name, ".") || (d.IsDir() && name == SpoolDirName && filepath.Dir(p) == vaultDir)) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.IsDir() && strings.HasSuffix(strings.ToLower(name), ".md") {
			rel, rerr := filepath.Rel(vaultDir, p)
			if rerr != nil {
				return rerr
			}
			paths = append(paths, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Strings(paths)
	return paths, nil
}

// ReadDocument reads and parses one relative Markdown file from vaultDir.
func ReadDocument(vaultDir, relPath string) (Document, error) {
	data, err := os.ReadFile(filepath.Join(vaultDir, filepath.FromSlash(relPath)))
	if err != nil {
		return Document{}, err
	}
	return ParseDocument(relPath, data)
}

// DailyLog represents one daily/YYYY-MM-DD.md file.
type DailyLog struct {
	Date    string
	RelPath string
	Content string
}

// RecentDailyLogs returns daily/YYYY-MM-DD.md files sorted newest-first.
// When limit > 0, at most limit files are returned.
func RecentDailyLogs(vaultDir string, limit int) ([]DailyLog, error) {
	dailyDir := filepath.Join(vaultDir, "daily")
	entries, err := os.ReadDir(dailyDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	var matched []DailyLog
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		m := dailyNameRE.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		matched = append(matched, DailyLog{
			Date:    m[1],
			RelPath: "daily/" + e.Name(),
		})
	}
	sort.Slice(matched, func(i, j int) bool { return matched[i].Date > matched[j].Date })
	if limit > 0 && len(matched) > limit {
		matched = matched[:limit]
	}
	for i := range matched {
		data, err := os.ReadFile(filepath.Join(vaultDir, filepath.FromSlash(matched[i].RelPath)))
		if err != nil {
			return nil, err
		}
		matched[i].Content = strings.TrimSpace(strings.ReplaceAll(string(data), "\r\n", "\n"))
	}
	return matched, nil
}

// LatestLogDate returns the newest YYYY-MM-DD heading from root log.md, if any.
func LatestLogDate(vaultDir string) string {
	data, err := os.ReadFile(filepath.Join(vaultDir, "log.md"))
	if err != nil {
		return ""
	}
	matches := logDateHeadRE.FindAllStringSubmatch(string(data), -1)
	latest := ""
	for _, m := range matches {
		if m[1] > latest {
			latest = m[1]
		}
	}
	return latest
}

// VaultStatus summarizes vault health and pending maintenance signals.
type VaultStatus struct {
	Dir                 string
	OKFVersion          string
	ConceptCount        int
	CountsByType        map[string]int
	DailyCount          int
	LatestDailyDate     string
	LatestTendDate      string
	UntendedDailyDays   int
	NowStale            bool
	StaleConcepts       []string
	DraftConcepts       []string
	PendingSpoolBatches int
}

func Status(vaultDir string, now time.Time) (VaultStatus, error) {
	st := VaultStatus{
		Dir:            vaultDir,
		CountsByType:   make(map[string]int),
		LatestTendDate: LatestLogDate(vaultDir),
	}

	if spoolEntries, err := ListSpool(vaultDir); err == nil {
		st.PendingSpoolBatches = len(spoolEntries)
	}

	files, err := WalkMarkdown(vaultDir)
	if err != nil {
		return st, err
	}
	for _, rel := range files {
		if strings.HasPrefix(rel, "daily/") {
			base := filepath.Base(rel)
			if m := dailyNameRE.FindStringSubmatch(base); m != nil {
				st.DailyCount++
				if m[1] > st.LatestDailyDate {
					st.LatestDailyDate = m[1]
				}
				if st.LatestTendDate == "" || m[1] > st.LatestTendDate {
					st.UntendedDailyDays++
				}
			}
		}

		doc, err := ReadDocument(vaultDir, rel)
		if err != nil {
			continue
		}
		if rel == "index.md" && strings.TrimSpace(doc.FM.OKFVersion) != "" {
			st.OKFVersion = strings.TrimSpace(doc.FM.OKFVersion)
		}
		if doc.IsConcept() {
			st.ConceptCount++
			t := strings.TrimSpace(doc.FM.Type)
			st.CountsByType[t]++
			if strings.EqualFold(strings.TrimSpace(doc.FM.Status), "draft") && rel != "user.md" && rel != "now.md" {
				st.DraftConcepts = append(st.DraftConcepts, rel)
			}
			if doc.IsStale(now) {
				st.StaleConcepts = append(st.StaleConcepts, rel)
				if rel == "now.md" {
					st.NowStale = true
				}
			}
		}
	}
	sort.Strings(st.StaleConcepts)
	sort.Strings(st.DraftConcepts)
	return st, nil
}

// SearchOptions filters vault search results.
type SearchOptions struct {
	Query      string
	TypeFilter string
	Status     string
	StaleOnly  bool
	Limit      int
	Now        time.Time
}

// SearchHit represents one matching document and optional matching line excerpt.
type SearchHit struct {
	RelPath     string
	Type        string
	Status      string
	Description string
	Stale       bool
	LineNum     int
	LineText    string
}

func Search(vaultDir string, opts SearchOptions) ([]SearchHit, int, error) {
	var re *regexp.Regexp
	if strings.TrimSpace(opts.Query) != "" {
		var err error
		re, err = regexp.Compile("(?i)" + opts.Query)
		if err != nil {
			return nil, 0, fmt.Errorf("invalid regex %q: %w", opts.Query, err)
		}
	}

	limit := opts.Limit
	if limit <= 0 {
		limit = 30
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}

	files, err := WalkMarkdown(vaultDir)
	if err != nil {
		return nil, 0, err
	}

	needConcept := opts.TypeFilter != "" || opts.Status != "" || opts.StaleOnly
	var hits []SearchHit
	total := 0

	for _, rel := range files {
		doc, err := ReadDocument(vaultDir, rel)
		if err != nil {
			continue
		}
		if needConcept && !doc.IsConcept() {
			continue
		}
		if opts.TypeFilter != "" && !strings.EqualFold(strings.TrimSpace(doc.FM.Type), opts.TypeFilter) {
			continue
		}
		if opts.Status != "" && !strings.EqualFold(strings.TrimSpace(doc.FM.Status), opts.Status) {
			continue
		}
		stale := doc.IsStale(now)
		if opts.StaleOnly && !stale {
			continue
		}

		if re == nil {
			total++
			if len(hits) < limit {
				hits = append(hits, SearchHit{
					RelPath:     rel,
					Type:        doc.FM.Type,
					Status:      doc.FM.Status,
					Description: doc.FM.Description,
					Stale:       stale,
				})
			}
			continue
		}

		raw, err := os.ReadFile(filepath.Join(vaultDir, filepath.FromSlash(rel)))
		if err != nil {
			continue
		}
		lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
		for idx, l := range lines {
			if re.MatchString(l) {
				total++
				if len(hits) < limit {
					hits = append(hits, SearchHit{
						RelPath:     rel,
						Type:        doc.FM.Type,
						Status:      doc.FM.Status,
						Description: doc.FM.Description,
						Stale:       stale,
						LineNum:     idx + 1,
						LineText:    strings.TrimSpace(l),
					})
				}
			}
		}
	}
	return hits, total, nil
}
