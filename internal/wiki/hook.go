package wiki

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

type hookStdin struct {
	AgentType            string `json:"agent_type"`
	Source               string `json:"source"`
	Cwd                  string `json:"cwd"`
	IsSubagent           bool   `json:"is_subagent"`
	ParentConversationID string `json:"parent_conversation_id"`
}

type agyHookOutput struct {
	InjectSteps []agyInjectStep `json:"injectSteps,omitempty"`
}

type agyInjectStep struct {
	SystemMessage *agySystemMessage `json:"systemMessage,omitempty"`
}

type agySystemMessage struct {
	SystemMessage string `json:"systemMessage"`
}

type claudeHookOutput struct {
	HookSpecificOutput *claudeSpecificOutput `json:"hookSpecificOutput,omitempty"`
}

type claudeSpecificOutput struct {
	HookEventName     string `json:"hookEventName"`
	AdditionalContext string `json:"additionalContext"`
}

// RunHook emits harness-specific SessionStart JSON. It validates the harness
// first, then fails open (emitting {}) when disabled, invoked inside a
// subagent, or when the vault is uninitialized.
func RunHook(harness, vaultDir string, stdin io.Reader, stdout io.Writer) error {
	switch harness {
	case "agy", "claude":
	default:
		return fmt.Errorf("unknown hook harness %q (expected agy or claude)", harness)
	}

	if strings.TrimSpace(os.Getenv("MEMO_DISABLE")) == "1" {
		_, err := io.WriteString(stdout, "{}\n")
		return err
	}

	var meta hookStdin
	if stdin != nil && !isTerminalReader(stdin) {
		raw, _ := io.ReadAll(io.LimitReader(stdin, 64*1024))
		_ = json.Unmarshal(raw, &meta)
	}
	if strings.TrimSpace(meta.AgentType) != "" || meta.IsSubagent || strings.TrimSpace(meta.ParentConversationID) != "" {
		_, err := io.WriteString(stdout, "{}\n")
		return err
	}

	if !IsInitialized(vaultDir) {
		_, err := io.WriteString(stdout, "{}\n")
		return err
	}

	mode := ModeAuto
	if envMode := strings.TrimSpace(os.Getenv("MEMO_MODE")); envMode != "" {
		if parsed, err := ParseWakeMode(envMode); err == nil {
			mode = parsed
		}
	}

	wakeText, err := RenderWake(vaultDir, WakeOptions{
		Mode: mode,
		Cwd:  meta.Cwd,
	})
	if err != nil || strings.TrimSpace(wakeText) == "" {
		_, werr := io.WriteString(stdout, "{}\n")
		return werr
	}

	var payload any
	switch harness {
	case "agy":
		payload = agyHookOutput{
			InjectSteps: []agyInjectStep{
				{SystemMessage: &agySystemMessage{SystemMessage: wakeText}},
			},
		}
	case "claude":
		payload = claudeHookOutput{
			HookSpecificOutput: &claudeSpecificOutput{
				HookEventName:     "SessionStart",
				AdditionalContext: wakeText,
			},
		}
	}

	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	return enc.Encode(payload)
}

func isTerminalReader(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}
