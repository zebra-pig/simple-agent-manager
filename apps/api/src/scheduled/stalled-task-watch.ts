/**
 * Stalled-task watch (2026-12 silent hangs): the one detector that looks at sleeping tasks.
 *
 * A task-mode agent that ends its turn without `complete_task` and without registering a wait
 * (event subscription, schedule, subtask wait, inbox question) sleeps with its chat after 15 idle
 * minutes, and nothing looked at it again: the check-in reconciliation needs an active chat, the
 * stuck-task sweep skips `sleeping`, and the orchestrator nudge covers missions only. Such tasks
 * sat silent for hours until a person noticed.
 *
 * Each five-minute tick reads the sleeping task-mode tasks of the lookback window that have no
 * open inbox item from their chat, no unfinished subtask and no provider-limit hold, and asks
 * the task's ProjectData object whether it is waiting on something
 * (`packages/project-data/src/do/stalled-task-watch.ts`). A stopped one is woken with a continue
 * prompt, which restarts the agent on the same branch from the chat's snapshot; after
 * `stallWatch.maxWakes` wakes without the task finishing or registering a wait, or when SAM's own
 * check-ins already gave up, its owner gets one inbox item with a push. The item closes when the
 * task leaves `sleeping`.
 *
 * Budget (rule 47): one read over a partial index (migration 0274) returning a random sample of
 * at most `4 × stallWatch.batchSize` sleeping task-mode tasks, one
 * ProjectData call per row, at most `stallWatch.batchSize` wakes or reports, then one UPDATE for
 * the closes. Settings: `stallWatch.*` (`admin-settings-stall-watch-definitions.ts`).
 */
import { quotedName } from '@simple-agent-manager/operations';

import { resolveDurableExecutionConfig } from '../durable-objects/project-data/durable-execution-config';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { resolveAdminSetting } from '../services/admin-settings';
import {
  STALL_WATCH_DEFAULTS,
  STALL_WATCH_SETTING_NAMES,
} from '../services/admin-settings-stall-watch-definitions';
import { fileAndNotify } from '../services/inbox/system-errors';
import * as projectDataService from '../services/project-data';

const MINUTE_MS = 60_000;
/** A task that only just went to sleep is left to settle first. */
const SETTLE_MS = 5 * MINUTE_MS;

export const STALL_WATCH_SENDER_ID = 'stall-watch';

export type StallWatchConfig = Record<keyof typeof STALL_WATCH_DEFAULTS, number>;

export async function stallWatchConfig(env: Env): Promise<StallWatchConfig> {
  const keys = Object.keys(STALL_WATCH_DEFAULTS) as Array<keyof typeof STALL_WATCH_DEFAULTS>;
  const values = await Promise.all(
    keys.map(async (key) => {
      try {
        const value = Number(await resolveAdminSetting(env, STALL_WATCH_SETTING_NAMES[key]));
        return [key, Number.isInteger(value) ? value : STALL_WATCH_DEFAULTS[key]] as const;
      } catch {
        return [key, STALL_WATCH_DEFAULTS[key]] as const;
      }
    })
  );
  return Object.fromEntries(values) as StallWatchConfig;
}

/** The continue prompt. Agent-facing; it names what counts as a registered wait. */
export function stallContinuePrompt(quietMinutes: number): string {
  return [
    `[SAM Stall Watch] Your task is not finished, and this chat has had no activity for at least ${quietMinutes} minutes without a registered wait, so SAM restarted you. Continue with your task.`,
    'If you are waiting on CI, a review or another event, register a durable wait (an event subscription plus a fallback schedule) before you end your turn.',
    'If the work is done, call complete_task. If you need a person, file an inbox item.',
  ].join('\n');
}

/** One id per wake ever (`sequence` never resets), so every wake queues a new prompt. */
export function stallContinueDeliveryId(taskId: string, sequence: number): string {
  return `stall-continue-${taskId}-${sequence}`;
}

interface CandidateRow {
  id: string;
  project_id: string;
  user_id: string;
  title: string | null;
  chat_session_id: string;
}

export interface StallWatchStats {
  scanned: number;
  woken: number;
  reported: number;
  skipped: number;
  errors: number;
  closed: number;
}

async function wake(
  env: Env,
  row: CandidateRow,
  sequence: number,
  config: StallWatchConfig
): Promise<boolean> {
  const delivery = resolveDurableExecutionConfig(env);
  const prompt = stallContinuePrompt(config.quietMinutes);
  const accepted = await projectDataService.acceptPromptDelivery(env, row.project_id, {
    deliveryId: stallContinueDeliveryId(row.id, sequence),
    targetSessionId: row.chat_session_id,
    displayContent: prompt,
    deliveryContent: prompt,
    sourceTaskId: row.id,
    senderType: 'system',
    senderId: STALL_WATCH_SENDER_ID,
    messageClass: 'deliver',
    // SAM's own "continue" prompt to a task's chat: guarded to a live task that owns the chat,
    // and allowed to wake a sleeping one (`prompt-delivery-source-guards.ts`).
    sourceKind: 'checkpoint_continuation',
    metadata: { stallWatchSequence: sequence },
    ttlMs: delivery.ttlMs,
  });
  // A reused id returns the old row and queues nothing: that is not a wake.
  return accepted.transcriptInserted;
}

async function report(
  env: Env,
  row: CandidateRow,
  reason: 'wakes_exhausted' | 'checkins_paused',
  wakes: number,
  config: StallWatchConfig
): Promise<boolean> {
  const name = quotedName(row.title, 'A task');
  const body =
    reason === 'checkins_paused'
      ? `It stopped responding to SAM’s check-ins and has done nothing for at least ${config.quietMinutes} minutes. Its work is saved; open the chat to see where it stopped and tell it how to continue.`
      : `SAM restarted it ${wakes === 1 ? 'once' : `${wakes} times`} with a request to continue, but it stopped again without finishing. Its work is saved; open the chat to see where it stopped and tell it how to continue.`;
  const filed = await fileAndNotify(env, {
    projectId: row.project_id,
    assigneeUserId: row.user_id,
    source: 'stall',
    subjectId: row.id,
    title: `${name} stopped working before it finished`,
    body,
    actions: ['open_chat'],
    sourceTaskId: row.id,
    sourceSessionId: row.chat_session_id,
    links: [
      { kind: 'task', id: row.id, label: null },
      { kind: 'chat', id: row.chat_session_id, label: null },
    ],
  });
  return filed !== null;
}

/** Close stall items whose task left `sleeping` (it resumed, finished or failed). */
async function closeRecovered(env: Env, now: number): Promise<number> {
  const result = await env.DATABASE.prepare(
    `UPDATE asks
        SET status = CASE WHEN status = 'open' THEN 'done' ELSE status END,
            answer_json = CASE WHEN status = 'open' THEN '{"resolution":"recovered"}' ELSE answer_json END,
            resolved_at = CASE WHEN status = 'open' THEN ? ELSE resolved_at END,
            notified_at = COALESCE(notified_at, ?), dedupe_key = NULL, updated_at = ?
      WHERE kind = 'error' AND status IN ('open', 'archived')
        AND dedupe_key LIKE 'error:stall:%'
        AND EXISTS (SELECT 1 FROM tasks t
          WHERE t.project_id = asks.project_id AND 'error:stall:' || t.id = asks.dedupe_key
            AND t.status != 'sleeping')`
  )
    .bind(now, now, now)
    .run();
  return result.meta?.changes ?? 0;
}

export async function runStalledTaskWatch(env: Env, now = Date.now()): Promise<StallWatchStats> {
  const stats: StallWatchStats = {
    scanned: 0,
    woken: 0,
    reported: 0,
    skipped: 0,
    errors: 0,
    closed: 0,
  };
  const config = await stallWatchConfig(env);
  // Without durable delivery a wake cannot reach the agent: report straight away instead.
  const deliveryEnabled = resolveDurableExecutionConfig(env).deliveryEnabled;
  if (config.quietMinutes > 0) {
    const sleptBefore = new Date(now - SETTLE_MS).toISOString();
    const sleptAfter = new Date(now - config.lookbackHours * 60 * MINUTE_MS).toISOString();
    const rows = await env.DATABASE.prepare(
      `SELECT t.id, t.project_id, t.user_id, t.title, t.chat_session_id
         FROM tasks t
        WHERE t.status = 'sleeping' AND t.task_mode = 'task' AND t.chat_session_id IS NOT NULL
          AND t.updated_at <= ? AND t.updated_at > ?
          -- A provider usage limit holds it; the limit's own wait wakes it.
          AND COALESCE(t.admission_state, '') NOT LIKE 'provider_limit%'
          -- Waiting on a person: an open question, review or human task from its chat (ASK_KINDS),
          -- or a secret it asked for.
          AND NOT EXISTS (SELECT 1 FROM asks a
            WHERE a.project_id = t.project_id AND a.source_session_id = t.chat_session_id
              AND a.status = 'open' AND a.kind IN ('question', 'review', 'task'))
          AND NOT EXISTS (SELECT 1 FROM runtime_secret_requests r
            WHERE r.requesting_chat_session_id = t.chat_session_id AND r.status = 'pending'
              AND r.expires_at > ?)
          -- Waiting on its subtasks, whose completion wakes it.
          AND NOT EXISTS (SELECT 1 FROM tasks c
            WHERE c.parent_task_id = t.id
              AND c.status NOT IN ('completed', 'failed', 'cancelled'))
        -- A random sample over the partial index (migration 0274): tasks that keep waiting never
        -- hold the same slots, so every sleeping task is looked at within a few ticks.
        ORDER BY RANDOM()
        LIMIT ?`
    )
      .bind(sleptBefore, sleptAfter, now, config.batchSize * 4)
      .all<CandidateRow>();
    const quietMs = config.quietMinutes * MINUTE_MS;
    for (const row of rows.results ?? []) {
      if (stats.woken + stats.reported >= config.batchSize) break;
      stats.scanned += 1;
      try {
        const decision = await projectDataService.claimStalledTaskWake(env, row.project_id, {
          sessionId: row.chat_session_id,
          taskId: row.id,
          now,
          quietMs,
          maxWakes: deliveryEnabled ? config.maxWakes : 0,
        });
        if (decision.decision === 'wake') {
          const queued = await wake(env, row, decision.sequence, config);
          if (queued) stats.woken += 1;
          log.info(queued ? 'stall_watch.woken' : 'stall_watch.wake_not_queued', {
            taskId: row.id,
            projectId: row.project_id,
            sessionId: row.chat_session_id,
            attempt: decision.attempt,
            sequence: decision.sequence,
            lastMessageAt: decision.lastMessageAt,
          });
        } else if (decision.decision === 'report') {
          if (await report(env, row, decision.reason, decision.wakes, config)) {
            stats.reported += 1;
          } else {
            // Not filed (logged by the filing service): let the next tick report it again.
            await projectDataService.releaseStalledTaskReport(env, row.project_id, {
              sessionId: row.chat_session_id,
              taskId: row.id,
              reportedAt: decision.reportedAt,
            });
          }
          log.warn('stall_watch.reported', {
            taskId: row.id,
            projectId: row.project_id,
            sessionId: row.chat_session_id,
            reason: decision.reason,
            wakes: decision.wakes,
          });
        } else {
          stats.skipped += 1;
        }
      } catch (error) {
        stats.errors += 1;
        log.error('stall_watch.task_failed', {
          taskId: row.id,
          projectId: row.project_id,
          ...serializeError(error),
        });
      }
    }
  }
  try {
    stats.closed = await closeRecovered(env, now);
  } catch (error) {
    stats.errors += 1;
    log.error('stall_watch.close_failed', serializeError(error));
  }
  if (stats.woken > 0 || stats.reported > 0 || stats.errors > 0 || stats.closed > 0) {
    log.info('stall_watch.sweep', { ...stats });
  }
  return stats;
}
