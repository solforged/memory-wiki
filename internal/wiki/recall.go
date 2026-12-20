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
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	DefaultRecallMaxTerms = 8
	DefaultRecallMaxBytes = 1000
	DefaultSeenTTL        = 7 * 24 * time.Hour
	DefaultGlossaryRel    = "entities/glossary.md"
)

// TermTrigger defines one phrase or acronym that recalls a TermEntry.
type TermTrigger struct {
	Text  string `json:"text"`
	Exact bool   `json:"exact,omitempty"`
}

// TermEntry is a normalized vocabulary or concept record eligible for
// on-demand prompt-time recall.
type TermEntry struct {
	ID          string        `json:"id"`
	Term        string        `json:"term"`
	Kind        string        `json:"kind"`
	Description string        `json:"description"`
	RelPath     string        `json:"rel_path,omitempty"`
	SourceScope string        `json:"source_scope"`
	Triggers    []TermTrigger `json:"triggers"`
	Links       []string      `json:"-"`
}

// RecallMatch records one matched entry and where it first appeared in a prompt.
type RecallMatch struct {
	Entry          TermEntry `json:"entry"`
	MatchedTrigger string    `json:"matched_trigger"`
	InCodeFence    bool      `json:"in_code_fence,omitempty"`
	FirstOffset    int       `json:"first_offset"`
}

// RecallBridge is a related wiki page connecting two or more matched entries.
type RecallBridge struct {
	RelPath     string `json:"rel_path"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description"`
}

// RecallOptions configures on-demand prompt term recall.
type RecallOptions struct {
	Cwd       string
	SessionID string
	SeenDir   string
	NoDedupe  bool
	MaxTerms  int
	MaxBytes  int
	Now       time.Time
}

// RecallResult holds matched terms, optional bridge pages, and formatted text.
type RecallResult struct {
	Matches []RecallMatch  `json:"matches"`
	Bridges []RecallBridge `json:"bridges,omitempty"`
	Text    string         `json:"text"`
}

// AddTermOptions configures appending one entry to a Markdown glossary file.
type AddTermOptions struct {
	File        string
	Term        string
	Description string
	Aliases     []string
	Exact       bool
	Link        string
}

var trailingSeeLinkRE = regexp.MustCompile(`(?i)\s*\bsee\s+\[[^\]]+\]\(([^)]+)\)\.?\s*$`)

// Recall scans promptText against the vault and any repo-local .agents overlay,
// skipping terms already injected for opts.SessionID, and returns a bounded
// injection block.
func Recall(vaultDir, promptText string, opts RecallOptions) (RecallResult, error) {
	if strings.TrimSpace(promptText) == "" {
		return RecallResult{}, nil
	}

	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	maxTerms := opts.MaxTerms
	if maxTerms <= 0 {
		maxTerms = DefaultRecallMaxTerms
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultRecallMaxBytes
	}

	entries, wikiByPath, err := loadRecallCatalog(vaultDir, opts.Cwd)
	if err != nil {
		return RecallResult{}, err
	}
	if len(entries) == 0 {
		return RecallResult{}, nil
	}

	seen := make(map[string]bool)
	sessionID := strings.TrimSpace(opts.SessionID)
	seenFile := ""
	if !opts.NoDedupe && sessionID != "" {
		seenDir, derr := resolveSeenDir(opts.SeenDir)
		if derr == nil {
			seenFile = seenStatePath(seenDir, vaultDir, sessionID)
			seen = readSeenSet(seenFile)
		}
	}

	matches := MatchTerms(promptText, entries, seen)
	if len(matches) == 0 {
		return RecallResult{}, nil
	}
	if len(matches) > maxTerms {
		matches = matches[:maxTerms]
	}

	bridges := findBridges(matches, wikiByPath, seen, 2)
	text := formatRecall(matches, bridges, maxBytes)

	if seenFile != "" && strings.TrimSpace(text) != "" {
		for _, m := range matches {
			seen[m.Entry.ID] = true
		}
		for _, br := range bridges {
			seen["wiki:"+br.RelPath] = true
		}
		_ = writeSeenSet(seenFile, seen, now)
		pruneOldSeenFiles(filepath.Dir(seenFile), now, DefaultSeenTTL)
	}

	return RecallResult{
		Matches: matches,
		Bridges: bridges,
		Text:    text,
	}, nil
}

// LoadRecallEntries collects normalized recall entries from any repo-local
// .agents overlay (when cwd is inside a repository) and from vaultDir.
func LoadRecallEntries(vaultDir, cwd string) ([]TermEntry, error) {
	entries, _, err := loadRecallCatalog(vaultDir, cwd)
	return entries, err
}

func loadRecallCatalog(vaultDir, cwd string) ([]TermEntry, map[string]TermEntry, error) {
	var entries []TermEntry
	wikiByPath := make(map[string]TermEntry)

	if repoRoot := findRepoRoot(vaultDir, cwd); repoRoot != "" {
		repoEntries, err := collectRepoOverlay(repoRoot)
		if err != nil {
			return nil, nil, err
		}
		entries = append(entries, repoEntries...)
	}

	if vaultDir != "" {
		if info, err := os.Stat(vaultDir); err == nil && info.IsDir() {
			vaultEntries, byPath, err := collectDirEntries(vaultDir, "wiki", "")
			if err != nil {
				return nil, nil, err
			}
			entries = append(entries, vaultEntries...)
			wikiByPath = byPath
		}
	}

	return entries, wikiByPath, nil
}

func findRepoRoot(vaultDir, cwd string) string {
	if strings.TrimSpace(cwd) == "" {
		return ""
	}
	if vaultDir != "" && isWithinDir(cwd, vaultDir) {
		return ""
	}
	home, _ := os.UserHomeDir()
	homeCanon := ""
	if home != "" {
		homeCanon = canonicalPath(home)
	}

	cur := canonicalPath(cwd)
	for {
		if homeCanon != "" && cur == homeCanon {
			return ""
		}
		for _, marker := range codeRepoMarkers {
			if _, err := os.Stat(filepath.Join(cur, marker)); err == nil {
				return cur
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}

func collectRepoOverlay(repoRoot string) ([]TermEntry, error) {
	var out []TermEntry
	agentsDir := filepath.Join(repoRoot, ".agents")

	glossaryPath := filepath.Join(agentsDir, "glossary.md")
	if raw, err := os.ReadFile(glossaryPath); err == nil {
		doc, perr := ParseDocument(".agents/glossary.md", raw)
		if perr == nil {
			out = append(out, ParseGlossaryEntries(".agents/glossary.md", "repo", doc.Body)...)
		}
	}

	wikiSubdir := filepath.Join(agentsDir, "wiki")
	if info, err := os.Stat(wikiSubdir); err == nil && info.IsDir() {
		subEntries, _, err := collectDirEntries(wikiSubdir, "repo", ".agents/wiki")
		if err != nil {
			return nil, err
		}
		out = append(out, subEntries...)
	}

	return out, nil
}

func collectDirEntries(rootDir, scope, displayPrefix string) ([]TermEntry, map[string]TermEntry, error) {
	files, err := WalkMarkdown(rootDir)
	if err != nil {
		return nil, nil, err
	}

	var entries []TermEntry
	byPath := make(map[string]TermEntry)

	for _, rel := range files {
		if IsReserved(rel) || strings.HasPrefix(rel, "daily/") {
			continue
		}
		if scope == "wiki" && (rel == "user.md" || rel == "now.md") {
			continue
		}

		doc, err := ReadDocument(rootDir, rel)
		if err != nil {
			continue
		}

		displayRel := rel
		if displayPrefix != "" {
			displayRel = path.Join(displayPrefix, rel)
		}

		if strings.EqualFold(path.Base(rel), "glossary.md") {
			gEntries := ParseGlossaryEntries(displayRel, scope, doc.Body)
			entries = append(entries, gEntries...)
			continue
		}

		if !doc.IsConcept() || !doc.RecallEnabled() {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(doc.FM.Status), "deprecated") {
			continue
		}
		desc := sanitizeSingleLine(doc.FM.Description)
		if desc == "" {
			continue
		}

		stem := strings.TrimSuffix(path.Base(rel), path.Ext(rel))
		title := doc.HeadingTitle()
		if title == "" {
			title = stem
		}

		triggers := buildConceptTriggers(title, stem, doc.FM.Aliases)
		if len(triggers) == 0 {
			continue
		}

		entry := TermEntry{
			ID:          scope + ":" + displayRel,
			Term:        title,
			Kind:        strings.TrimSpace(doc.FM.Type),
			Description: desc,
			RelPath:     displayRel,
			SourceScope: scope,
			Triggers:    triggers,
			Links:       extractBodyLinks(doc),
		}
		entries = append(entries, entry)
		byPath[rel] = entry
	}

	return entries, byPath, nil
}

func buildConceptTriggers(title, stem string, aliases []string) []TermTrigger {
	var out []TermTrigger
	seen := make(map[string]bool)

	add := func(raw string) {
		trig, ok := parseTriggerSpec(raw, false)
		if !ok {
			return
		}
		key := triggerDedupKey(trig)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, trig)
	}

	for _, a := range aliases {
		add(a)
	}
	add(title)
	if !strings.EqualFold(stem, title) {
		add(stem)
	}
	return out
}

func parseTriggerSpec(raw string, forceExact bool) (TermTrigger, bool) {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, "`")
	s = strings.TrimSpace(s)
	exact := forceExact

	if idx := strings.LastIndex(strings.ToLower(s), "[exact]"); idx >= 0 && idx+len("[exact]") == len(s) {
		exact = true
		s = strings.TrimSpace(s[:idx])
		s = strings.Trim(s, "`")
		s = strings.TrimSpace(s)
	}
	if s == "" {
		return TermTrigger{}, false
	}
	if !exact && isDefaultExact(s) {
		exact = true
	}
	// Short lowercase triggers (< 3 runes) create false positives unless marked [exact].
	if !exact && utf8.RuneCountInString(s) < 3 {
		return TermTrigger{}, false
	}
	return TermTrigger{Text: s, Exact: exact}, true
}

func triggerDedupKey(t TermTrigger) string {
	if t.Exact {
		return "E:" + t.Text
	}
	return "I:" + strings.ToLower(t.Text)
}

func isDefaultExact(term string) bool {
	letters := 0
	hasLower := false
	for _, r := range term {
		if unicode.IsLetter(r) {
			letters++
			if unicode.IsLower(r) {
				hasLower = true
			}
		}
	}
	// Short ALL-CAPS acronyms (e.g. CAB, OR, IT, OKF, FSRS, LSM) default to
	// case-sensitive matching so they do not collide with common English words.
	return letters >= 2 && !hasLower && utf8.RuneCountInString(term) <= 5
}

// ParseGlossaryEntries parses bullet and Markdown-table glossary items from a
// Markdown body (outside fenced code blocks).
func ParseGlossaryEntries(relPath, sourceScope, body string) []TermEntry {
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	var out []TermEntry
	inFence := false

	for i := 0; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence || trimmed == "" {
			continue
		}

		// Markdown table: header line followed by | --- | separator line.
		if strings.HasPrefix(trimmed, "|") && i+1 < len(lines) && isTableSeparator(lines[i+1]) {
			cols := splitTableRow(trimmed)
			if len(cols) >= 2 {
				termCol, aliasCol, descCol := 0, -1, 1
				if len(cols) >= 3 {
					aliasCol = 1
					descCol = 2
				}
				i += 2
				for i < len(lines) {
					rowTrim := strings.TrimSpace(lines[i])
					if !strings.HasPrefix(rowTrim, "|") {
						i--
						break
					}
					cells := splitTableRow(rowTrim)
					if len(cells) > descCol {
						rawTerm := cells[termCol]
						rawAlias := ""
						if aliasCol >= 0 && aliasCol < len(cells) {
							rawAlias = cells[aliasCol]
						}
						rawDesc := cells[descCol]
						if entry, ok := buildGlossaryEntry(relPath, sourceScope, rawTerm, rawAlias, rawDesc); ok {
							out = append(out, entry)
						}
					}
					i++
				}
				continue
			}
		}

		if entry, ok := parseGlossaryBullet(relPath, sourceScope, trimmed); ok {
			out = append(out, entry)
		}
	}

	return out
}

func isTableSeparator(line string) bool {
	trimmed := strings.TrimSpace(line)
	if !strings.HasPrefix(trimmed, "|") {
		return false
	}
	cells := splitTableRow(trimmed)
	if len(cells) < 2 {
		return false
	}
	for _, c := range cells {
		c = strings.TrimSpace(c)
		if c == "" {
			return false
		}
		dashes := 0
		for _, r := range c {
			switch r {
			case '-':
				dashes++
			case ':', ' ':
			default:
				return false
			}
		}
		if dashes < 2 {
			return false
		}
	}
	return true
}

func splitTableRow(line string) []string {
	s := strings.TrimSpace(line)
	s = strings.TrimPrefix(s, "|")
	s = strings.TrimSuffix(s, "|")
	parts := strings.Split(s, "|")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func parseGlossaryBullet(relPath, sourceScope, trimmed string) (TermEntry, bool) {
	var rest string
	switch {
	case strings.HasPrefix(trimmed, "- "):
		rest = strings.TrimSpace(trimmed[2:])
	case strings.HasPrefix(trimmed, "* "):
		rest = strings.TrimSpace(trimmed[2:])
	default:
		return TermEntry{}, false
	}

	head, desc, ok := splitGlossaryHeadDesc(rest)
	if !ok {
		return TermEntry{}, false
	}

	rawTerm, rawAliases, exact := parseGlossaryHead(head)
	if rawTerm == "" {
		return TermEntry{}, false
	}
	if exact {
		rawTerm += " [exact]"
	}
	return buildGlossaryEntry(relPath, sourceScope, rawTerm, rawAliases, desc)
}

func splitGlossaryHeadDesc(s string) (string, string, bool) {
	// Require the lead token to start with backticks or bold so ordinary prose
	// bullets ("- Update something: details") are not mistaken for glossary rows.
	if !strings.HasPrefix(s, "`") && !strings.HasPrefix(s, "**") {
		return "", "", false
	}

	inBacktick := false
	inParen := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == '`' {
			inBacktick = !inBacktick
			continue
		}
		if inBacktick {
			continue
		}
		switch ch {
		case '(':
			inParen++
		case ')':
			if inParen > 0 {
				inParen--
			}
		}
		if inParen > 0 {
			continue
		}
		if strings.HasPrefix(s[i:], ": ") {
			return strings.TrimSpace(s[:i]), strings.TrimSpace(s[i+2:]), true
		}
		if strings.HasPrefix(s[i:], " — ") {
			return strings.TrimSpace(s[:i]), strings.TrimSpace(s[i+len(" — "):]), true
		}
		if strings.HasPrefix(s[i:], " -- ") {
			return strings.TrimSpace(s[:i]), strings.TrimSpace(s[i+4:]), true
		}
	}
	return "", "", false
}

func parseGlossaryHead(head string) (term string, aliases string, exact bool) {
	s := strings.TrimSpace(head)
	if strings.HasSuffix(strings.ToLower(s), "[exact]") {
		exact = true
		s = strings.TrimSpace(s[:len(s)-len("[exact]")])
	}

	// Optional trailing parenthetical alias list: `Term` (`a`, `b`).
	if strings.HasSuffix(s, ")") {
		if open := strings.LastIndexByte(s, '('); open > 0 {
			aliases = strings.TrimSpace(s[open+1 : len(s)-1])
			s = strings.TrimSpace(s[:open])
		}
	}
	if strings.HasSuffix(strings.ToLower(s), "[exact]") {
		exact = true
		s = strings.TrimSpace(s[:len(s)-len("[exact]")])
	}

	term = stripTermDecorators(s)
	return term, aliases, exact
}

func stripTermDecorators(s string) string {
	s = strings.TrimSpace(s)
	for {
		switch {
		case strings.HasPrefix(s, "**") && strings.HasSuffix(s, "**") && len(s) > 4:
			s = strings.TrimSpace(s[2 : len(s)-2])
		case strings.HasPrefix(s, "`") && strings.HasSuffix(s, "`") && len(s) > 2:
			s = strings.TrimSpace(s[1 : len(s)-1])
		default:
			return s
		}
	}
}

func buildGlossaryEntry(relPath, sourceScope, rawTerm, rawAliases, rawDesc string) (TermEntry, bool) {
	forceExact := false
	cleanedTerm := strings.TrimSpace(rawTerm)
	if strings.HasSuffix(strings.ToLower(cleanedTerm), "[exact]") {
		forceExact = true
		cleanedTerm = strings.TrimSpace(cleanedTerm[:len(cleanedTerm)-len("[exact]")])
	}
	cleanedTerm = stripTermDecorators(cleanedTerm)
	if cleanedTerm == "" {
		return TermEntry{}, false
	}

	var triggers []TermTrigger
	seen := make(map[string]bool)
	add := func(spec string, exact bool) {
		trig, ok := parseTriggerSpec(spec, exact)
		if !ok {
			return
		}
		key := triggerDedupKey(trig)
		if seen[key] {
			return
		}
		seen[key] = true
		triggers = append(triggers, trig)
	}

	// Parse alias list; a bare "exact" token marks the primary term exact-case.
	var extraAliases []string
	if strings.TrimSpace(rawAliases) != "" {
		for _, part := range strings.Split(rawAliases, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				continue
			}
			if strings.EqualFold(p, "exact") || strings.EqualFold(p, "[exact]") {
				forceExact = true
				continue
			}
			extraAliases = append(extraAliases, p)
		}
	}

	add(cleanedTerm, forceExact)
	for _, a := range extraAliases {
		add(stripTermDecorators(a), false)
	}
	if len(triggers) == 0 {
		return TermEntry{}, false
	}

	desc, linkedPath := extractGlossaryDescAndLink(relPath, rawDesc)
	if desc == "" {
		return TermEntry{}, false
	}

	var links []string
	if linkedPath != "" {
		links = []string{linkedPath}
	}

	idSlug := strings.ToLower(cleanedTerm)
	return TermEntry{
		ID:          fmt.Sprintf("%s:glossary:%s", sourceScope, idSlug),
		Term:        cleanedTerm,
		Kind:        "glossary",
		Description: desc,
		RelPath:     linkedPath,
		SourceScope: sourceScope,
		Triggers:    triggers,
		Links:       links,
	}, true
}

func extractGlossaryDescAndLink(glossaryRel, rawDesc string) (string, string) {
	desc := sanitizeSingleLine(rawDesc)
	linked := ""

	if m := trailingSeeLinkRE.FindStringSubmatchIndex(desc); m != nil {
		target := parseLinkDestination(desc[m[2]:m[3]])
		if target != "" && !strings.HasPrefix(target, "#") && !hasURIScheme(target) {
			if resolved, err := resolveRelativeTarget(glossaryRel, target); err == nil {
				linked = resolved
				desc = strings.TrimRight(strings.TrimSpace(desc[:m[0]]), ";:,")
			}
		}
	}
	if linked == "" {
		cleaned := inlineCodeRE.ReplaceAllString(desc, "")
		for _, m := range mdLinkRE.FindAllStringSubmatch(cleaned, -1) {
			target := parseLinkDestination(m[1])
			if target == "" || strings.HasPrefix(target, "#") || hasURIScheme(target) {
				continue
			}
			if resolved, err := resolveRelativeTarget(glossaryRel, target); err == nil {
				linked = resolved
				break
			}
		}
	}
	return strings.TrimSpace(desc), linked
}

type triggerCandidate struct {
	entry     TermEntry
	trigger   TermTrigger
	runes     []rune
	lowerRune []rune
}

type runeSpan struct {
	start int
	end   int
}

// MatchTerms finds non-overlapping, boundary-aware matches in promptText,
// skipping entries whose ID is in seen.
func MatchTerms(promptText string, entries []TermEntry, seen map[string]bool) []RecallMatch {
	promptRunes := []rune(promptText)
	if len(promptRunes) == 0 {
		return nil
	}
	lowerPrompt := make([]rune, len(promptRunes))
	for i, r := range promptRunes {
		lowerPrompt[i] = unicode.ToLower(r)
	}
	fenceSpans := findFenceRuneSpans(promptRunes)

	var candidates []triggerCandidate
	for _, e := range entries {
		if seen[e.ID] {
			continue
		}
		for _, trig := range e.Triggers {
			tr := []rune(trig.Text)
			if len(tr) == 0 {
				continue
			}
			lt := make([]rune, len(tr))
			for i, r := range tr {
				lt[i] = unicode.ToLower(r)
			}
			candidates = append(candidates, triggerCandidate{
				entry:     e,
				trigger:   trig,
				runes:     tr,
				lowerRune: lt,
			})
		}
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if len(a.runes) != len(b.runes) {
			return len(a.runes) > len(b.runes)
		}
		if a.entry.SourceScope != b.entry.SourceScope {
			return a.entry.SourceScope == "repo"
		}
		if (a.entry.Kind == "glossary") != (b.entry.Kind == "glossary") {
			return a.entry.Kind == "glossary"
		}
		if a.trigger.Exact != b.trigger.Exact {
			return a.trigger.Exact
		}
		return a.entry.ID < b.entry.ID
	})

	covered := make([]bool, len(promptRunes))
	matched := make(map[string]RecallMatch)

	for _, cand := range candidates {
		needle := cand.lowerRune
		haystack := lowerPrompt
		if cand.trigger.Exact {
			needle = cand.runes
			haystack = promptRunes
		}
		nLen := len(needle)
		if nLen > len(haystack) {
			continue
		}

		for pos := 0; pos <= len(haystack)-nLen; pos++ {
			if covered[pos] {
				continue
			}
			if !runesEqual(haystack[pos:pos+nLen], needle) {
				continue
			}
			matchEnd, ok := checkWordBoundaries(promptRunes, pos, pos+nLen)
			if !ok {
				continue
			}
			if anyCovered(covered, pos, matchEnd) {
				continue
			}
			for k := pos; k < matchEnd; k++ {
				covered[k] = true
			}

			inFence := isOffsetInSpans(pos, fenceSpans)
			prev, exists := matched[cand.entry.ID]
			if !exists || (prev.InCodeFence && !inFence) || (prev.InCodeFence == inFence && pos < prev.FirstOffset) {
				matched[cand.entry.ID] = RecallMatch{
					Entry:          cand.entry,
					MatchedTrigger: cand.trigger.Text,
					InCodeFence:    inFence,
					FirstOffset:    pos,
				}
			}
		}
	}

	out := make([]RecallMatch, 0, len(matched))
	for _, m := range matched {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].InCodeFence != out[j].InCodeFence {
			return !out[i].InCodeFence
		}
		if out[i].FirstOffset != out[j].FirstOffset {
			return out[i].FirstOffset < out[j].FirstOffset
		}
		return out[i].Entry.ID < out[j].Entry.ID
	})
	return out
}

func runesEqual(a, b []rune) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func anyCovered(covered []bool, start, end int) bool {
	for i := start; i < end; i++ {
		if covered[i] {
			return true
		}
	}
	return false
}

func isIdentRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-'
}

func checkWordBoundaries(text []rune, start, end int) (int, bool) {
	if start > 0 && isIdentRune(text[start-1]) {
		return 0, false
	}
	if end >= len(text) || !isIdentRune(text[end]) {
		// Also accept simple possessive ('s / ’s) on multi-rune triggers.
		if end-start >= 3 && end+1 < len(text) && (text[end] == '\'' || text[end] == '’') &&
			(text[end+1] == 's' || text[end+1] == 'S') &&
			(end+2 >= len(text) || !isIdentRune(text[end+2])) {
			return end + 2, true
		}
		return end, true
	}
	// Accept a plain English plural suffix 's' on multi-rune terms (e.g. "CABs").
	if end-start >= 3 && (text[end] == 's' || text[end] == 'S') &&
		(end+1 >= len(text) || !isIdentRune(text[end+1])) {
		return end + 1, true
	}
	return 0, false
}

func findFenceRuneSpans(text []rune) []runeSpan {
	var spans []runeSpan
	inFence := false
	fenceStart := 0
	lineStart := 0

	for i := 0; i <= len(text); i++ {
		if i < len(text) && text[i] != '\n' {
			continue
		}
		line := strings.TrimSpace(string(text[lineStart:i]))
		if strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
			if !inFence {
				inFence = true
				fenceStart = lineStart
			} else {
				spans = append(spans, runeSpan{start: fenceStart, end: i})
				inFence = false
			}
		}
		lineStart = i + 1
	}
	if inFence {
		spans = append(spans, runeSpan{start: fenceStart, end: len(text)})
	}
	return spans
}

func isOffsetInSpans(offset int, spans []runeSpan) bool {
	for _, sp := range spans {
		if offset >= sp.start && offset <= sp.end {
			return true
		}
	}
	return false
}

func findBridges(matches []RecallMatch, wikiByPath map[string]TermEntry, seen map[string]bool, limit int) []RecallBridge {
	if limit <= 0 || len(wikiByPath) == 0 {
		return nil
	}

	matchedPaths := make(map[string]bool)
	citedPaths := make(map[string]bool)
	outgoing := make(map[string]map[string]bool)
	for _, m := range matches {
		if m.Entry.SourceScope != "wiki" || m.Entry.RelPath == "" {
			continue
		}
		citedPaths[m.Entry.RelPath] = true
		if m.Entry.Kind == "glossary" {
			continue
		}
		matchedPaths[m.Entry.RelPath] = true
		if outgoing[m.Entry.RelPath] == nil {
			outgoing[m.Entry.RelPath] = make(map[string]bool)
		}
		for _, target := range m.Entry.Links {
			outgoing[m.Entry.RelPath][target] = true
		}
	}
	if len(matchedPaths) < 2 {
		return nil
	}

	type scored struct {
		entry TermEntry
		score int
	}
	var candidates []scored

	for rel, page := range wikiByPath {
		if citedPaths[rel] || seen["wiki:"+rel] || page.Description == "" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(page.Kind)) {
		case "interest", "profile", "status":
			continue
		}
		connected := make(map[string]bool)
		for _, target := range page.Links {
			if matchedPaths[target] {
				connected[target] = true
			}
		}
		for mp, targets := range outgoing {
			if targets[rel] {
				connected[mp] = true
			}
		}
		if len(connected) >= 2 {
			candidates = append(candidates, scored{entry: page, score: len(connected)})
		}
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].score != candidates[j].score {
			return candidates[i].score > candidates[j].score
		}
		return candidates[i].entry.RelPath < candidates[j].entry.RelPath
	})
	if len(candidates) > limit {
		candidates = candidates[:limit]
	}

	out := make([]RecallBridge, 0, len(candidates))
	for _, c := range candidates {
		out = append(out, RecallBridge{
			RelPath:     c.entry.RelPath,
			Title:       c.entry.Term,
			Description: c.entry.Description,
		})
	}
	return out
}

func formatRecall(matches []RecallMatch, bridges []RecallBridge, maxBytes int) string {
	if len(matches) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("Recalled wiki terms (prefer these over generic definitions; read linked files if you need full details):\n")
	for _, m := range matches {
		e := m.Entry
		label := e.Kind
		if e.SourceScope == "repo" {
			label = "repo " + label
		}
		if e.RelPath != "" {
			fmt.Fprintf(&b, "- %s (%s): %s [%s]\n", e.Term, label, e.Description, e.RelPath)
		} else {
			fmt.Fprintf(&b, "- %s (%s): %s\n", e.Term, label, e.Description)
		}
	}
	if len(bridges) > 0 {
		b.WriteString("Related bridge:\n")
		for _, br := range bridges {
			fmt.Fprintf(&b, "- %s — %s\n", br.RelPath, br.Description)
		}
	}

	text := b.String()
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text
	}
	cut := text[:maxBytes]
	if idx := strings.LastIndexByte(cut, '\n'); idx > 0 {
		return cut[:idx+1]
	}
	return cut
}

// AppendGlossaryTerm appends one Vale-clean backtick-lead term bullet to the
// vault glossary (default: entities/glossary.md) under an out-of-vault flock.
func AppendGlossaryTerm(vaultDir string, opts AddTermOptions) (string, error) {
	term := sanitizeSingleLine(opts.Term)
	desc := sanitizeSingleLine(opts.Description)
	if term == "" {
		return "", errors.New("term cannot be empty")
	}
	if desc == "" {
		return "", errors.New("description cannot be empty")
	}

	rel := strings.TrimSpace(opts.File)
	if rel == "" {
		rel = DefaultGlossaryRel
	}
	rel = path.Clean(filepath.ToSlash(rel))
	if rel == ".." || strings.HasPrefix(rel, "../") || strings.HasPrefix(rel, "/") {
		return "", fmt.Errorf("glossary path %q escapes vault root", opts.File)
	}

	var relLink string
	if link := strings.TrimSpace(opts.Link); link != "" {
		cleanLink := path.Clean(filepath.ToSlash(strings.TrimPrefix(link, "/")))
		if cleanLink == ".." || strings.HasPrefix(cleanLink, "../") {
			return "", fmt.Errorf("link target %q escapes vault root", link)
		}
		if _, err := os.Stat(filepath.Join(vaultDir, filepath.FromSlash(cleanLink))); err != nil {
			return "", fmt.Errorf("link target %q not found in vault", cleanLink)
		}
		computed, err := filepath.Rel(filepath.FromSlash(path.Dir(rel)), filepath.FromSlash(cleanLink))
		if err != nil {
			return "", err
		}
		relLink = filepath.ToSlash(computed)
	}

	var aliasParts []string
	for _, a := range opts.Aliases {
		if cleaned := sanitizeSingleLine(a); cleaned != "" {
			aliasParts = append(aliasParts, fmt.Sprintf("`%s`", cleaned))
		}
	}

	var line strings.Builder
	fmt.Fprintf(&line, "- `%s`", term)
	if len(aliasParts) > 0 {
		fmt.Fprintf(&line, " (%s)", strings.Join(aliasParts, ", "))
	}
	if opts.Exact {
		line.WriteString(" [exact]")
	}
	fmt.Fprintf(&line, ": %s", desc)
	if relLink != "" {
		if !strings.HasSuffix(desc, ".") && !strings.HasSuffix(desc, "!") && !strings.HasSuffix(desc, "?") {
			line.WriteByte('.')
		}
		linkLabel := strings.TrimSuffix(path.Base(relLink), path.Ext(relLink))
		fmt.Fprintf(&line, " See [%s](%s).", linkLabel, relLink)
	}
	line.WriteByte('\n')

	target := filepath.Join(vaultDir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return "", fmt.Errorf("create glossary directory: %w", err)
	}

	err := withTempVaultLock(vaultDir, func() error {
		existing, rerr := os.ReadFile(target)
		if rerr != nil && !errors.Is(rerr, os.ErrNotExist) {
			return fmt.Errorf("read %s: %w", rel, rerr)
		}

		if len(existing) > 0 {
			doc, perr := ParseDocument(rel, existing)
			if perr != nil {
				return fmt.Errorf("parse %s: %w", rel, perr)
			}
			for _, e := range ParseGlossaryEntries(rel, "wiki", doc.Body) {
				if opts.Exact {
					if e.Term == term {
						return fmt.Errorf("term %q already exists in %s", term, rel)
					}
				} else if strings.EqualFold(e.Term, term) {
					return fmt.Errorf("term %q already exists in %s", term, rel)
				}
			}

			var out strings.Builder
			out.Write(existing)
			if existing[len(existing)-1] != '\n' {
				out.WriteByte('\n')
			}
			out.WriteString(line.String())
			return os.WriteFile(target, []byte(out.String()), 0o644)
		}

		header := `---
type: entity
status: stable
description: Compact glossary of local terms, acronyms, and procedures for on-demand agent recall.
recall: false
---

# Glossary

Compact definitions for local acronyms, systems, and procedures injected on demand when mentioned in a session.

`
		return os.WriteFile(target, []byte(header+line.String()), 0o644)
	})
	if err != nil {
		return "", err
	}
	return rel, nil
}

type seenState struct {
	UpdatedAt string   `json:"updated_at"`
	Seen      []string `json:"seen"`
}

func resolveSeenDir(explicit string) (string, error) {
	if s := strings.TrimSpace(explicit); s != "" {
		return expandTilde(s)
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CACHE_HOME")); xdg != "" {
		return filepath.Join(xdg, "memory-wiki", "recall-seen"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cache", "memory-wiki", "recall-seen"), nil
}

func seenStatePath(seenDir, vaultDir, sessionID string) string {
	sum := sha256.Sum256([]byte(canonicalPath(vaultDir) + "\x00" + sessionID))
	return filepath.Join(seenDir, hex.EncodeToString(sum[:12])+".json")
}

func readSeenSet(path string) map[string]bool {
	seen := make(map[string]bool)
	raw, err := os.ReadFile(path)
	if err != nil {
		return seen
	}
	var st seenState
	if err := json.Unmarshal(raw, &st); err != nil {
		return seen
	}
	for _, id := range st.Seen {
		seen[id] = true
	}
	return seen
}

func writeSeenSet(path string, seen map[string]bool, now time.Time) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	data, err := json.Marshal(seenState{
		UpdatedAt: now.UTC().Format(time.RFC3339),
		Seen:      ids,
	})
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func pruneOldSeenFiles(dir string, now time.Time, ttl time.Duration) {
	if ttl <= 0 {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := now.Add(-ttl)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
