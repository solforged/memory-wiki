package wiki

import (
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

var ErrUnclosedFrontmatter = errors.New("unclosed YAML frontmatter (missing closing ---)")

// TrustTier represents the OKF v0.3 derived verification tier for a concept.
type TrustTier string

const (
	TrustUnverified       TrustTier = "unverified"
	TrustMachineConfirmed TrustTier = "machine-confirmed"
	TrustHumanReviewed    TrustTier = "human-reviewed"
)

// Source links a concept or claim to provenance material.
type Source struct {
	ID       string `yaml:"id"`
	Resource string `yaml:"resource"`
	Title    string `yaml:"title"`
}

// Attestation records authorship (generated) or verification (verified).
type Attestation struct {
	By string `yaml:"by"`
	At string `yaml:"at"`
}

// Frontmatter captures standard OKF v0.3 frontmatter fields.
// Unknown extension keys (such as x-*) are allowed by OKF v0.3 and ignored here.
type Frontmatter struct {
	OKFVersion   string        `yaml:"okf_version"`
	Title        string        `yaml:"title"`
	Type         string        `yaml:"type"`
	Description  string        `yaml:"description"`
	License      string        `yaml:"license"`
	Status       string        `yaml:"status"`
	StaleAfter   string        `yaml:"stale_after"`
	SupersededBy string        `yaml:"superseded_by"`
	Generated    *Attestation  `yaml:"generated"`
	Verified     []Attestation `yaml:"verified"`
	Sources      []Source      `yaml:"sources"`
	Aliases      []string      `yaml:"aliases"`
	Recall       *bool         `yaml:"recall"`
}

// Document is a parsed Markdown file from an OKF v0.3 bundle.
type Document struct {
	RelPath        string // Slash-separated path relative to vault root
	HasFrontmatter bool
	HasTypeKey     bool
	HasOKFVerKey   bool
	TitleLine      int // 1-indexed line number of frontmatter `title:` when present
	FM             Frontmatter
	Body           string
	BodyStartLine  int // 1-indexed line number where Body begins
}

// IsReserved reports whether relPath is a reserved OKF structural filename
// (index.md or log.md), which must never be treated as a concept file.
func IsReserved(relPath string) bool {
	base := path.Base(relPath)
	return base == "index.md" || base == "log.md"
}

// IsConcept reports whether the document qualifies as an OKF v0.3 concept.
func (d Document) IsConcept() bool {
	return !IsReserved(d.RelPath) && d.HasFrontmatter && strings.TrimSpace(d.FM.Type) != ""
}

// RecallEnabled reports whether on-demand term recall may index this document.
func (d Document) RecallEnabled() bool {
	return d.FM.Recall == nil || *d.FM.Recall
}

// HeadingTitle returns frontmatter title when set, or the first level-1 Markdown
// heading outside fenced code blocks.
func (d Document) HeadingTitle() string {
	if title := strings.TrimSpace(d.FM.Title); title != "" {
		return title
	}
	inFence := false
	for _, raw := range strings.Split(d.Body, "\n") {
		trimmed := strings.TrimSpace(raw)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if strings.HasPrefix(trimmed, "# ") {
			if heading := strings.TrimSpace(strings.TrimPrefix(trimmed, "# ")); heading != "" {
				return heading
			}
		}
	}
	return ""
}

// StaleTime parses stale_after as an RFC 3339 timestamp when present.
func (d Document) StaleTime() (time.Time, bool, error) {
	raw := strings.TrimSpace(d.FM.StaleAfter)
	if raw == "" {
		return time.Time{}, false, nil
	}
	t, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return time.Time{}, true, fmt.Errorf("stale_after %q is not RFC 3339", raw)
	}
	return t, true, nil
}

// IsStale reports whether stale_after is set and earlier than or equal to now.
func (d Document) IsStale(now time.Time) bool {
	t, ok, err := d.StaleTime()
	return ok && err == nil && !now.Before(t)
}

// TrustTier derives the OKF v0.3 trust tier from verified entries at or after
// generated.at (when generated.at is present and valid).
func (d Document) TrustTier() TrustTier {
	var genAt time.Time
	var hasGenAt bool
	if d.FM.Generated != nil && strings.TrimSpace(d.FM.Generated.At) != "" {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(d.FM.Generated.At)); err == nil {
			genAt = t
			hasGenAt = true
		}
	}

	tier := TrustUnverified
	for _, v := range d.FM.Verified {
		if strings.TrimSpace(v.By) == "" || strings.TrimSpace(v.At) == "" {
			continue
		}
		vt, err := time.Parse(time.RFC3339, strings.TrimSpace(v.At))
		if err != nil {
			continue
		}
		if hasGenAt && vt.Before(genAt) {
			continue
		}
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(v.By)), "human:") {
			return TrustHumanReviewed
		}
		tier = TrustMachineConfirmed
	}
	return tier
}

// ParseDocument parses raw Markdown bytes into a Document at the boundary.
func ParseDocument(relPath string, data []byte) (Document, error) {
	doc := Document{
		RelPath:       relPath,
		BodyStartLine: 1,
	}
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) != "---" {
		doc.Body = text
		return doc, nil
	}

	closeIdx := -1
	for i := 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "---" || trimmed == "..." {
			closeIdx = i
			break
		}
	}
	if closeIdx < 0 {
		return doc, ErrUnclosedFrontmatter
	}

	doc.HasFrontmatter = true
	doc.BodyStartLine = closeIdx + 2
	if closeIdx+1 < len(lines) {
		doc.Body = strings.Join(lines[closeIdx+1:], "\n")
	}

	fmText := strings.Join(lines[1:closeIdx], "\n")
	if strings.TrimSpace(fmText) == "" {
		return doc, nil
	}

	var root yaml.Node
	if err := yaml.Unmarshal([]byte(fmText), &root); err != nil {
		return doc, fmt.Errorf("invalid YAML frontmatter: %w", err)
	}
	if root.Kind != yaml.DocumentNode || len(root.Content) == 0 {
		return doc, nil
	}
	mapping := root.Content[0]
	if mapping.Kind != yaml.MappingNode {
		return doc, errors.New("YAML frontmatter must be a mapping")
	}
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		switch mapping.Content[i].Value {
		case "type":
			doc.HasTypeKey = true
		case "okf_version":
			doc.HasOKFVerKey = true
		case "title":
			doc.TitleLine = mapping.Content[i].Line + 1
		}
	}

	if err := mapping.Decode(&doc.FM); err != nil {
		return doc, fmt.Errorf("decode OKF frontmatter: %w", err)
	}
	return doc, nil
}

// Section returns the trimmed content under the first Markdown level-2 heading
// matching name (case-insensitive), stopping before the next level-1 or level-2
// heading outside fenced code blocks.
func (d Document) Section(name string) string {
	want := strings.ToLower(strings.TrimSpace(name))
	lines := strings.Split(d.Body, "\n")
	inFence := false
	capturing := false
	var out []string

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
		}
		if !inFence {
			if strings.HasPrefix(trimmed, "## ") {
				heading := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(trimmed, "## ")))
				if capturing {
					break
				}
				if heading == want {
					capturing = true
					continue
				}
			} else if capturing && strings.HasPrefix(trimmed, "# ") {
				break
			}
		}
		if capturing {
			out = append(out, line)
		}
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// FirstParagraph returns the first non-heading prose paragraph from the body.
func (d Document) FirstParagraph() string {
	lines := strings.Split(d.Body, "\n")
	var out []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			if len(out) > 0 {
				break
			}
			continue
		}
		if strings.HasPrefix(trimmed, "#") {
			if len(out) > 0 {
				break
			}
			continue
		}
		out = append(out, trimmed)
	}
	return strings.Join(out, " ")
}
