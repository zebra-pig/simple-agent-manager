import { TASK_TERMINAL_STATUSES } from '@simple-agent-manager/shared';
import { createModuleLogger, serializeError } from '@simple-agent-manager/worker-core';
import * as v from 'valibot';

import { readProjectEventWakeLeaseUntil } from './project-events-wake-delivery';
import {
  CANDIDATE_GATE_META_PREFIX,
  claimReconciliationCandidate,
  clearReconciliationCandidateGate,
  deferReconciliationCandidateUntil,
  excludeReconciliationCandidateForTask,
  readReconciliationCursor,
  type ReconciliationCursor,
  recordReconciliationCandidateInconclusive,
  resetReconciliationCursor,
  writeReconciliationCursor,
} from './reconciliation-candidate-state';
import { RECONCILIATION_EPISODE_PREFIX } from './reconciliation-episode';
import {
  maxCandidatesPerSweep,
  promptHardStallMs,
  promptSoftStallMs,
  reconciliationCandidateLeaseMs,
  reconciliationIdleMs,
  reconciliationProbeMaxAttempts,
} from './reconciliation-thresholds';
import { parseRowOrNull } from './row-schemas';
import { freshRuntimeWorkProgressAt } from './runtime-work-progress';
import { hasRegisteredWait } from './stalled-task-watch';
import type { Env } from './types';

const log = createModuleLogger('reconciliation');

export interface ReconciliationCandidate {
  sessionId: string;
  workspaceId: string;
  taskId: string;
  projectId: string;
  acpSessionId: string;
  lastActivityAt: number;
  idleDurationMs: number;
  action: 'checkin' | 'observe_prompt' | 'cancel_prompt';
  promptStartedAt: number | null;
  promptAgeMs: number | null;
  /** For an observed open turn: when its silence reaches the stall ceiling (cancel is due). */
  stallDeadlineAt?: number | null;
}

const SessionStateRowSchema = v.object({
  activity: v.nullable(v.string()),
  activity_at: v.nullable(v.number()),
  prompt_started_at: v.nullable(v.number()),
  runtime_work_state: v.nullable(v.string()),
  runtime_work_progress_at: v.nullable(v.number()),
  runtime_work_updated_at: v.nullable(v.number()),
});

interface LocalCandidateRow {
  session_id: unknown;
  workspace_id: unknown;
  task_id: unknown;
  last_activity_at: unknown;
  last_message_at?: unknown;
}

function selectLocalCandidatePage(
  sql: SqlStorage,
  idleThreshold: number,
  candidateLimit: number,
  cursor: ReconciliationCursor | null
): LocalCandidateRow[] {
  const cursorActivity = cursor?.lastActivityAt ?? null;
  const cursorSessionId = cursor?.sessionId ?? null;
  return sql
    .exec(
      `WITH local_candidates AS (
         SELECT
           cs.id AS session_id,
           COALESCE(ics.workspace_id, cs.workspace_id) AS workspace_id,
           COALESCE(ics.task_id, cs.task_id) AS task_id,
           COALESCE(
             CASE
               WHEN wa.last_message_at IS NULL THEN wa.last_terminal_activity_at
               WHEN wa.last_terminal_activity_at IS NULL THEN wa.last_message_at
               WHEN wa.last_terminal_activity_at > wa.last_message_at THEN wa.last_terminal_activity_at
               ELSE wa.last_message_at
             END,
             wa.created_at,
             cs.updated_at,
             cs.created_at,
             ics.created_at
           ) AS last_activity_at,
           wa.last_message_at AS last_message_at
         FROM chat_sessions cs
         LEFT JOIN idle_cleanup_schedule ics ON ics.session_id = cs.id
         LEFT JOIN workspace_activity wa
           ON wa.workspace_id = COALESCE(ics.workspace_id, cs.workspace_id)
         LEFT JOIN do_meta gate ON gate.key = ? || cs.id
         WHERE cs.status = 'active'
           AND COALESCE(ics.task_id, cs.task_id) IS NOT NULL
           AND COALESCE(ics.workspace_id, cs.workspace_id) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM do_meta episode WHERE episode.key = ? || cs.id
           AND json_valid(episode.value) AND json_extract(episode.value, '$.paused') = 1
       )
           AND CASE
             WHEN gate.value IS NULL OR json_valid(gate.value) = 0 THEN 1
             ELSE COALESCE(
               json_extract(gate.value, '$.excludedTaskId') != COALESCE(ics.task_id, cs.task_id),
               1
             )
           END
           AND NOT EXISTS (
             SELECT 1 FROM session_attention_markers sam
             WHERE sam.session_id = cs.id
               AND sam.resolved_at IS NULL
               AND sam.kind IN ('needs_input', 'reconciliation_checkin')
           )
       )
       SELECT session_id, workspace_id, task_id, last_activity_at, last_message_at
       FROM local_candidates
       WHERE last_activity_at <= ?
         AND (
           ? IS NULL
           OR last_activity_at > ?
           OR (last_activity_at = ? AND session_id > ?)
         )
       ORDER BY last_activity_at ASC, session_id ASC
       LIMIT ?`,
      CANDIDATE_GATE_META_PREFIX,
      RECONCILIATION_EPISODE_PREFIX,
      idleThreshold,
      cursorActivity,
      cursorActivity,
      cursorActivity,
      cursorSessionId,
      candidateLimit
    )
    .toArray() as unknown as LocalCandidateRow[];
}

interface CandidateBuildInput {
  sql: SqlStorage;
  env: Env;
  row: LocalCandidateRow;
  now: number;
  softPromptMs: number;
  hardPromptMs: number;
}

interface CandidateBuildResult {
  candidate: ReconciliationCandidate | null;
}

async function resolveCandidateProjectId(
  env: Env,
  sessionId: string,
  workspaceId: string,
  taskId: string,
  sql: SqlStorage
): Promise<string | null> {
  const now = Date.now();
  // An open question in D1 `asks` (inbox slice G) holds the check-in off, as an open question
  // marker does in the local candidate query: the agent is waiting on a person, not stalled.
  const taskRow = await env.DATABASE.prepare(
    `SELECT task_mode, status, project_id, workspace_id, chat_session_id, admission_state,
            (
              -- The task's own chat (checked against this session just below); now in epoch ms.
              SELECT MAX(COALESCE(a.expires_at, 0)) FROM asks a
               WHERE a.project_id = tasks.project_id AND a.source_session_id = tasks.chat_session_id
                 AND a.kind = 'question' AND a.status = 'open'
                 -- Only a blocking question means the agent waits on a person (inbox slice D);
                 -- a non-blocking ask never expires and must not hold the check-in off.
                 AND a.blocking = 1
                 -- Past its deadline still holds for three sweep ticks: the inbox sweep may
                 -- extend an undelivered question, and expires it within one tick otherwise.
                 AND (a.expires_at IS NULL
                   OR a.expires_at > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
                     - 15 * 60000)
            ) AS open_question_until
     FROM tasks WHERE id = ? LIMIT 1`
  )
    .bind(taskId)
    .first<{
      task_mode: string | null;
      admission_state?: string | null;
      status: string;
      project_id: string | null;
      workspace_id: string | null;
      chat_session_id: string | null;
      open_question_until?: number | null;
    }>();
  if (!taskRow) {
    recordReconciliationCandidateInconclusive(sql, env, {
      sessionId,
      workspaceId,
      taskId,
      reason: 'task_missing',
    });
    return null;
  }
  if (
    !taskRow.project_id ||
    taskRow.workspace_id !== workspaceId ||
    taskRow.chat_session_id !== sessionId
  ) {
    recordReconciliationCandidateInconclusive(sql, env, {
      sessionId,
      workspaceId,
      taskId,
      reason: 'task_identity_mismatch',
    });
    return null;
  }
  if (
    taskRow.task_mode !== 'task' ||
    taskRow.admission_state === 'provider_limit_waiting' ||
    taskRow.admission_state === 'provider_limit_blocked' ||
    (TASK_TERMINAL_STATUSES as readonly string[]).includes(taskRow.status)
  ) {
    excludeReconciliationCandidateForTask(sql, sessionId, taskId);
    return null;
  }
  if (!['in_progress', 'delegated', 'awaiting_followup'].includes(taskRow.status)) {
    recordReconciliationCandidateInconclusive(sql, env, {
      sessionId,
      workspaceId,
      taskId,
      reason: 'task_not_active',
    });
    return null;
  }
  if (taskRow.open_question_until !== null && taskRow.open_question_until !== undefined) {
    // Held until the question's own deadline, so an open question costs no alarms (the alarm
    // reads this gate time, `computeReconciliationAlarmTime`). Closing the question releases the
    // hold at once (`releaseQuestionHold`); the deferral spends no probe attempt.
    deferReconciliationCandidateUntil(
      sql,
      sessionId,
      Math.max(taskRow.open_question_until, now + reconciliationCandidateLeaseMs(env)),
      { questionHold: true }
    );
    return null;
  }
  return taskRow.project_id;
}

function resolveAcpSessionId(
  sql: SqlStorage,
  env: Env,
  workspaceId: string,
  sessionId: string,
  taskId: string
): string | null {
  const acpRow = sql
    .exec(
      `SELECT id FROM acp_sessions
       WHERE workspace_id = ? AND chat_session_id = ? AND status IN ('assigned', 'running')
       ORDER BY created_at DESC LIMIT 1`,
      workspaceId,
      sessionId
    )
    .toArray()[0];
  if (typeof acpRow?.id !== 'string') {
    log.warn('reconciliation.no_active_acp_session', { sessionId, workspaceId });
    recordReconciliationCandidateInconclusive(sql, env, {
      sessionId,
      workspaceId,
      taskId,
      reason: 'active_acp_session_missing',
    });
    return null;
  }
  return acpRow.id;
}

/** How soon a chat that is waiting on something registered is looked at again. */
const REGISTERED_WAIT_RECHECK_MS = 15 * 60_000;

/**
 * Whether a tool call of this turn (a build, a test run, a subagent) is still running: one of the
 * turn's newest tool rows has a non-terminal status and no later terminal row for the same call.
 * Parallel calls are covered: a short call that finished after a long one started does not hide
 * it. Claude's foreground tools are not harness work, so the transcript is the only place that
 * shows one in flight. Bounded to the turn's newest 200 tool rows; terminal statuses are
 * completed, failed, cancelled/canceled, error and success.
 */
function hasOpenToolCall(sql: SqlStorage, sessionId: string, since: number): boolean {
  return (
    sql
      .exec(
        `WITH recent AS (
           SELECT rowid AS rid, created_at,
                  json_extract(tool_metadata, '$.toolCallId') AS call_id,
                  json_extract(tool_metadata, '$.status') AS status
             FROM chat_messages
            WHERE session_id = ? AND role = 'tool' AND created_at >= ?
              AND json_valid(tool_metadata)
            ORDER BY created_at DESC, rowid DESC
            LIMIT 200
         )
         SELECT 1 FROM recent opened
          WHERE COALESCE(opened.status, '') NOT IN ('completed', 'failed', 'cancelled', 'canceled', 'error', 'success')
            AND NOT EXISTS (
              SELECT 1 FROM recent closed
               WHERE closed.call_id IS NOT NULL AND closed.call_id = opened.call_id
                 AND closed.status IN ('completed', 'failed', 'cancelled', 'canceled', 'error', 'success')
                 AND (closed.created_at > opened.created_at
                   OR (closed.created_at = opened.created_at AND closed.rid > opened.rid))
            )
          LIMIT 1`,
        sessionId,
        since
      )
      .toArray().length > 0
  );
}

/**
 * An open turn is judged by how long it has been silent, not how old it is: no transcript,
 * terminal or runtime-work progress since `silentSince`. With no tool call or harness work in
 * flight a turn silent for the soft stall (30 min) is stuck — the model call or the agent hung —
 * and is cancelled, after which the idle check-in tells the agent to continue. Work in flight (a
 * long build, a subagent) gets the active-work ceiling (2 h) of silence instead. A turn younger
 * than the soft stall is never touched.
 */
function resolvePromptAction(
  sql: SqlStorage,
  sessionId: string,
  acpSessionId: string,
  lastActivityAt: number,
  lastMessageAt: number | null,
  now: number,
  softPromptMs: number,
  hardPromptMs: number
): {
  action: ReconciliationCandidate['action'];
  promptStartedAt: number;
  promptAgeMs: number;
  stallDeadlineAt: number | null;
} | null {
  const stateRow = parseRowOrNull(
    sql
      .exec(
        `SELECT activity, activity_at, prompt_started_at,
                runtime_work_state, runtime_work_progress_at, runtime_work_updated_at
         FROM session_state WHERE session_id = ?`,
        acpSessionId
      )
      .toArray()[0],
    SessionStateRowSchema,
    'reconciliation.session_state'
  );
  if (stateRow?.activity !== 'prompting') {
    // A finished turn that registered a wait (CI event subscription, wake-up schedule, subtask
    // wait, queued message, question marker) is waiting, not stalled: no check-in, whose
    // unanswered marker would fail a healthy task. Looked at again later; the wait's own wake
    // (or the stalled-task watch once the chat sleeps) takes over.
    if (hasRegisteredWait(sql, sessionId, now)) {
      deferReconciliationCandidateUntil(sql, sessionId, now + REGISTERED_WAIT_RECHECK_MS);
      return null;
    }
    // Background work the agent left running (a CI watch loop, a dev server) after its turn
    // ended counts as waiting up to the active-work ceiling from the turn's end.
    const turnEndedAt = stateRow?.activity_at ?? lastActivityAt;
    if (
      stateRow?.runtime_work_state === 'active' &&
      typeof turnEndedAt === 'number' &&
      now - turnEndedAt < hardPromptMs
    ) {
      deferReconciliationCandidateUntil(
        sql,
        sessionId,
        Math.min(turnEndedAt + hardPromptMs, now + REGISTERED_WAIT_RECHECK_MS)
      );
      return null;
    }
    return { action: 'checkin', promptStartedAt: 0, promptAgeMs: 0, stallDeadlineAt: null };
  }
  const promptStartedAt = stateRow.prompt_started_at || stateRow.activity_at || lastActivityAt;
  const promptAgeMs = Math.max(0, now - promptStartedAt);
  if (promptAgeMs < softPromptMs) {
    deferReconciliationCandidateUntil(sql, sessionId, promptStartedAt + softPromptMs);
    return null;
  }
  const progressAt = freshRuntimeWorkProgressAt(
    {
      runtimeWorkState: stateRow.runtime_work_state,
      runtimeWorkProgressAt: stateRow.runtime_work_progress_at,
      runtimeWorkUpdatedAt: stateRow.runtime_work_updated_at,
    },
    now,
    hardPromptMs,
    promptStartedAt
  );
  const workInFlight =
    stateRow.runtime_work_state === 'active' ||
    stateRow.runtime_work_state === 'settling' ||
    hasOpenToolCall(sql, sessionId, promptStartedAt);
  // Transcript messages, not terminal-token requests: a person opening a stuck chat requests a
  // token, and that must not count as the agent doing something.
  const silentSince = Math.max(lastMessageAt ?? lastActivityAt, promptStartedAt, progressAt ?? 0);
  const ceilingMs = workInFlight ? hardPromptMs : softPromptMs;
  const stallDeadlineAt = silentSince + ceilingMs;
  if (now >= stallDeadlineAt) {
    return { action: 'cancel_prompt', promptStartedAt, promptAgeMs, stallDeadlineAt };
  }
  return { action: 'observe_prompt', promptStartedAt, promptAgeMs, stallDeadlineAt };
}

async function buildCandidate(input: CandidateBuildInput): Promise<CandidateBuildResult> {
  const { sql, env, row, now, softPromptMs, hardPromptMs } = input;
  if (
    typeof row.session_id !== 'string' ||
    typeof row.workspace_id !== 'string' ||
    typeof row.task_id !== 'string' ||
    typeof row.last_activity_at !== 'number'
  ) {
    if (typeof row.session_id === 'string') {
      clearReconciliationCandidateGate(sql, row.session_id);
    }
    return { candidate: null };
  }
  const sessionId = row.session_id;
  const workspaceId = row.workspace_id;
  const taskId = row.task_id;
  const lastActivityAt = row.last_activity_at;

  const eventWakeLeaseUntil = readProjectEventWakeLeaseUntil(sql, sessionId, now);
  if (eventWakeLeaseUntil !== null) {
    deferReconciliationCandidateUntil(sql, sessionId, eventWakeLeaseUntil);
    return { candidate: null };
  }

  let projectId: string | null = null;
  try {
    projectId = await resolveCandidateProjectId(env, sessionId, workspaceId, taskId, sql);
  } catch (err) {
    log.warn('reconciliation.d1_task_query_failed', { taskId, ...serializeError(err) });
    recordReconciliationCandidateInconclusive(sql, env, {
      sessionId,
      workspaceId,
      taskId,
      reason: 'd1_task_query_failed',
    });
    return { candidate: null };
  }
  if (!projectId) return { candidate: null };

  const acpSessionId = resolveAcpSessionId(sql, env, workspaceId, sessionId, taskId);
  if (!acpSessionId) return { candidate: null };

  const promptResult = resolvePromptAction(
    sql,
    sessionId,
    acpSessionId,
    lastActivityAt,
    typeof row.last_message_at === 'number' && row.last_message_at > 0 ? row.last_message_at : null,
    now,
    softPromptMs,
    hardPromptMs
  );
  if (!promptResult) return { candidate: null };

  return {
    candidate: {
      sessionId,
      workspaceId,
      taskId,
      projectId,
      acpSessionId,
      lastActivityAt,
      idleDurationMs: now - lastActivityAt,
      action: promptResult.action,
      promptStartedAt: promptResult.action === 'checkin' ? null : promptResult.promptStartedAt,
      promptAgeMs: promptResult.action === 'checkin' ? null : promptResult.promptAgeMs,
      stallDeadlineAt: promptResult.stallDeadlineAt,
    },
  };
}

/**
 * Find and durably claim a bounded page of task-mode sessions eligible for
 * reconciliation. D1 is consulted only after the DO-local cursor and leases
 * have been advanced synchronously.
 */
export async function getReconciliationCandidates(
  sql: SqlStorage,
  env: Env
): Promise<ReconciliationCandidate[]> {
  const now = Date.now();
  const idleThreshold = now - reconciliationIdleMs(env);
  const softPromptMs = promptSoftStallMs(env);
  const hardPromptMs = promptHardStallMs(env);
  const candidateLimit = maxCandidatesPerSweep(env);
  const leaseMs = reconciliationCandidateLeaseMs(env);
  const maxAttempts = reconciliationProbeMaxAttempts(env);

  let cursor = readReconciliationCursor(sql);
  let rows = selectLocalCandidatePage(sql, idleThreshold, candidateLimit, cursor);
  if (rows.length === 0 && cursor) {
    resetReconciliationCursor(sql);
    cursor = null;
    rows = selectLocalCandidatePage(sql, idleThreshold, candidateLimit, null);
  }
  const lastRow = rows.at(-1);
  if (
    lastRow &&
    typeof lastRow.last_activity_at === 'number' &&
    typeof lastRow.session_id === 'string'
  ) {
    writeReconciliationCursor(sql, {
      lastActivityAt: lastRow.last_activity_at,
      sessionId: lastRow.session_id,
    });
  }
  const claimedRows = rows.filter(
    (row) =>
      typeof row.session_id === 'string' &&
      typeof row.task_id === 'string' &&
      claimReconciliationCandidate(sql, row.session_id, row.task_id, {
        now,
        leaseMs,
        maxAttempts,
      })
  );

  const candidates: ReconciliationCandidate[] = [];
  for (const row of claimedRows) {
    const { candidate } = await buildCandidate({
      sql,
      env,
      row,
      now,
      softPromptMs,
      hardPromptMs,
    });
    if (candidate) {
      candidates.push(candidate);
    }
  }
  return candidates;
}
