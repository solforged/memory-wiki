package wiki

import (
	"fmt"
	"path"
	"sort"
	"strings"
	"time"
)

const (
	DefaultThinMaxBytes = 3500
	DefaultRichMaxBytes = 12000
	DefaultRichDays     = 3
)

// WakeOptions configures progressive-disclosure wake rendering.
type WakeOptions struct {
	Mode     WakeMode
	Cwd      string
	Days     int
	MaxBytes int
	Now      time.Time
}

// RenderWake formats bounded OKF v0.3 context for session startup.
// Thin mode injects user.md's Snapshot, now.md, and the root index.md map.
// Rich mode injects full user.md, now.md, recent daily logs, and grouped concept summaries.
func RenderWake(vaultDir string, opts WakeOptions) (string, error) {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}

	mode := opts.Mode
	if mode == "" || mode == ModeAuto {
		mode = DetectMode(vaultDir, opts.Cwd)
	}

	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		if mode == ModeThin {
			maxBytes = DefaultThinMaxBytes
		} else {
			maxBytes = DefaultRichMaxBytes
		}
	}

	days := opts.Days
	if days <= 0 {
		days = DefaultRichDays
	}

	var b strings.Builder
	fmt.Fprintf(&b, "Wiki memory (%s, mode: %s):\n", vaultDir, mode)

	if userDoc, err := ReadDocument(vaultDir, "user.md"); err == nil {
		var excerpt string
		if mode == ModeThin {
			excerpt = userDoc.Section("Snapshot")
			if excerpt == "" {
				excerpt = strings.TrimSpace(userDoc.FM.Description)
			}
			if excerpt == "" {
				excerpt = userDoc.FirstParagraph()
			}
		} else {
			excerpt = strings.TrimSpace(userDoc.Body)
		}
		if excerpt != "" {
			b.WriteString("\n## User\n")
			b.WriteString(excerpt)
			b.WriteByte('\n')
		}
	}

	if nowDoc, err := ReadDocument(vaultDir, "now.md"); err == nil {
		body := strings.TrimSpace(nowDoc.Body)
		if body != "" {
			if nowDoc.IsStale(now) {
				b.WriteString("\n## Now [STALE — refresh during /tend]\n")
			} else {
				b.WriteString("\n## Now\n")
			}
			b.WriteString(body)
			b.WriteByte('\n')
		}
	}

	if mode == ModeRich {
		if logs, err := RecentDailyLogs(vaultDir, days); err == nil && len(logs) > 0 {
			b.WriteString("\n## Recent daily logs\n")
			for _, dl := range logs {
				if dl.Content == "" {
					continue
				}
				fmt.Fprintf(&b, "\n### %s\n%s\n", dl.Date, stripLeadingH1(dl.Content))
			}
		}
	}

	if idxDoc, err := ReadDocument(vaultDir, "index.md"); err == nil {
		body := strings.TrimSpace(idxDoc.Body)
		if body != "" {
			b.WriteString("\n## Index\n")
			b.WriteString(body)
			b.WriteByte('\n')
		}
	}

	if mode == ModeRich {
		if summary := renderConceptOverview(vaultDir, now); summary != "" {
			b.WriteString("\n## Concepts\n")
			b.WriteString(summary)
		}
	}

	if st, err := Status(vaultDir, now); err == nil {
		var signals []string
		if len(st.StaleConcepts) > 0 {
			shown := st.StaleConcepts
			suffix := ""
			if len(shown) > 5 {
				suffix = fmt.Sprintf(" (+%d more)", len(shown)-5)
				shown = shown[:5]
			}
			signals = append(signals, fmt.Sprintf("stale: %s%s", strings.Join(shown, ", "), suffix))
		}
		if len(st.DraftConcepts) > 0 {
			signals = append(signals, fmt.Sprintf("%d draft concept(s) awaiting review", len(st.DraftConcepts)))
		}
		if st.PendingSpoolBatches > 0 {
			signals = append(signals, fmt.Sprintf("%d pending spool batch(es)", st.PendingSpoolBatches))
		}
		if st.UntendedDailyDays > 0 {
			signals = append(signals, fmt.Sprintf("%d daily log(s) since last /tend", st.UntendedDailyDays))
		}
		if len(signals) > 0 {
			fmt.Fprintf(&b, "\nSignals: %s\n", strings.Join(signals, "; "))
		}
	}

	if mode == ModeThin {
		fmt.Fprintf(&b, "\nPull more from %s (user.md, index.md, daily/) when the task is exploratory, planning, or personal.\n", vaultDir)
	}

	return truncateAtLine(b.String(), maxBytes, vaultDir), nil
}

func renderConceptOverview(vaultDir string, now time.Time) string {
	files, err := WalkMarkdown(vaultDir)
	if err != nil {
		return ""
	}
	byDir := make(map[string][]Document)
	for _, rel := range files {
		if rel == "user.md" || rel == "now.md" || !strings.Contains(rel, "/") {
			continue
		}
		doc, err := ReadDocument(vaultDir, rel)
		if err != nil || !doc.IsConcept() {
			continue
		}
		dir := path.Dir(rel)
		byDir[dir] = append(byDir[dir], doc)
	}
	if len(byDir) == 0 {
		return ""
	}

	dirs := make([]string, 0, len(byDir))
	for d := range byDir {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)

	var b strings.Builder
	for _, dir := range dirs {
		docs := byDir[dir]
		fmt.Fprintf(&b, "- %s/:\n", dir)
		for _, doc := range docs {
			meta := doc.FM.Type
			if doc.FM.Status != "" {
				meta += ", " + doc.FM.Status
			}
			if doc.IsStale(now) {
				meta += ", stale"
			}
			desc := strings.TrimSpace(doc.FM.Description)
			if desc != "" {
				fmt.Fprintf(&b, "  - %s (%s) — %s\n", doc.RelPath, meta, desc)
			} else {
				fmt.Fprintf(&b, "  - %s (%s)\n", doc.RelPath, meta)
			}
		}
	}
	return b.String()
}

func stripLeadingH1(s string) string {
	lines := strings.Split(s, "\n")
	if len(lines) > 0 && strings.HasPrefix(strings.TrimSpace(lines[0]), "# ") {
		return strings.TrimSpace(strings.Join(lines[1:], "\n"))
	}
	return s
}

func truncateAtLine(text string, maxBytes int, vaultDir string) string {
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text
	}
	notice := fmt.Sprintf("\n... (truncated at %d bytes; read files under %s directly)\n", maxBytes, vaultDir)
	budget := maxBytes - len(notice)
	if budget <= 0 {
		return notice[:min(len(notice), maxBytes)]
	}
	cut := text[:budget]
	if idx := strings.LastIndexByte(cut, '\n'); idx > 0 {
		cut = cut[:idx]
	}
	return cut + notice
}
