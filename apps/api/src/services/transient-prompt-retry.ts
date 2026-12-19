/**
 * One automatic retry of a task whose prompt failed for a temporary reason (provider overload,
 * a dropped connection, a 5xx). The VM agent already retries such errors inside the prompt
 * (`ACP_PROMPT_RETRY_MAX_RETRIES`); when they outlast that, the task used to fail outright with
 * `agent_prompt_failed`. Now the first such failure of a task keeps it running and tells the
 * agent to continue, once; any later one fails the task as before.
 *
 * Only non-fatal failures qualify (`promptFailureFatal: false` from the VM agent): the agent
 * session is still ready, so the continuation prompt reaches the same conversation. A failure
 * report from an older VM agent (no flag) never retries.
 */
import { resolveDurableExecutionConfig } from '../durable-objects/project-data/durable-execution-config';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import * as projectDataService from './project-data';

/** Characters of the agent's failure detail kept in status events and activity. */
export const PROMPT_FAILURE_DETAIL_MAX_CHARS = 2_000;

/** Bound and trim the VM agent's failure detail; empty becomes null. */
export function boundedPromptFailureDetail(detail: string | null | undefined): string | null {
  const trimmed = detail?.trim();
  if (!trimmed) return null;
  return trimmed.length > PROMPT_FAILURE_DETAIL_MAX_CHARS
    ? `${trimmed.slice(0, PROMPT_FAILURE_DETAIL_MAX_CHARS - 1)}…`
    : trimmed;
}

/** Codes the VM agent assigns to failures that a later attempt can get past. */
const TRANSIENT_CODES = new Set(['provider_overloaded', 'network_error']);

/** Signs of a temporary failure in the detail of an otherwise unclassified failure. */
const TRANSIENT_DETAIL =
  /\b(?:50[0234]|529)\b|overloaded|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|connection (?:reset|closed|refused)|stream (?:closed|disconnected|error)|temporarily unavailable|service unavailable|bad gateway|gateway timeout|timed out|\b429\b|rate.?limit/i;

/** A failure a retry cannot fix, even when the detail also looks temporary. */
const PERMANENT_DETAIL =
  /credential|unauthori[sz]ed|authentication|forbidden|permission denied|\b40[13]\b|invalid[_ ]api[_ ]key|usage.?limit|quota|billing|insufficient|model[^\n]{0,40}(?:not found|not supported|unavailable)|invalid_request|context length|too many tokens/i;

/** Whether a failed prompt is worth one automatic retry, by its stable code and detail. */
export function isTransientPromptFailure(
  code: string | null | undefined,
  detail: string | null | undefined
): boolean {
  const normalized = code?.trim() ?? '';
  const text = detail ?? '';
  if (PERMANENT_DETAIL.test(text)) return false;
  if (TRANSIENT_CODES.has(normalized)) return true;
  return normalized === 'agent_prompt_failed' && TRANSIENT_DETAIL.test(text);
}

/** One retry per task: the delivery id is the durable marker that it was used. */
export function transientRetryDeliveryId(taskId: string): string {
  return `transient-retry-${taskId}`;
}

export function transientRetryPrompt(code: string): string {
  return `The previous attempt failed with a temporary error (${code}). SAM retried once automatically. Continue with your task from where you left off.`;
}

export type TransientRetryOutcome =
  /** The continuation was queued now: keep the task running. */
  | 'queued'
  /** This failure report repeats the one that queued the still-pending continuation. */
  | 'pending'
  /** The task already used its retry, or nothing could deliver one: fail as before. */
  | 'unavailable';

/** Queue the task's one continuation prompt. Never throws. */
export async function queueTransientPromptRetry(
  env: Env,
  input: { projectId: string; taskId: string; chatSessionId: string; code: string }
): Promise<TransientRetryOutcome> {
  const config = resolveDurableExecutionConfig(env);
  if (!config.deliveryEnabled) return 'unavailable';
  const prompt = transientRetryPrompt(input.code);
  try {
    const accepted = await projectDataService.acceptPromptDelivery(env, input.projectId, {
      deliveryId: transientRetryDeliveryId(input.taskId),
      targetSessionId: input.chatSessionId,
      displayContent: prompt,
      deliveryContent: prompt,
      sourceTaskId: input.taskId,
      senderType: 'system',
      senderId: 'transient-retry',
      messageClass: 'deliver',
      // SAM's own continuation of a live task (guarded to the task's own chat while it is live).
      sourceKind: 'checkpoint_continuation',
      ttlMs: config.ttlMs,
      metadata: { reason: 'transient_prompt_failure', code: input.code },
    });
    if (accepted.transcriptInserted) return 'queued';
    // The delivery id was used before. While it is still waiting to be delivered this report is
    // a repeat of the failure that queued it. Once it is being delivered (or was), a new failure
    // is the retry's own: the task has had its one retry and fails as before.
    const state = accepted.message.deliveryState;
    return state === 'queued' || state === 'retry_wait' ? 'pending' : 'unavailable';
  } catch (error) {
    log.error('task.transient_retry_queue_failed', {
      projectId: input.projectId,
      taskId: input.taskId,
      ...serializeError(error),
    });
    return 'unavailable';
  }
}
