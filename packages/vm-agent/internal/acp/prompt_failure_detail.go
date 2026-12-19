package acp

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
)

// promptFailureStderrTailBytes bounds the agent stderr tail attached to a
// failed prompt's detail. The detail as a whole stays within
// diagnosticErrorMaxBytes.
const promptFailureStderrTailBytes = 1024

// promptFailureDetailError carries a redacted, bounded description of why a
// prompt failed to the task callback. Error() and Unwrap() return the wrapped
// error unchanged, so classification (ClassifyPromptError, errors.Is/As on
// deadlines, EOF, provider limits) sees exactly what it saw before.
type promptFailureDetailError struct {
	err    error
	detail string
}

func (e *promptFailureDetailError) Error() string { return e.err.Error() }
func (e *promptFailureDetailError) Unwrap() error { return e.err }

// withPromptFailureDetail attaches detail (already redacted) to err. A nil err
// stays nil; an empty detail leaves err unwrapped.
func withPromptFailureDetail(err error, detail string) error {
	if err == nil || strings.TrimSpace(detail) == "" {
		return err
	}
	return &promptFailureDetailError{err: err, detail: detail}
}

// PromptFailureDetail returns the redacted, byte-bounded cause of a failed
// prompt for the control plane: the detail recorded where the prompt failed,
// or else a safe description of the error itself. An ACP RequestError is
// described by its code, message and categorical fields only, never its
// free-form data, which is untrusted wrapper metadata (URLs, tokens).
func PromptFailureDetail(err error) string {
	if err == nil {
		return ""
	}
	var detailed *promptFailureDetailError
	if errors.As(err, &detailed) {
		return truncateToByteBudget(redactAgentDiagnosticText(detailed.detail), diagnosticErrorMaxBytes)
	}
	return truncateToByteBudget(redactAgentDiagnosticText(safePromptErrorText(err)), diagnosticErrorMaxBytes)
}

// safePromptErrorText describes err without an ACP RequestError's data blob.
func safePromptErrorText(err error) string {
	var request *acpsdk.RequestError
	if !errors.As(err, &request) {
		return err.Error()
	}
	text := fmt.Sprintf("ACP error %d: %s", request.Code, request.Message)
	var data map[string]any
	if len(request.Data) > 0 && json.Unmarshal(request.Data, &data) == nil {
		// Only the categorical fields the classifier reads; everything else in
		// data is untrusted (see ClassifyPromptError).
		for _, key := range []string{"errorKind", "codexErrorInfo"} {
			if value, ok := data[key].(string); ok && value != "" && len(value) <= 64 {
				text += fmt.Sprintf(" (%s=%s)", key, value)
			}
		}
	}
	// A wrapper around the RequestError may add context in front of it.
	if outer := err.Error(); outer != request.Error() {
		if prefix, _, found := strings.Cut(outer, request.Error()); found && strings.TrimSpace(prefix) != "" {
			text = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(prefix), ":")) + ": " + text
		}
	}
	return text
}

// promptFailureDetailWithStderr joins a failure description with the newest
// agent stderr lines, which usually name the real cause (exit reason,
// provider error) that the ACP error itself does not.
func (h *SessionHost) promptFailureDetailWithStderr(description string) string {
	description = strings.TrimSpace(description)
	tail := h.stderrTail(promptFailureStderrTailBytes)
	if tail == "" {
		return description
	}
	if description == "" {
		return "agent stderr: " + tail
	}
	return description + "\nagent stderr: " + tail
}

// tailBytes keeps the last maxBytes of text, starting at a line boundary when
// one is available.
func tailBytes(text string, maxBytes int) string {
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text
	}
	text = text[len(text)-maxBytes:]
	if cut := strings.IndexByte(text, '\n'); cut >= 0 && cut+1 < len(text) {
		text = text[cut+1:]
	}
	return text
}
