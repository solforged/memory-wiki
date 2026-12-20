package wiki

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// LintOptions controls OKF v0.3 conformance checks and optional external
// Markdown/prose/spelling linters (rumdl, vale, typos).
type LintOptions struct {
	Now         time.Time
	External    bool
	RumdlConfig string
	ValeConfig  string
	TyposConfig string
}

// LintWithOptions runs OKF v0.3 conformance validation and, when opts.External
// is true, runs rumdl, vale, and typos against curated Markdown files
// (excluding raw daily/ logs).
func LintWithOptions(vaultDir string, opts LintOptions) ([]Finding, error) {
	findings, err := Lint(vaultDir, opts.Now)
	if err != nil {
		return nil, err
	}
	if !opts.External {
		sortFindings(findings)
		return findings, nil
	}

	files, err := WalkMarkdown(vaultDir)
	if err != nil {
		return nil, err
	}
	var curated []string
	for _, rel := range files {
		if !strings.HasPrefix(rel, "daily/") {
			curated = append(curated, rel)
		}
	}
	if len(curated) == 0 {
		sortFindings(findings)
		return findings, nil
	}

	rumdlFindings, err := runRumdl(vaultDir, curated, opts.RumdlConfig)
	if err != nil {
		return nil, err
	}
	findings = append(findings, rumdlFindings...)

	valeFindings, err := runVale(vaultDir, curated, opts.ValeConfig)
	if err != nil {
		return nil, err
	}
	findings = append(findings, valeFindings...)

	typosFindings, err := runTypos(vaultDir, curated, opts.TyposConfig)
	if err != nil {
		return nil, err
	}
	findings = append(findings, typosFindings...)

	sortFindings(findings)
	return findings, nil
}

func sortFindings(findings []Finding) {
	sort.SliceStable(findings, func(i, j int) bool {
		if findings[i].Path != findings[j].Path {
			return findings[i].Path < findings[j].Path
		}
		if findings[i].Line != findings[j].Line {
			return findings[i].Line < findings[j].Line
		}
		if findings[i].Severity != findings[j].Severity {
			return findings[i].Severity == SeverityError
		}
		return findings[i].Message < findings[j].Message
	})
}

// resolveToolConfig returns the config path in precedence order:
// vault-local dotfile(s) -> explicit option -> environment variable.
func resolveToolConfig(vaultDir string, localNames []string, explicit, envKey string) string {
	for _, name := range localNames {
		p := filepath.Join(vaultDir, name)
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	if s := strings.TrimSpace(explicit); s != "" {
		return s
	}
	return strings.TrimSpace(os.Getenv(envKey))
}

func relToVault(vaultDir, p string) string {
	if !filepath.IsAbs(p) {
		return filepath.ToSlash(filepath.Clean(p))
	}
	if rel, err := filepath.Rel(canonicalPath(vaultDir), canonicalPath(p)); err == nil && !strings.HasPrefix(rel, "..") {
		return filepath.ToSlash(rel)
	}
	return filepath.ToSlash(p)
}

type rumdlIssue struct {
	File    string `json:"file"`
	Line    int    `json:"line"`
	Rule    string `json:"rule"`
	Message string `json:"message"`
}

func runRumdl(vaultDir string, files []string, explicitCfg string) ([]Finding, error) {
	cfgPath := resolveToolConfig(vaultDir, []string{".rumdl.toml", "rumdl.toml"}, explicitCfg, "MEMO_RUMDL_CONFIG")
	bin, err := exec.LookPath("rumdl")
	if err != nil {
		if cfgPath != "" {
			return nil, fmt.Errorf("rumdl config %s is set, but rumdl is not on PATH", cfgPath)
		}
		return nil, nil
	}

	args := []string{"check", "--no-cache", "--output-format", "json"}
	if cfgPath != "" {
		args = append(args, "--config", cfgPath)
	} else {
		args = append(args,
			"--no-config",
			"--config", `global.disable = ["MD013"]`,
			"--config", `MD025.front-matter-title = ""`,
			"--config", "MD063.enabled = true",
			"--config", `MD063.style = "sentence-case"`,
			"--config", "MD063.preserve-cased-words = true",
			"--config", `MD063.sentence-case-restart-after = [":"]`,
		)
	}
	args = append(args, "--")
	args = append(args, files...)

	cmd := exec.Command(bin, args...)
	cmd.Dir = vaultDir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	var out []Finding
	trimmed := bytes.TrimSpace(stdout.Bytes())
	if len(trimmed) == 0 {
		if runErr != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = runErr.Error()
			}
			return nil, fmt.Errorf("rumdl failed: %s", msg)
		}
	} else {
		var issues []rumdlIssue
		if err := json.Unmarshal(trimmed, &issues); err != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = string(trimmed)
			}
			return nil, fmt.Errorf("parse rumdl output: %w (%s)", err, msg)
		}
		out = make([]Finding, 0, len(issues))
		for _, iss := range issues {
			out = append(out, Finding{
				Path:     relToVault(vaultDir, iss.File),
				Line:     iss.Line,
				Severity: SeverityError,
				Message:  fmt.Sprintf("[rumdl/%s] %s", iss.Rule, iss.Message),
			})
		}
	}

	titleFindings, err := runRumdlFrontmatterTitles(bin, vaultDir, files, cfgPath)
	if err != nil {
		return nil, err
	}
	out = append(out, titleFindings...)
	return out, nil
}

type frontmatterTitleEntry struct {
	relPath string
	line    int
	title   string
}

// runRumdlFrontmatterTitles reuses rumdl's MD063 configuration on YAML
// frontmatter `title:` values so headings and titles share one source of truth.
func runRumdlFrontmatterTitles(bin, vaultDir string, files []string, cfgPath string) ([]Finding, error) {
	var entries []frontmatterTitleEntry
	for _, rel := range files {
		doc, err := ReadDocument(vaultDir, rel)
		if err != nil || !doc.HasFrontmatter {
			continue
		}
		title := sanitizeSingleLine(doc.FM.Title)
		if title == "" {
			continue
		}
		line := doc.TitleLine
		if line <= 0 {
			line = 1
		}
		entries = append(entries, frontmatterTitleEntry{
			relPath: rel,
			line:    line,
			title:   title,
		})
	}
	if len(entries) == 0 {
		return nil, nil
	}

	var stdinBuf bytes.Buffer
	for i, e := range entries {
		if i > 0 {
			stdinBuf.WriteByte('\n')
		}
		fmt.Fprintf(&stdinBuf, "## %s\n", e.title)
	}

	args := []string{"check", "--stdin", "--no-cache", "--output-format", "json"}
	if cfgPath != "" {
		args = append(args, "--config", cfgPath)
	} else {
		args = append(args,
			"--no-config",
			"--config", "MD063.enabled = true",
			"--config", `MD063.style = "sentence-case"`,
			"--config", "MD063.preserve-cased-words = true",
			"--config", `MD063.sentence-case-restart-after = [":"]`,
		)
	}
	args = append(args, "--config", `global.enable = ["MD063"]`)

	cmd := exec.Command(bin, args...)
	cmd.Dir = vaultDir
	cmd.Stdin = &stdinBuf
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	trimmed := bytes.TrimSpace(stdout.Bytes())
	if len(trimmed) == 0 {
		if runErr != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = runErr.Error()
			}
			return nil, fmt.Errorf("rumdl frontmatter title check failed: %s", msg)
		}
		return nil, nil
	}

	var issues []rumdlIssue
	if err := json.Unmarshal(trimmed, &issues); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = string(trimmed)
		}
		return nil, fmt.Errorf("parse rumdl frontmatter title output: %w (%s)", err, msg)
	}

	var out []Finding
	for _, iss := range issues {
		idx := (iss.Line - 1) / 2
		if idx < 0 || idx >= len(entries) {
			continue
		}
		entry := entries[idx]
		msg := strings.Replace(iss.Message, "Heading should", "Frontmatter title should", 1)
		if msg == iss.Message {
			msg = "Frontmatter title: " + iss.Message
		}
		out = append(out, Finding{
			Path:     entry.relPath,
			Line:     entry.line,
			Severity: SeverityError,
			Message:  fmt.Sprintf("[rumdl/%s] %s", iss.Rule, msg),
		})
	}
	return out, nil
}

type valeAlert struct {
	Line     int    `json:"Line"`
	Check    string `json:"Check"`
	Message  string `json:"Message"`
	Severity string `json:"Severity"`
}

func runVale(vaultDir string, files []string, explicitCfg string) ([]Finding, error) {
	cfgPath := resolveToolConfig(vaultDir, []string{".vale.ini", "_vale.ini"}, explicitCfg, "MEMO_VALE_CONFIG")
	if cfgPath == "" {
		return nil, nil
	}
	bin, err := exec.LookPath("vale")
	if err != nil {
		return nil, fmt.Errorf("vale config %s is set, but vale is not on PATH", cfgPath)
	}

	args := []string{"--config=" + cfgPath, "--output=JSON", "--no-exit", "--"}
	args = append(args, files...)

	cmd := exec.Command(bin, args...)
	cmd.Dir = vaultDir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("vale failed: %s", msg)
	}

	trimmed := bytes.TrimSpace(stdout.Bytes())
	if len(trimmed) == 0 {
		return nil, nil
	}

	var parsed map[string][]valeAlert
	if err := json.Unmarshal(trimmed, &parsed); err != nil {
		return nil, fmt.Errorf("parse vale output: %w", err)
	}

	var out []Finding
	for file, alerts := range parsed {
		rel := relToVault(vaultDir, file)
		for _, a := range alerts {
			sev := SeverityWarning
			switch strings.ToLower(strings.TrimSpace(a.Severity)) {
			case "error", "warning":
				sev = SeverityError
			}
			out = append(out, Finding{
				Path:     rel,
				Line:     a.Line,
				Severity: sev,
				Message:  fmt.Sprintf("[vale/%s] %s", a.Check, a.Message),
			})
		}
	}
	return out, nil
}

type typosEvent struct {
	Type        string   `json:"type"`
	Path        string   `json:"path"`
	LineNum     int      `json:"line_num"`
	Typo        string   `json:"typo"`
	Corrections []string `json:"corrections"`
}

func runTypos(vaultDir string, files []string, explicitCfg string) ([]Finding, error) {
	cfgPath := resolveToolConfig(vaultDir, []string{".typos.toml", "_typos.toml", "typos.toml"}, explicitCfg, "MEMO_TYPOS_CONFIG")
	bin, err := exec.LookPath("typos")
	if err != nil {
		if cfgPath != "" {
			return nil, fmt.Errorf("typos config %s is set, but typos is not on PATH", cfgPath)
		}
		return nil, nil
	}

	args := []string{"--isolated", "--format", "json"}
	if cfgPath != "" {
		args = append(args, "--config", cfgPath)
	}
	args = append(args, "--")
	args = append(args, files...)

	cmd := exec.Command(bin, args...)
	cmd.Dir = vaultDir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	var out []Finding
	scanner := bufio.NewScanner(&stdout)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var ev typosEvent
		if err := json.Unmarshal(line, &ev); err != nil {
			return nil, fmt.Errorf("parse typos output: %w", err)
		}
		if ev.Type != "typo" {
			continue
		}
		msg := fmt.Sprintf("[typos] %q", ev.Typo)
		if len(ev.Corrections) > 0 {
			msg = fmt.Sprintf("[typos] %q should be %s", ev.Typo, strings.Join(ev.Corrections, " or "))
		}
		out = append(out, Finding{
			Path:     relToVault(vaultDir, ev.Path),
			Line:     ev.LineNum,
			Severity: SeverityError,
			Message:  msg,
		})
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if runErr != nil && len(out) == 0 {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = runErr.Error()
		}
		return nil, fmt.Errorf("typos failed: %s", msg)
	}
	return out, nil
}
