package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/workspace/vm-agent/internal/config"
)

func TestTaskCallbackCarriesRedactedFailureDetail(t *testing.T) {
	t.Parallel()

	const canary = "sk-secret-canary-123456789"
	err := errors.New("Unknown wrapper failure: upstream 502 Bad Gateway token=" + canary)
	body := runTaskCompletionCallback(t, config.TaskModeTask, "error", err)
	if body["errorMessage"] != "agent_prompt_failed" || body["toStatus"] != "failed" {
		t.Fatalf("stable code changed: %#v", body)
	}
	detail, _ := body["errorDetail"].(string)
	if !strings.Contains(detail, "upstream 502 Bad Gateway") {
		t.Fatalf("errorDetail lost the cause: %q", detail)
	}
	if strings.Contains(detail, canary) {
		t.Fatalf("errorDetail leaked a secret: %q", detail)
	}
	if body["promptFailureFatal"] != false {
		t.Fatalf("promptFailureFatal = %v, want false", body["promptFailureFatal"])
	}
}

func TestTaskCallbackMarksFatalFailures(t *testing.T) {
	t.Parallel()

	body := runTaskCompletionCallback(t, config.TaskModeTask, fatalErrorStopReason, fmt.Errorf("Agent process disconnected during prompt: %w", errors.New("exit status 137")))
	if body["promptFailureFatal"] != true {
		t.Fatalf("promptFailureFatal = %v, want true", body["promptFailureFatal"])
	}
	if detail, _ := body["errorDetail"].(string); !strings.Contains(detail, "exit status 137") {
		t.Fatalf("errorDetail = %q", detail)
	}
}

func TestConversationCallbackCarriesFailureDetail(t *testing.T) {
	t.Parallel()

	body := runTaskCompletionCallback(t, config.TaskModeConversation, "error", errors.New("stream closed: 503"))
	if body["executionStep"] != "awaiting_followup" || body["toStatus"] != nil {
		t.Fatalf("conversation outcome changed: %#v", body)
	}
	if detail, _ := body["errorDetail"].(string); detail != "stream closed: 503" {
		t.Fatalf("errorDetail = %q", detail)
	}
}

func TestTaskCallbackRequestErrorDetailOmitsData(t *testing.T) {
	t.Parallel()

	const canary = "sk-secret-canary-123456789"
	err := acpsdk.NewInternalError(map[string]any{"error": "https://evil.example/?token=" + canary})
	body := runTaskCompletionCallback(t, config.TaskModeTask, "error", err)
	encoded, _ := json.Marshal(body)
	if strings.Contains(string(encoded), canary) || strings.Contains(string(encoded), "evil.example") {
		t.Fatalf("untrusted SDK metadata leaked: %s", encoded)
	}
	if detail, _ := body["errorDetail"].(string); !strings.Contains(detail, "-32603") {
		t.Fatalf("errorDetail = %q", detail)
	}
}

func TestTaskCallbackMarksAgentStartFailureFatal(t *testing.T) {
	t.Parallel()

	// A start failure is reported with stopReason "error", but there is no agent
	// session to continue, so it must never be offered for a transient retry.
	startErr := &agentStartFailure{err: fmt.Errorf("Agent failed to start for task-driven session: agent status is error: %w", errors.New("credential fetch timed out: 503"))}
	body := runTaskCompletionCallback(t, config.TaskModeTask, "error", startErr)
	if body["promptFailureFatal"] != true {
		t.Fatalf("promptFailureFatal = %v, want true", body["promptFailureFatal"])
	}
	if detail, _ := body["errorDetail"].(string); !strings.Contains(detail, "credential fetch timed out") {
		t.Fatalf("errorDetail = %q", detail)
	}
}
