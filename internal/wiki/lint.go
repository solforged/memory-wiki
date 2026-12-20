package wiki

import (
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Severity distinguishes OKF conformance failures from advisory warnings.
type Severity string

const (
	SeverityError   Severity = "error"
	SeverityWarning Severity = "warning"
)

// Finding describes one OKF v0.3 validation issue.
type Finding struct {
	Path     string
	Line     int
	Severity Severity
	Message  string
}

func (f Finding) String() string {
	if f.Line > 0 {
		return fmt.Sprintf("%s:%d: [%s] %s", f.Path, f.Line, f.Severity, f.Message)
	}
	return fmt.Sprintf("%s: [%s] %s", f.Path, f.Severity, f.Message)
}

var (
	mdLinkRE     = regexp.MustCompile(`!?\[[^\]]*\]\(([^)]+)\)`)
	wikilinkRE   = regexp.MustCompile(`\[\[[^\]\n]+\]\]`)
	inlineCodeRE = regexp.MustCompile("`[^`]*`")
	validStatus  = map[string]bool{
		"draft":      true,
		"stable":     true,
		"deprecated": true,
	}
)

// Lint validates an OKF v0.3 vault and returns all conformance errors and warnings.
func Lint(vaultDir string, now time.Time) ([]Finding, error) {
	if now.IsZero() {
		now = time.Now()
	}

	files, err := WalkMarkdown(vaultDir)
	if err != nil {
		return nil, err
	}

	var findings []Finding
	hasRootIndex := false

	for _, rel := range files {
		if rel == "index.md" {
			hasRootIndex = true
		}

		doc, err := ReadDocument(vaultDir, rel)
		if err != nil {
			findings = append(findings, Finding{
				Path:     rel,
				Line:     1,
				Severity: SeverityError,
				Message:  err.Error(),
			})
			continue
		}

		// OKF v0.3 reserved structural files must never declare a concept type.
		if IsReserved(rel) {
			if doc.HasTypeKey {
				findings = append(findings, Finding{
					Path:     rel,
					Line:     1,
					Severity: SeverityError,
					Message:  "reserved file (index.md / log.md) must not define a `type` field",
				})
			}
			if rel == "index.md" && strings.TrimSpace(doc.FM.OKFVersion) == "" {
				findings = append(findings, Finding{
					Path:     rel,
					Line:     1,
					Severity: SeverityWarning,
					Message:  `root index.md should declare okf_version: "0.3"`,
				})
			}
			if path.Base(rel) == "index.md" || rel == "log.md" {
				findings = append(findings, checkBodyLinks(vaultDir, doc)...)
			}
			continue
		}

		// Non-concept Markdown files (e.g. daily/*, README.md) are skipped by OKF v0.3.
		if !doc.HasTypeKey {
			continue
		}

		if strings.TrimSpace(doc.FM.Type) == "" {
			findings = append(findings, Finding{
				Path:     rel,
				Line:     1,
				Severity: SeverityError,
				Message:  "frontmatter `type` must be a non-empty string",
			})
		}

		if status := strings.TrimSpace(doc.FM.Status); status != "" && !validStatus[status] {
			findings = append(findings, Finding{
				Path:     rel,
				Line:     1,
				Severity: SeverityError,
				Message:  fmt.Sprintf("invalid status %q (expected draft, stable, or deprecated)", status),
			})
		}

		if staleAt, hasStale, err := doc.StaleTime(); err != nil {
			findings = append(findings, Finding{
				Path:     rel,
				Line:     1,
				Severity: SeverityError,
				Message:  err.Error(),
			})
		} else if hasStale && !now.Before(staleAt) {
			findings = append(findings, Finding{
				Path:     rel,
				Line:     1,
				Severity: SeverityWarning,
				Message:  fmt.Sprintf("concept is stale (stale_after %s)", doc.FM.StaleAfter),
			})
		}

		if doc.FM.Generated != nil && strings.TrimSpace(doc.FM.Generated.At) != "" {
			if _, err := time.Parse(time.RFC3339, strings.TrimSpace(doc.FM.Generated.At)); err != nil {
				findings = append(findings, Finding{
					Path:     rel,
					Line:     1,
					Severity: SeverityError,
					Message:  fmt.Sprintf("generated.at %q is not RFC 3339", doc.FM.Generated.At),
				})
			}
		}

		for i, v := range doc.FM.Verified {
			if strings.TrimSpace(v.At) != "" {
				if _, err := time.Parse(time.RFC3339, strings.TrimSpace(v.At)); err != nil {
					findings = append(findings, Finding{
						Path:     rel,
						Line:     1,
						Severity: SeverityError,
						Message:  fmt.Sprintf("verified[%d].at %q is not RFC 3339", i, v.At),
					})
				}
			}
		}

		if sup := strings.TrimSpace(doc.FM.SupersededBy); sup != "" {
			if err := verifyRelativeTarget(vaultDir, rel, sup); err != nil {
				findings = append(findings, Finding{
					Path:     rel,
					Line:     1,
					Severity: SeverityError,
					Message:  fmt.Sprintf("superseded_by %q: %v", sup, err),
				})
			}
			if strings.TrimSpace(doc.FM.Status) != "deprecated" {
				findings = append(findings, Finding{
					Path:     rel,
					Line:     1,
					Severity: SeverityWarning,
					Message:  `superseded_by is set without status: deprecated`,
				})
			}
		}

		findings = append(findings, checkBodyLinks(vaultDir, doc)...)
	}

	if !hasRootIndex {
		findings = append(findings, Finding{
			Path:     "index.md",
			Severity: SeverityWarning,
			Message:  "missing root index.md",
		})
	}

	return findings, nil
}

func checkBodyLinks(vaultDir string, doc Document) []Finding {
	var out []Finding
	lines := strings.Split(doc.Body, "\n")
	inFence := false

	for i, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}

		lineNum := doc.BodyStartLine + i
		cleaned := inlineCodeRE.ReplaceAllString(raw, "")

		if wikilinkRE.MatchString(cleaned) {
			out = append(out, Finding{
				Path:     doc.RelPath,
				Line:     lineNum,
				Severity: SeverityWarning,
				Message:  "found [[wikilink]]; use relative Markdown links for OKF v0.3 conformance",
			})
		}

		for _, m := range mdLinkRE.FindAllStringSubmatch(cleaned, -1) {
			target := parseLinkDestination(m[1])
			if target == "" || strings.HasPrefix(target, "#") || hasURIScheme(target) {
				continue
			}
			if err := verifyRelativeTarget(vaultDir, doc.RelPath, target); err != nil {
				out = append(out, Finding{
					Path:     doc.RelPath,
					Line:     lineNum,
					Severity: SeverityError,
					Message:  fmt.Sprintf("broken link %q: %v", target, err),
				})
			}
		}
	}
	return out
}

func parseLinkDestination(raw string) string {
	s := strings.TrimSpace(raw)
	if strings.HasPrefix(s, "<") {
		if end := strings.IndexByte(s, '>'); end > 1 {
			s = s[1:end]
		}
	} else if fields := strings.Fields(s); len(fields) > 0 {
		s = fields[0]
	}
	if i := strings.IndexAny(s, "#?"); i >= 0 {
		s = s[:i]
	}
	if unescaped, err := url.PathUnescape(s); err == nil {
		s = unescaped
	}
	return strings.TrimSpace(s)
}

func hasURIScheme(target string) bool {
	if i := strings.IndexByte(target, ':'); i > 0 {
		scheme := target[:i]
		for _, r := range scheme {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '+' || r == '-' || r == '.') {
				return false
			}
		}
		return true
	}
	return false
}

// resolveRelativeTarget resolves target relative to the containing file's
// directory (OKF v0.3 path resolution) and rejects vault escapes.
func resolveRelativeTarget(fromRel, target string) (string, error) {
	var relTarget string
	if strings.HasPrefix(target, "/") {
		relTarget = path.Clean(strings.TrimPrefix(target, "/"))
	} else {
		baseDir := path.Dir(fromRel)
		if baseDir == "." {
			relTarget = path.Clean(target)
		} else {
			relTarget = path.Clean(path.Join(baseDir, target))
		}
	}
	if relTarget == ".." || strings.HasPrefix(relTarget, "../") {
		return "", fmt.Errorf("escapes vault root")
	}
	return relTarget, nil
}

// extractBodyLinks returns deduplicated vault-relative link targets found in
// doc.Body outside fenced code blocks and inline code spans.
func extractBodyLinks(doc Document) []string {
	var links []string
	seen := make(map[string]bool)
	lines := strings.Split(doc.Body, "\n")
	inFence := false

	for _, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		cleaned := inlineCodeRE.ReplaceAllString(raw, "")
		for _, m := range mdLinkRE.FindAllStringSubmatch(cleaned, -1) {
			target := parseLinkDestination(m[1])
			if target == "" || strings.HasPrefix(target, "#") || hasURIScheme(target) {
				continue
			}
			rel, err := resolveRelativeTarget(doc.RelPath, target)
			if err != nil || seen[rel] {
				continue
			}
			seen[rel] = true
			links = append(links, rel)
		}
	}
	return links
}

// verifyRelativeTarget resolves target relative to the containing file's
// directory (OKF v0.3 path resolution) and confirms it stays within vaultDir.
func verifyRelativeTarget(vaultDir, fromRel, target string) error {
	relTarget, err := resolveRelativeTarget(fromRel, target)
	if err != nil {
		return err
	}
	full := filepath.Join(vaultDir, filepath.FromSlash(relTarget))
	if _, err := os.Stat(full); err != nil {
		return fmt.Errorf("target not found")
	}
	return nil
}
