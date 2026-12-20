package wiki

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

type hookStdin struct {
	AgentType                 string `json:"agent_type"`
	Source                    string `json:"source"`
	Cwd                       string `json:"cwd"`
	IsSubagent                bool   `json:"is_subagent"`
	IsSubagentCamel           bool   `json:"isSubagent"`
	ParentConversationID      string `json:"parent_conversation_id"`
	ParentConversationIDCamel string `json:"parentConversationId"`
	ConversationID            string `json:"conversationId"`
	SessionID                 string `json:"session_id"`
	Prompt                    string `json:"prompt"`
	LastUserInput             string `json:"lastUserInput"`
	InvocationNum             *int   `json:"invocationNum"`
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
	return RunHookEvent("start", harness, vaultDir, stdin, stdout)
}

// RunHookEvent emits harness-specific hook JSON for "start" (SessionStart wake)
// or "prompt" (turn-time on-demand term recall).
func RunHookEvent(event, harness, vaultDir string, stdin io.Reader, stdout io.Writer) error {
	switch strings.ToLower(strings.TrimSpace(event)) {
	case "", "start":
		event = "start"
	case "prompt":
		event = "prompt"
	default:
		return fmt.Errorf("unknown hook event %q (expected start or prompt)", event)
	}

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
		raw, _ := io.ReadAll(io.LimitReader(stdin, 256*1024))
		_ = json.Unmarshal(raw, &meta)
	}
	if strings.TrimSpace(meta.AgentType) != "" ||
		meta.IsSubagent ||
		meta.IsSubagentCamel ||
		strings.TrimSpace(meta.ParentConversationID) != "" ||
		strings.TrimSpace(meta.ParentConversationIDCamel) != "" {
		_, err := io.WriteString(stdout, "{}\n")
		return err
	}

	if event == "prompt" {
		return runPromptHook(harness, vaultDir, meta, stdout)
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

	return encodeHookPayload(harness, "SessionStart", wakeText, stdout)
}

func runPromptHook(harness, vaultDir string, meta hookStdin, stdout io.Writer) error {
	// agy PreInvocation fires before every model call in a turn; only recall on
	// the initial invocation after a user prompt.
	if harness == "agy" && meta.InvocationNum != nil && *meta.InvocationNum > 0 {
		_, err := io.WriteString(stdout, "{}\n")
		return err
	}

	promptText := strings.TrimSpace(meta.LastUserInput)
	if promptText == "" {
		promptText = strings.TrimSpace(meta.Prompt)
	}
	if promptText == "" {
		_, err := io.WriteString(stdout, "{}\n")
		return err
	}

	sessionID := strings.TrimSpace(meta.ConversationID)
	if sessionID == "" {
		sessionID = strings.TrimSpace(meta.SessionID)
	}

	res, err := Recall(vaultDir, promptText, RecallOptions{
		Cwd:       meta.Cwd,
		SessionID: sessionID,
	})
	if err != nil || strings.TrimSpace(res.Text) == "" {
		_, werr := io.WriteString(stdout, "{}\n")
		return werr
	}

	return encodeHookPayload(harness, "UserPromptSubmit", res.Text, stdout)
}

func encodeHookPayload(harness, claudeEvent, text string, stdout io.Writer) error {
	var payload any
	switch harness {
	case "agy":
		payload = agyHookOutput{
			InjectSteps: []agyInjectStep{
				{SystemMessage: &agySystemMessage{SystemMessage: text}},
			},
		}
	case "claude":
		payload = claudeHookOutput{
			HookSpecificOutput: &claudeSpecificOutput{
				HookEventName:     claudeEvent,
				AdditionalContext: text,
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
