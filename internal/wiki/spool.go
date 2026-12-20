package wiki

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	SpoolDirName      = "spool"
	SpoolSchemaVer    = 1
	DefaultRenderMaxB = 180_000
	MaxSpoolBatchB    = 64_000
)

// SpoolBatch is an immutable, write-once batch of stripped conversation turns
// harvested from a single host and synced through the vault's spool/ directory.
type SpoolBatch struct {
	Version     int                `json:"version"`
	BatchID     string             `json:"batch_id"`
	Host        string             `json:"host"`
	HarvestedAt string             `json:"harvested_at"`
	Sessions    []HarvestedSession `json:"sessions"`
}

// HarvestedSession holds sanitized user and assistant prose from one session delta.
type HarvestedSession struct {
	Harness   string          `json:"harness"`
	SessionID string          `json:"session_id"`
	Workspace string          `json:"workspace,omitempty"`
	WakeMode  string          `json:"wake_mode,omitempty"`
	StartedAt string          `json:"started_at,omitempty"`
	EndedAt   string          `json:"ended_at,omitempty"`
	Turns     []HarvestedTurn `json:"turns"`
	Truncated bool            `json:"truncated,omitempty"`
}

// HarvestedTurn is one user or assistant prose turn with tool calls and outputs removed.
type HarvestedTurn struct {
	Role      string `json:"role"`
	Timestamp string `json:"timestamp,omitempty"`
	Text      string `json:"text"`
}

// SpoolEntry summarizes one pending batch file under spool/.
type SpoolEntry struct {
	RelPath      string
	BatchID      string
	Host         string
	HarvestedAt  string
	SessionCount int
	TurnCount    int
	Bytes        int64
}

// WriteSpoolBatch writes one immutable JSON batch under <vaultDir>/spool/ using
// the out-of-vault advisory lock so no dotfiles or temp files pollute the vault.
func WriteSpoolBatch(vaultDir string, batch SpoolBatch, now time.Time) (string, error) {
	if len(batch.Sessions) == 0 {
		return "", errors.New("spool batch cannot be empty")
	}
	if now.IsZero() {
		now = time.Now()
	}
	if batch.Version == 0 {
		batch.Version = SpoolSchemaVer
	}
	if strings.TrimSpace(batch.HarvestedAt) == "" {
		batch.HarvestedAt = now.UTC().Format(time.RFC3339)
	}
	hostSlug := sanitizeFileSlug(batch.Host)
	if hostSlug == "" {
		hostSlug = "host"
	}

	payloadPreview, err := json.Marshal(batch.Sessions)
	if err != nil {
		return "", fmt.Errorf("marshal spool sessions: %w", err)
	}
	sum := sha256.Sum256(append([]byte(hostSlug+"|"+batch.HarvestedAt+"|"), payloadPreview...))
	shortID := hex.EncodeToString(sum[:4])
	if strings.TrimSpace(batch.BatchID) == "" {
		batch.BatchID = fmt.Sprintf("%s-%s-%s", hostSlug, now.UTC().Format("20060102T150405Z"), shortID)
	}

	raw, err := json.MarshalIndent(batch, "", "  ")
	if err != nil {
		return "", fmt.Errorf("marshal spool batch: %w", err)
	}
	raw = append(raw, '\n')

	spoolDir := filepath.Join(vaultDir, SpoolDirName)
	if err := os.MkdirAll(spoolDir, 0o755); err != nil {
		return "", fmt.Errorf("create spool directory: %w", err)
	}

	fileName := sanitizeFileSlug(batch.BatchID) + ".json"
	rel := path.Join(SpoolDirName, fileName)
	target := filepath.Join(spoolDir, fileName)

	err = withTempVaultLock(vaultDir, func() error {
		f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				// Avoid collision if two harvests happen within the same second.
				altSum := sha256.Sum256(append(raw, []byte(fmt.Sprintf("%d", time.Now().UnixNano()))...))
				fileName = fmt.Sprintf("%s-%s.json", sanitizeFileSlug(batch.BatchID), hex.EncodeToString(altSum[:2]))
				rel = path.Join(SpoolDirName, fileName)
				target = filepath.Join(spoolDir, fileName)
				f, err = os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
				if err != nil {
					return fmt.Errorf("create %s: %w", rel, err)
				}
			} else {
				return fmt.Errorf("create %s: %w", rel, err)
			}
		}
		defer f.Close()
		if _, err := f.Write(raw); err != nil {
			return fmt.Errorf("write %s: %w", rel, err)
		}
		return f.Sync()
	})
	if err != nil {
		return "", err
	}
	return rel, nil
}

// ListSpool returns all pending spool batch summaries sorted by filename.
func ListSpool(vaultDir string) ([]SpoolEntry, error) {
	spoolDir := filepath.Join(vaultDir, SpoolDirName)
	entries, err := os.ReadDir(spoolDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read spool directory: %w", err)
	}

	var names []string
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), ".") || !strings.HasSuffix(strings.ToLower(e.Name()), ".json") {
			continue
		}
		names = append(names, e.Name())
	}
	sort.Strings(names)

	out := make([]SpoolEntry, 0, len(names))
	for _, name := range names {
		rel := path.Join(SpoolDirName, name)
		full := filepath.Join(spoolDir, name)
		info, err := os.Stat(full)
		if err != nil {
			return nil, fmt.Errorf("stat %s: %w", rel, err)
		}
		batch, err := ReadSpoolBatch(vaultDir, rel)
		if err != nil {
			return nil, err
		}
		turns := 0
		for _, s := range batch.Sessions {
			turns += len(s.Turns)
		}
		out = append(out, SpoolEntry{
			RelPath:      rel,
			BatchID:      batch.BatchID,
			Host:         batch.Host,
			HarvestedAt:  batch.HarvestedAt,
			SessionCount: len(batch.Sessions),
			TurnCount:    turns,
			Bytes:        info.Size(),
		})
	}
	return out, nil
}

// ReadSpoolBatch loads and validates one spool batch relative to vaultDir.
func ReadSpoolBatch(vaultDir, relPath string) (SpoolBatch, error) {
	full, err := resolveSpoolPath(vaultDir, relPath)
	if err != nil {
		return SpoolBatch{}, err
	}
	raw, err := os.ReadFile(full)
	if err != nil {
		return SpoolBatch{}, fmt.Errorf("read %s: %w", relPath, err)
	}
	var batch SpoolBatch
	if err := json.Unmarshal(raw, &batch); err != nil {
		return SpoolBatch{}, fmt.Errorf("parse %s: %w", relPath, err)
	}
	return batch, nil
}

// RenderSpool formats pending spool batches into compact Markdown for a dreamer
// prompt and returns the exact list of relative batch paths included.
func RenderSpool(vaultDir string, relPaths []string, maxBytes int) (string, []string, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultRenderMaxB
	}
	if len(relPaths) == 0 {
		entries, err := ListSpool(vaultDir)
		if err != nil {
			return "", nil, err
		}
		for _, e := range entries {
			relPaths = append(relPaths, e.RelPath)
		}
	}
	if len(relPaths) == 0 {
		return "", nil, nil
	}

	var b strings.Builder
	var included []string

	for _, rel := range relPaths {
		batch, err := ReadSpoolBatch(vaultDir, rel)
		if err != nil {
			return "", nil, err
		}
		var block strings.Builder
		fmt.Fprintf(&block, "## Batch %s (host: %s, harvested: %s)\n\n", batch.BatchID, batch.Host, batch.HarvestedAt)
		for _, sess := range batch.Sessions {
			meta := []string{"harness=" + sess.Harness}
			if sess.Workspace != "" {
				meta = append(meta, "workspace="+sess.Workspace)
			}
			if sess.WakeMode != "" {
				meta = append(meta, "mode="+sess.WakeMode)
			}
			if sess.StartedAt != "" {
				meta = append(meta, "start="+formatLocalTimestamp(sess.StartedAt))
			}
			if sess.EndedAt != "" && sess.EndedAt != sess.StartedAt {
				meta = append(meta, "end="+formatLocalTimestamp(sess.EndedAt))
			}
			if sess.Truncated {
				meta = append(meta, "truncated=true")
			}
			fmt.Fprintf(&block, "### Session %s (%s)\n\n", sess.SessionID, strings.Join(meta, ", "))
			for _, turn := range sess.Turns {
				role := "User"
				if turn.Role == "assistant" {
					role = "Assistant"
				}
				if turn.Timestamp != "" {
					fmt.Fprintf(&block, "**%s** (%s):\n%s\n\n", role, formatLocalTimestamp(turn.Timestamp), strings.TrimSpace(turn.Text))
				} else {
					fmt.Fprintf(&block, "**%s**:\n%s\n\n", role, strings.TrimSpace(turn.Text))
				}
			}
		}

		rendered := block.String()
		if len(included) > 0 && b.Len()+len(rendered) > maxBytes {
			break
		}
		if len(included) == 0 && len(rendered) > maxBytes {
			rendered = truncateAtLine(rendered, maxBytes, vaultDir)
		}
		b.WriteString(rendered)
		included = append(included, rel)
	}

	return b.String(), included, nil
}

// PruneSpool deletes the specified consumed spool batch files inside <vaultDir>/spool/.
func PruneSpool(vaultDir string, relPaths []string) (int, error) {
	if len(relPaths) == 0 {
		return 0, nil
	}
	removed := 0
	for _, rel := range relPaths {
		full, err := resolveSpoolPath(vaultDir, rel)
		if err != nil {
			return removed, err
		}
		if err := os.Remove(full); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return removed, fmt.Errorf("remove %s: %w", rel, err)
		}
		removed++
	}
	return removed, nil
}

func resolveSpoolPath(vaultDir, relPath string) (string, error) {
	cleaned := path.Clean(strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(relPath)), "/"))
	if !strings.HasPrefix(cleaned, SpoolDirName+"/") || strings.Contains(cleaned, "..") || !strings.HasSuffix(strings.ToLower(cleaned), ".json") {
		return "", fmt.Errorf("invalid spool batch path %q (must be spool/<name>.json)", relPath)
	}
	if path.Dir(cleaned) != SpoolDirName {
		return "", fmt.Errorf("invalid spool batch path %q (nested paths not allowed)", relPath)
	}
	return filepath.Join(vaultDir, filepath.FromSlash(cleaned)), nil
}

func formatLocalTimestamp(raw string) string {
	if ts, ok := parseTurnTime(raw); ok {
		return ts.In(time.Local).Format("2006-01-02 15:04 MST")
	}
	return raw
}

func sanitizeFileSlug(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	lastDash := false
	for _, r := range s {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			lastDash = false
		case r == '-' || r == '_' || r == '.':
			if b.Len() > 0 && !lastDash {
				b.WriteByte('-')
				lastDash = true
			}
		default:
			if b.Len() > 0 && !lastDash {
				b.WriteByte('-')
				lastDash = true
			}
		}
	}
	return strings.Trim(b.String(), "-")
}
