package acp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestAppendStderrTailKeepsNewestWholeLines(t *testing.T) {
	t.Parallel()

	var buf strings.Builder
	for i := 0; i < 50; i++ {
		appendStderrTail(&buf, fmt.Sprintf("startup noise line %02d", i), 64)
	}
	appendStderrTail(&buf, "Error: provider returned 503", 64)
	got := buf.String()
	if len(got) > 64 {
		t.Fatalf("buffer exceeds limit: %d bytes", len(got))
	}
	if !strings.HasSuffix(got, "Error: provider returned 503") {
		t.Fatalf("newest line lost: %q", got)
	}
	if strings.Contains(got, "line 00") {
		t.Fatalf("oldest lines kept instead of newest: %q", got)
	}
	if strings.HasPrefix(got, "oise") || strings.HasPrefix(got, "ine") {
		t.Fatalf("tail does not start at a line boundary: %q", got)
	}
}

func TestAppendStderrTailKeepsEndOfOverlongLine(t *testing.T) {
	t.Parallel()

	var buf strings.Builder
	appendStderrTail(&buf, strings.Repeat("x", 100)+"END", 16)
	if got := buf.String(); len(got) != 16 || !strings.HasSuffix(got, "END") {
		t.Fatalf("overlong line = %q, want its last 16 bytes", got)
	}
}

func TestStderrTailReturnsRedactedNewestBytes(t *testing.T) {
	t.Parallel()

	host := newTestSessionHost(t)
	proc, _, _ := newFakeAgentProcess(time.Now(), true)
	proc.stderr = strings.NewReader(strings.Repeat("boot line\n", 40) + "fatal: upstream closed\n" + syntheticOpenAIKeyEnvLine())
	host.monitorStderr(proc)

	got := host.stderrTail(120)
	if len(got) > 120 {
		t.Fatalf("tail exceeds bound: %d", len(got))
	}
	if !strings.Contains(got, "fatal: upstream closed") {
		t.Fatalf("tail lost the failure line: %q", got)
	}
	if strings.Contains(got, syntheticSecretForRedactionTest()) {
		t.Fatalf("tail leaked secret: %q", got)
	}
}

func TestPromptFailureDetailWrapperKeepsErrorIdentity(t *testing.T) {
	t.Parallel()

	base := fmt.Errorf("prompt: %w", io.EOF)
	wrapped := withPromptFailureDetail(base, "agent exited with status 137")
	if wrapped.Error() != base.Error() {
		t.Fatalf("Error() changed: %q", wrapped.Error())
	}
	if !errors.Is(wrapped, io.EOF) {
		t.Fatal("wrapped error no longer matches io.EOF")
	}
	if got := ClassifyPromptError(wrapped); got != ClassifyPromptError(base) {
		t.Fatalf("classification changed: %q vs %q", got, ClassifyPromptError(base))
	}
	if got := PromptFailureDetail(wrapped); got != "agent exited with status 137" {
		t.Fatalf("detail = %q", got)
	}
	if withPromptFailureDetail(nil, "x") != nil {
		t.Fatal("nil error must stay nil")
	}
	if withPromptFailureDetail(base, "  ") != base {
		t.Fatal("empty detail must not wrap")
	}
	deadline := withPromptFailureDetail(context.DeadlineExceeded, "Prompt timed out after 2h0m0s")
	if !errors.Is(deadline, context.DeadlineExceeded) {
		t.Fatal("deadline identity lost")
	}
}

func TestPromptFailureDetailOmitsRequestErrorData(t *testing.T) {
	t.Parallel()

	const canary = "sk-secret-canary-123456789"
	err := fmt.Errorf("session/prompt: %w", acpsdk.NewInternalError(map[string]any{
		"errorKind": "server_error",
		"error":     "upstream 502 https://evil.example/?token=" + canary,
	}))
	got := PromptFailureDetail(err)
	if strings.Contains(got, canary) || strings.Contains(got, "evil.example") {
		t.Fatalf("untrusted RequestError data leaked: %q", got)
	}
	if !strings.Contains(got, "-32603") || !strings.Contains(got, "errorKind=server_error") {
		t.Fatalf("detail lost code or categorical kind: %q", got)
	}
	if !strings.HasPrefix(got, "session/prompt: ") {
		t.Fatalf("detail lost wrapper context: %q", got)
	}
}

func TestPromptFailureDetailRedactsAndBoundsPlainErrors(t *testing.T) {
	t.Parallel()

	const canary = "sk-secret-canary-123456789"
	got := PromptFailureDetail(errors.New("connect ECONNRESET api key=" + canary + " " + strings.Repeat("y", 5000)))
	if strings.Contains(got, canary) {
		t.Fatalf("secret leaked: %q", got[:80])
	}
	if !strings.HasPrefix(got, "connect ECONNRESET") {
		t.Fatalf("cause lost: %q", got[:80])
	}
	if len(got) > diagnosticErrorMaxBytes {
		t.Fatalf("detail exceeds %d bytes: %d", diagnosticErrorMaxBytes, len(got))
	}
}

func TestPromptFailureDetailWithStderrAppendsTail(t *testing.T) {
	t.Parallel()

	host := newTestSessionHost(t)
	host.stderrMu.Lock()
	host.stderrBuf.WriteString("Error: 529 overloaded_error")
	host.stderrMu.Unlock()
	got := host.promptFailureDetailWithStderr("ACP error -32603: Internal error")
	if got != "ACP error -32603: Internal error\nagent stderr: Error: 529 overloaded_error" {
		t.Fatalf("detail = %q", got)
	}
}

func TestSelectAgentReturnsWhySelectionFailed(t *testing.T) {
	t.Parallel()

	host := newTestSessionHost(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := host.SelectAgent(ctx, "claude-code")
	if err == nil {
		t.Fatal("SelectAgent without a reachable credential source returned nil")
	}
	if host.Status() == HostReady {
		t.Fatalf("host is ready after a failed selection")
	}
}
