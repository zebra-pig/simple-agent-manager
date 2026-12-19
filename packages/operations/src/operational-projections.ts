/**
 * Stable failure codes SAM itself writes (`tasks.error_message` from the VM agent callback,
 * `taskCallbackErrorMessage`, `ClassifyPromptFailure`) and their diagnostic category. Only a
 * value that is exactly one of these is echoed back as `reasonCode`: it is SAM's own vocabulary,
 * never remote text.
 */
const KNOWN_FAILURE_CODES: Record<string, string> = {
  agent_prompt_failed: 'agent_request_failed',
  agent_prompt_deadline_exceeded: 'prompt_timeout',
  agent_crash: 'agent_crash',
  provider_overloaded: 'provider_overloaded',
  network_error: 'runtime_connection',
  model_unavailable: 'model_unavailable',
  model_provider_credential_missing: 'agent_credential',
  model_provider_credential_rejected: 'agent_credential',
  credential_rejected: 'agent_credential',
  mcp_endpoint_needs_auth: 'authorization_or_human_input',
  sam_usage_limit: 'provider_limit',
  provider_limit_reached: 'provider_limit',
};

/** `Prompt timed out after 2h0m0s` and the deadline variant are SAM's own sentences. */
const PROMPT_TIMEOUT_TEXT =
  /^prompt (?:timed out after [0-9hms.]+|cancelled \(context deadline exceeded\))$/i;

/** Allowlisted evidence only. Never return remote error text, commands, prompts or logs. */
export function diagnostic(present: unknown, code: string) {
  if (!present) return null;
  const text = typeof present === 'string' ? present : '';
  const trimmed = text.trim();
  const known = Object.hasOwn(KNOWN_FAILURE_CODES, trimmed) ? trimmed : null;
  const knownCategory = known ? KNOWN_FAILURE_CODES[known] : undefined;
  const category = knownCategory
    ? knownCategory
    : PROMPT_TIMEOUT_TEXT.test(trimmed)
      ? 'prompt_timeout'
      : /usage.limit|rate.limit|quota|credit|budget/i.test(text)
        ? 'provider_limit'
        : /disconnect|unreachable|connection|transport/i.test(text)
          ? 'runtime_connection'
          : /permission|approval|authorization/i.test(text)
            ? 'authorization_or_human_input'
            : /capacity|placement|nodes allowed|node limit|host reserve|valid host/i.test(text)
              ? 'capacity'
              : /boot|provision|startup/i.test(text)
                ? 'startup'
                : /cleanup|delet|teardown/i.test(text)
                  ? 'cleanup'
                  : 'unspecified';
  return {
    code,
    category,
    // SAM's own stable code when the stored value is exactly one; null for any other text.
    reasonCode: known ?? (PROMPT_TIMEOUT_TEXT.test(trimmed) ? 'agent_prompt_timeout' : null),
    detail: 'Details withheld; inspect the authorized SAM UI',
  };
}
export function deliveryProjection(m: Record<string, unknown>) {
  return {
    deliveryId: m.id,
    chatSessionId: m.targetSessionId,
    messageId: m.promptMessageId,
    state: m.deliveryState,
    attempts: m.deliveryAttempts,
    createdAt: m.createdAt,
    deliveredAt: m.deliveredAt,
    ackedAt: m.ackedAt,
    acceptedAt: m.acceptedAt,
    nextAttemptAt: m.nextAttemptAt,
    expiresAt: m.expiresAt,
    error: diagnostic(m.lastError, 'DELIVERY_ERROR'),
    terminal: m.terminalReason ? { present: true } : null,
    receipt: {
      supported: m.receiptSupported,
      state: m.receiptState,
      checkedAt: m.receiptCheckedAt,
    },
    consumption: 'unknown',
  };
}
export function interactionProjection(m: Record<string, unknown>) {
  // SafeSummary is itself allowlisted; do not echo new fields added to it later.
  return Object.fromEntries(
    [
      'interactionId',
      'kind',
      'state',
      'createdAt',
      'updatedAt',
      'deadlineAt',
      'answeredAt',
      'urlCompletedAt',
      'deliveryState',
    ].map((key) => [key, m[key] ?? null])
  );
}
