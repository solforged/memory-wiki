package main

import (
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

const version = "0.3.0"

func usage() {
	fmt.Print(`memo - OKF v0.3 personal knowledge wiki CLI and progressive-disclosure wake hooks

Usage:
  memo init [--dir <path>]                         Scaffold an OKF v0.3 vault
  memo wake [--mode auto|thin|rich] [--cwd <dir>]  Render bounded session context
  memo log "<text>" | memo log -                   Append a timestamped entry to daily/YYYY-MM-DD.md
  memo lint [--strict] [--okf-only]                Validate OKF v0.3, Markdown, prose, and spelling
  memo status                                      Show vault counts, freshness, and un-tended logs
  memo search [flags] [regex]                      Search concepts and daily logs with metadata filters
  memo hook [--harness] <agy|claude>               Emit SessionStart hook JSON for a coding harness

Environment:
  MEMORY_DIR         Override vault directory (default: ~/wiki)
  MEMO_MODE          Override wake mode when --mode=auto (thin or rich)
  MEMO_DISABLE       Set to 1 to make SessionStart hooks emit {}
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
	case "log":
		return cmdLog(rest)
	case "lint":
		return cmdLint(rest)
	case "status":
		return cmdStatus(rest)
	case "search":
		return cmdSearch(rest)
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
	harnessFlag := fs.String("harness", "", "harness name (agy or claude)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	harness := *harnessFlag
	if harness == "" && fs.NArg() == 1 {
		harness = fs.Arg(0)
	} else if harness == "" || fs.NArg() > 0 {
		return errors.New("usage: memo hook [--harness] <agy|claude>")
	}

	dir, err := wiki.ResolveDir(*dirFlag)
	if err != nil {
		return err
	}
	return wiki.RunHook(harness, dir, os.Stdin, os.Stdout)
}
