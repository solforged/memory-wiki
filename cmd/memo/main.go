package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/solforged/memory-wiki/internal/wiki"
)

const version = "0.5.0"

func usage() {
	fmt.Print(`memo - OKF v0.3 personal knowledge wiki CLI and progressive-disclosure wake hooks

Usage:
  memo init [--dir <path>]                         Scaffold an OKF v0.3 vault
  memo wake [--mode auto|thin|rich] [--cwd <dir>]  Render bounded session context
  memo recall [flags] [text | -]                   Match vault and repo glossary terms for a prompt
  memo term add [flags] <term> <description>       Append a glossary entry (default: entities/glossary.md)
  memo log "<text>" | memo log -                   Append a timestamped entry to daily/YYYY-MM-DD.md
  memo lint [--strict] [--okf-only]                Validate OKF v0.3, Markdown, prose, and spelling
  memo status                                      Show vault counts, drafts, spool, and freshness
  memo search [flags] [regex]                      Search concepts and daily logs with metadata filters
  memo harvest [flags]                             Harvest new agy/omp/claude transcripts into spool/
  memo spool <list|render|prune> [flags]           Inspect, render, or prune pending dream spool batches
  memo hook [--event start|prompt] [--harness] <agy|claude>
                                                   Emit SessionStart or prompt-recall hook JSON

Environment:
  MEMORY_DIR         Override vault directory (default: ~/wiki)
  MEMO_MODE          Override wake mode when --mode=auto (thin or rich)
  MEMO_DISABLE       Set to 1 to make hooks emit {}
  MEMO_RUMDL_CONFIG  Path to rumdl config for curated wiki Markdown lint
  MEMO_VALE_CONFIG   Path to Vale config for curated wiki prose lint
  MEMO_TYPOS_CONFIG  Path to typos config for curated wiki spelling lint
`)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "memo: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		usage()
		return nil
	}
	cmd, rest := args[0], args[1:]
	switch cmd {
	case "-h", "--help", "help":
		usage()
		return nil
	case "-v", "--version", "version":
		fmt.Printf("memo %s\n", version)
		return nil
	case "init":
		return cmdInit(rest)
	case "wake":
		return cmdWake(rest)
	case "recall":
		return cmdRecall(rest)
	case "term":
		return cmdTerm(rest)
	case "log":
		return cmdLog(rest)
	case "lint":
		return cmdLint(rest)
	case "status":
		return cmdStatus(rest)
	case "search":
		return cmdSearch(rest)
	case "harvest":
		return cmdHarvest(rest)
	case "spool":
		return cmdSpool(rest)
	case "hook":
		return cmdHook(rest)
	default:
		return fmt.Errorf("unknown command %q (run `memo --help`)", cmd)
	}
}

func cmdInit(args []string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	created, err := wiki.Init(dir, time.Now())
	if err != nil {
		return err
	}
	if len(created) == 0 {
		fmt.Printf("Vault already initialized at %s\n", dir)
		return nil
	}
	fmt.Printf("Initialized OKF v0.3 vault at %s (%s)\n", dir, strings.Join(created, ", "))
	return nil
}

func cmdWake(args []string) error {
	fs := flag.NewFlagSet("wake", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	modeFlag := fs.String("mode", "auto", "disclosure mode: auto, thin, or rich")
	cwdFlag := fs.String("cwd", "", "working directory for auto mode detection")
	daysFlag := fs.Int("days", wiki.DefaultRichDays, "number of recent daily logs in rich mode")
	maxBytesFlag := fs.Int("max-bytes", 0, "maximum output bytes (default: 3500 thin, 12000 rich)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}

	mode, err := wiki.ParseWakeMode(*modeFlag)
	if err != nil {
		return err
	}
	if mode == wiki.ModeAuto {
		if envMode := strings.TrimSpace(os.Getenv("MEMO_MODE")); envMode != "" {
			mode, err = wiki.ParseWakeMode(envMode)
			if err != nil {
				return err
			}
		}
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	if !wiki.IsInitialized(dir) {
		return fmt.Errorf("vault is not initialized at %s (run `memo init`)", dir)
	}

	out, err := wiki.RenderWake(dir, wiki.WakeOptions{
		Mode:     mode,
		Cwd:      *cwdFlag,
		Days:     *daysFlag,
		MaxBytes: *maxBytesFlag,
		Now:      time.Now(),
	})
	if err != nil {
		return err
	}
	fmt.Print(out)
	return nil
}

func cmdLog(args []string) error {
	fs := flag.NewFlagSet("log", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var text string
	switch {
	case fs.NArg() == 0:
		return errors.New(`usage: memo log "<entry>" (or pass "-" to read stdin)`)
	case fs.NArg() == 1 && fs.Arg(0) == "-":
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, 64*1024))
		if err != nil {
			return err
		}
		text = string(raw)
	default:
		text = strings.Join(fs.Args(), " ")
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	rel, err := wiki.AppendDailyLog(dir, text, time.Now())
	if err != nil {
		return err
	}
	fmt.Printf("Logged to %s\n", rel)
	return nil
}

func cmdLint(args []string) error {
	fs := flag.NewFlagSet("lint", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	strict := fs.Bool("strict", false, "exit non-zero on warnings as well as errors")
	okfOnly := fs.Bool("okf-only", false, "skip external rumdl, vale, and typos linters")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	findings, err := wiki.LintWithOptions(dir, wiki.LintOptions{
		Now:      time.Now(),
		External: !*okfOnly,
	})
	if err != nil {
		return err
	}

	var errs, warns int
	for _, f := range findings {
		fmt.Println(f.String())
		if f.Severity == wiki.SeverityError {
			errs++
		} else {
			warns++
		}
	}
	if errs == 0 && warns == 0 {
		fmt.Printf("OKF v0.3 lint passed (%s)\n", dir)
		return nil
	}
	if errs > 0 || (*strict && warns > 0) {
		return fmt.Errorf("lint found %d error(s), %d warning(s)", errs, warns)
	}
	fmt.Printf("OKF v0.3 lint passed with %d warning(s)\n", warns)
	return nil
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	if !wiki.IsInitialized(dir) {
		return fmt.Errorf("vault is not initialized at %s (run `memo init`)", dir)
	}
	st, err := wiki.Status(dir, time.Now())
	if err != nil {
		return err
	}

	ver := st.OKFVersion
	if ver == "" {
		ver = "(unspecified)"
	}
	fmt.Printf("Vault:      %s\n", st.Dir)
	fmt.Printf("OKF spec:   %s\n", ver)
	fmt.Printf("Concepts:   %d", st.ConceptCount)
	if len(st.CountsByType) > 0 {
		types := make([]string, 0, len(st.CountsByType))
		for t := range st.CountsByType {
			types = append(types, t)
		}
		sort.Strings(types)
		parts := make([]string, 0, len(types))
		for _, t := range types {
			parts = append(parts, fmt.Sprintf("%s=%d", t, st.CountsByType[t]))
		}
		fmt.Printf(" (%s)", strings.Join(parts, ", "))
	}
	fmt.Println()
	if st.DailyCount > 0 {
		fmt.Printf("Daily logs: %d (latest %s, %d since last /tend)\n", st.DailyCount, st.LatestDailyDate, st.UntendedDailyDays)
	} else {
		fmt.Println("Daily logs: 0")
	}
	if len(st.DraftConcepts) > 0 {
		fmt.Printf("Drafts:     %d (%s)\n", len(st.DraftConcepts), strings.Join(st.DraftConcepts, ", "))
	} else {
		fmt.Println("Drafts:     0")
	}
	fmt.Printf("Spool:      %d pending batch(es)\n", st.PendingSpoolBatches)
	if len(st.StaleConcepts) > 0 {
		fmt.Printf("Stale:      %s\n", strings.Join(st.StaleConcepts, ", "))
	} else {
		fmt.Println("Stale:      none")
	}
	return nil
}

func cmdSearch(args []string) error {
	fs := flag.NewFlagSet("search", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	typeFlag := fs.String("type", "", "filter by OKF frontmatter type")
	statusFlag := fs.String("status", "", "filter by OKF frontmatter status")
	staleFlag := fs.Bool("stale", false, "only show concepts past stale_after")
	limitFlag := fs.Int("limit", 30, "maximum matches to print")
	if err := fs.Parse(args); err != nil {
		return err
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	query := strings.Join(fs.Args(), " ")
	hits, total, err := wiki.Search(dir, wiki.SearchOptions{
		Query:      query,
		TypeFilter: *typeFlag,
		Status:     *statusFlag,
		StaleOnly:  *staleFlag,
		Limit:      *limitFlag,
		Now:        time.Now(),
	})
	if err != nil {
		return err
	}
	if total == 0 {
		fmt.Println("No matches.")
		return nil
	}
	for _, h := range hits {
		if h.LineNum > 0 {
			fmt.Printf("%s:%d: %s\n", h.RelPath, h.LineNum, h.LineText)
			continue
		}
		meta := h.Type
		if h.Status != "" {
			meta += ", " + h.Status
		}
		if h.Stale {
			meta += ", stale"
		}
		if h.Description != "" {
			fmt.Printf("%s (%s) — %s\n", h.RelPath, meta, h.Description)
		} else {
			fmt.Printf("%s (%s)\n", h.RelPath, meta)
		}
	}
	if total > len(hits) {
		fmt.Printf("Showing %d of %d matches (use --limit or a narrower query).\n", len(hits), total)
	}
	return nil
}

func cmdHook(args []string) error {
	fs := flag.NewFlagSet("hook", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	eventFlag := fs.String("event", "start", "hook event: start or prompt")
	harnessFlag := fs.String("harness", "", "harness name (agy or claude)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	harness := *harnessFlag
	if harness == "" && fs.NArg() == 1 {
		harness = fs.Arg(0)
	} else if harness == "" || fs.NArg() > 0 {
		return errors.New("usage: memo hook [--event start|prompt] [--harness] <agy|claude>")
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	return wiki.RunHookEvent(*eventFlag, harness, dir, os.Stdin, os.Stdout)
}

type stringListFlag []string

func (s *stringListFlag) String() string { return strings.Join(*s, ", ") }
func (s *stringListFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

func cmdRecall(args []string) error {
	fs := flag.NewFlagSet("recall", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	cwdFlag := fs.String("cwd", "", "working directory for repo-local .agents overlay")
	sessionFlag := fs.String("session", "", "session ID for per-conversation deduplication")
	noDedupe := fs.Bool("no-dedupe", false, "ignore and do not update per-session dedupe cache")
	maxTerms := fs.Int("max-terms", wiki.DefaultRecallMaxTerms, "maximum matched terms to emit")
	maxBytes := fs.Int("max-bytes", wiki.DefaultRecallMaxBytes, "maximum output bytes")
	jsonOut := fs.Bool("json", false, "emit structured JSON result")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var promptText string
	switch {
	case fs.NArg() == 0 || (fs.NArg() == 1 && fs.Arg(0) == "-"):
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, 256*1024))
		if err != nil {
			return err
		}
		promptText = string(raw)
	default:
		promptText = strings.Join(fs.Args(), " ")
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}

	res, err := wiki.Recall(dir, promptText, wiki.RecallOptions{
		Cwd:       *cwdFlag,
		SessionID: *sessionFlag,
		NoDedupe:  *noDedupe,
		MaxTerms:  *maxTerms,
		MaxBytes:  *maxBytes,
		Now:       time.Now(),
	})
	if err != nil {
		return err
	}
	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		return enc.Encode(res)
	}
	fmt.Print(res.Text)
	return nil
}

func cmdTerm(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: memo term add [flags] <term> <description>")
	}
	sub, rest := args[0], args[1:]
	if sub != "add" {
		return fmt.Errorf("unknown term subcommand %q (expected add)", sub)
	}

	fs := flag.NewFlagSet("term add", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	fileFlag := fs.String("file", wiki.DefaultGlossaryRel, "vault-relative glossary Markdown file")
	exactFlag := fs.Bool("exact", false, "require case-sensitive matching for this term")
	linkFlag := fs.String("link", "", "optional vault-relative path to link in the entry")
	var aliases stringListFlag
	fs.Var(&aliases, "alias", "additional trigger phrase or acronym (repeatable)")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if fs.NArg() < 2 {
		return errors.New("usage: memo term add [--exact] [--alias <text>] [--link <path>] <term> <description>")
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	term := fs.Arg(0)
	desc := strings.Join(fs.Args()[1:], " ")
	rel, err := wiki.AppendGlossaryTerm(dir, wiki.AddTermOptions{
		File:        *fileFlag,
		Term:        term,
		Description: desc,
		Aliases:     aliases,
		Exact:       *exactFlag,
		Link:        *linkFlag,
	})
	if err != nil {
		return err
	}
	fmt.Printf("Added %q to %s\n", term, rel)
	return nil
}

func cmdHarvest(args []string) error {
	fs := flag.NewFlagSet("harvest", flag.ContinueOnError)
	dirFlag := fs.String("dir", "", "vault directory")
	stateFlag := fs.String("state", "", "host-local cursor state file")
	hostFlag := fs.String("host", "", "host label for spool batch filenames")
	lookbackFlag := fs.Duration("lookback", wiki.DefaultHarvestLookback, "max age for untracked transcripts on first sight (0 disables)")
	dryRunFlag := fs.Bool("dry-run", false, "scan transcripts without writing spool batches or updating cursor state")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	if !wiki.IsInitialized(dir) {
		return fmt.Errorf("vault is not initialized at %s (run `memo init`)", dir)
	}

	res, err := wiki.Harvest(dir, wiki.HarvestOptions{
		StatePath: *stateFlag,
		Host:      *hostFlag,
		Lookback:  *lookbackFlag,
		DryRun:    *dryRunFlag,
		Now:       time.Now(),
	})
	if err != nil {
		return err
	}

	if res.SessionsHarvest == 0 {
		fmt.Printf("No new transcript turns to harvest (scanned %d file(s), skipped %d #nodream).\n", res.FilesScanned, res.SkippedNoDream)
		return nil
	}
	if res.DryRun {
		fmt.Printf("Would harvest %d session(s) (%d turns) from %d file(s) (skipped %d #nodream).\n",
			res.SessionsHarvest, res.TurnsHarvested, res.FilesScanned, res.SkippedNoDream)
		return nil
	}
	fmt.Printf("Harvested %d session(s) (%d turns) into %s\n",
		res.SessionsHarvest, res.TurnsHarvested, strings.Join(res.BatchRelPaths, ", "))
	return nil
}

func cmdSpool(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: memo spool <list|render|prune> [flags]")
	}
	sub, rest := args[0], args[1:]
	switch sub {
	case "list":
		fs := flag.NewFlagSet("spool list", flag.ContinueOnError)
		dirFlag := fs.String("dir", "", "vault directory")
		pathsOnly := fs.Bool("paths-only", false, "print only relative spool batch paths")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() > 0 {
			return fmt.Errorf("unexpected argument %q", fs.Arg(0))
		}
		dir, err := wiki.ResolveDir(*dirFlag)
		if err != nil {
			return err
		}
		entries, err := wiki.ListSpool(dir)
		if err != nil {
			return err
		}
		if len(entries) == 0 {
			if !*pathsOnly {
				fmt.Println("No pending spool batches.")
			}
			return nil
		}
		for _, e := range entries {
			if *pathsOnly {
				fmt.Println(e.RelPath)
				continue
			}
			fmt.Printf("%s  host=%s  sessions=%d  turns=%d  bytes=%d  harvested=%s\n",
				e.RelPath, e.Host, e.SessionCount, e.TurnCount, e.Bytes, e.HarvestedAt)
		}
		return nil

	case "render":
		fs := flag.NewFlagSet("spool render", flag.ContinueOnError)
		dirFlag := fs.String("dir", "", "vault directory")
		maxBytes := fs.Int("max-bytes", wiki.DefaultRenderMaxB, "maximum rendered bytes across included batches")
		manifestOut := fs.String("manifest-out", "", "write newline-separated included spool paths to this file")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		dir, err := wiki.ResolveDir(*dirFlag)
		if err != nil {
			return err
		}
		rendered, included, err := wiki.RenderSpool(dir, fs.Args(), *maxBytes)
		if err != nil {
			return err
		}
		if strings.TrimSpace(*manifestOut) != "" {
			body := ""
			if len(included) > 0 {
				body = strings.Join(included, "\n") + "\n"
			}
			if err := os.WriteFile(*manifestOut, []byte(body), 0o600); err != nil {
				return fmt.Errorf("write manifest %s: %w", *manifestOut, err)
			}
		}
		fmt.Print(rendered)
		return nil

	case "prune":
		fs := flag.NewFlagSet("spool prune", flag.ContinueOnError)
		dirFlag := fs.String("dir", "", "vault directory")
		manifestPath := fs.String("manifest", "", "read newline-separated spool paths from this file")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		dir, err := wiki.ResolveDir(*dirFlag)
		if err != nil {
			return err
		}
		paths := append([]string(nil), fs.Args()...)
		if strings.TrimSpace(*manifestPath) != "" {
			raw, err := os.ReadFile(*manifestPath)
			if err != nil {
				return fmt.Errorf("read manifest %s: %w", *manifestPath, err)
			}
			for _, line := range strings.Split(string(raw), "\n") {
				if trimmed := strings.TrimSpace(line); trimmed != "" {
					paths = append(paths, trimmed)
				}
			}
		}
		removed, err := wiki.PruneSpool(dir, paths)
		if err != nil {
			return err
		}
		fmt.Printf("Pruned %d spool batch(es)\n", removed)
		return nil

	default:
		return fmt.Errorf("unknown spool subcommand %q (expected list, render, or prune)", sub)
	}
}
