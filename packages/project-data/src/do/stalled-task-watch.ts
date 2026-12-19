/**
 * Stalled-task watch, ProjectData side (2026-12 silent hangs).
 *
 * A task-mode agent that ends its turn without completing and without registering a wait goes to
 * sleep with the chat, and no other detector looks at a sleeping task again: the check-in
 * reconciliation needs an active chat, the stuck-task sweep skips `sleeping`, and the session
 * sleeps after 15 idle minutes. The worker cron (`apps/api/src/scheduled/stalled-task-watch.ts`)
 * asks this object, for each such task, whether it is waiting on something or has silently
 * stopped; this decides it from the chat's own records in one synchronous step, so two cron ticks
 * can never both claim the same wake.
 *
 * Waiting (never woken): an active event subscription or pending schedule for the chat, a
 * wait for subtasks, a message already queued to it, or an open question marker. Stopped: none
 * of those and no transcript message for `quietMs`. A stopped task is woken at most `maxWakes`
 * times (the cron queues the continue prompt); after that, or when SAM's check-ins already gave up
 * (`reconciliation-episode.ts` paused the episode), it is reported once so the cron files one
 * inbox item for the person.
 */
import * as v from 'valibot';

import { readReconciliationEpisode } from './reconciliation-episode';

export const STALL_WATCH_META_PREFIX = 'stallWatch:';

export interface StalledTaskWakeInput {
  sessionId: string;
  taskId: string;
  now: number;
  /** Transcript silence (and spacing between wakes) before a sleeping task counts as stopped. */
  quietMs: number;
  /** Wakes before the task is reported instead. */
  maxWakes: number;
}

export type StalledTaskWakeDecision =
  | {
      decision: 'wake';
      /** Wakes in the current budget (1 = first). */
      attempt: number;
      /** Every wake of this task ever, never reset: the continue prompt's delivery id uses it. */
      sequence: number;
      lastMessageAt: number | null;
    }
  | {
      decision: 'report';
      reason: 'wakes_exhausted' | 'checkins_paused';
      wakes: number;
      lastMessageAt: number | null;
      /** Pass back to `releaseStalledTaskReport` when the item could not be filed. */
      reportedAt: number;
    }
  | { decision: 'skip'; reason: StalledTaskSkipReason };

export type StalledTaskSkipReason =
  | 'session_missing'
  | 'task_mismatch'
  | 'not_sleeping'
  | 'recent_activity'
  | 'recent_wake'
  | 'waiting'
  | 'already_reported';

interface WatchState {
  taskId: string;
  wakes: number;
  /** All wakes of this task, never reset; keeps each continue prompt's delivery id new. */
  sequence: number;
  lastWakeAt: number | null;
  reportedAt: number | null;
}

const WatchStateSchema = v.object({
  taskId: v.string(),
  wakes: v.pipe(v.number(), v.integer(), v.minValue(0)),
  sequence: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  lastWakeAt: v.nullable(v.number()),
  reportedAt: v.nullable(v.number()),
});

function readState(sql: SqlStorage, sessionId: string, taskId: string): WatchState {
  const row = sql
    .exec('SELECT value FROM do_meta WHERE key = ?', STALL_WATCH_META_PREFIX + sessionId)
    .toArray()[0];
  const fresh: WatchState = { taskId, wakes: 0, sequence: 0, lastWakeAt: null, reportedAt: null };
  if (typeof row?.value !== 'string') return fresh;
  try {
    const parsed = v.safeParse(WatchStateSchema, JSON.parse(row.value));
    return parsed.success && parsed.output.taskId === taskId ? parsed.output : fresh;
  } catch {
    return fresh;
  }
}

function writeState(sql: SqlStorage, sessionId: string, state: WatchState): void {
  sql.exec(
    `INSERT INTO do_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    STALL_WATCH_META_PREFIX + sessionId,
    JSON.stringify(state)
  );
}

function exists(sql: SqlStorage, query: string, ...bindings: unknown[]): boolean {
  return sql.exec(query, ...bindings).toArray().length > 0;
}

/** Whether the chat has registered something that will wake it, or waits on a person. */
export function hasRegisteredWait(sql: SqlStorage, sessionId: string, now: number): boolean {
  return (
    exists(
      sql,
      `SELECT 1 FROM project_event_subscriptions
        WHERE lifecycle_state = 'active' AND (expires_at IS NULL OR expires_at > ?)
          AND (target_session_id = ? OR owner_chat_session_id = ?)
        LIMIT 1`,
      now,
      sessionId,
      sessionId
    ) ||
    exists(
      sql,
      `SELECT 1 FROM project_schedules
        WHERE state IN ('pending', 'processing', 'admitted') AND execution_finished_at IS NULL
          AND expires_at > ? AND (target_session_id = ? OR creator_chat_session_id = ?)
        LIMIT 1`,
      now,
      sessionId,
      sessionId
    ) ||
    exists(
      sql,
      `SELECT 1 FROM task_wait_subscriptions
        WHERE parent_session_id = ? AND state = 'active' LIMIT 1`,
      sessionId
    ) ||
    exists(
      sql,
      `SELECT 1 FROM session_inbox
        WHERE target_session_id = ? AND delivery_state IN ('queued', 'retry_wait', 'delivering')
        LIMIT 1`,
      sessionId
    ) ||
    // A question the agent asked through the older marker path; SAM's own paused check-in marker
    // is not a question and is handled as a report below.
    exists(
      sql,
      `SELECT 1 FROM session_attention_markers
        WHERE session_id = ? AND resolved_at IS NULL AND kind = 'needs_input'
          AND COALESCE(source, '') != 'reconciliation_loop'
        LIMIT 1`,
      sessionId
    )
  );
}

function lastMessageAt(sql: SqlStorage, sessionId: string): number | null {
  const row = sql
    .exec('SELECT MAX(created_at) AS at FROM chat_messages WHERE session_id = ?', sessionId)
    .toArray()[0];
  return typeof row?.at === 'number' ? row.at : null;
}

export function claimStalledTaskWake(
  sql: SqlStorage,
  input: StalledTaskWakeInput
): StalledTaskWakeDecision {
  const session = sql
    .exec('SELECT task_id, status FROM chat_sessions WHERE id = ?', input.sessionId)
    .toArray()[0];
  if (!session) return { decision: 'skip', reason: 'session_missing' };
  if (session.task_id !== input.taskId) return { decision: 'skip', reason: 'task_mismatch' };
  if (session.status !== 'sleeping') return { decision: 'skip', reason: 'not_sleeping' };

  const lastAt = lastMessageAt(sql, input.sessionId);
  if (lastAt !== null && input.now - lastAt < input.quietMs) {
    return { decision: 'skip', reason: 'recent_activity' };
  }

  let state = readState(sql, input.sessionId, input.taskId);
  // Someone stepped in after the report (the chat has newer messages): start a fresh budget.
  if (state.reportedAt !== null && lastAt !== null && lastAt > state.reportedAt) {
    state = { ...state, wakes: 0, lastWakeAt: null, reportedAt: null };
  }
  if (state.lastWakeAt !== null && input.now - state.lastWakeAt < input.quietMs) {
    return { decision: 'skip', reason: 'recent_wake' };
  }
  if (hasRegisteredWait(sql, input.sessionId, input.now)) {
    return { decision: 'skip', reason: 'waiting' };
  }

  const paused = readReconciliationEpisode(sql, input.sessionId)?.paused === true;
  if (paused || state.wakes >= input.maxWakes) {
    if (state.reportedAt !== null) return { decision: 'skip', reason: 'already_reported' };
    writeState(sql, input.sessionId, { ...state, reportedAt: input.now });
    return {
      decision: 'report',
      reason: paused ? 'checkins_paused' : 'wakes_exhausted',
      wakes: state.wakes,
      lastMessageAt: lastAt,
      reportedAt: input.now,
    };
  }

  const attempt = state.wakes + 1;
  const sequence = state.sequence + 1;
  writeState(sql, input.sessionId, { ...state, wakes: attempt, sequence, lastWakeAt: input.now });
  return { decision: 'wake', attempt, sequence, lastMessageAt: lastAt };
}

/**
 * The report could not be filed (D1 unavailable): forget it, so the next tick reports again
 * instead of answering `already_reported` forever. Only the claim it was given is released.
 */
export function releaseStalledTaskReport(
  sql: SqlStorage,
  input: { sessionId: string; taskId: string; reportedAt: number }
): boolean {
  const state = readState(sql, input.sessionId, input.taskId);
  if (state.reportedAt !== input.reportedAt) return false;
  writeState(sql, input.sessionId, { ...state, reportedAt: null });
  return true;
}
