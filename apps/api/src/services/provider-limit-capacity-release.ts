/**
 * Ends provider-limit waits on fresh evidence (operational cron, `scheduled/handler.ts`).
 *
 * A parked task used to wait for its stored retry time only: a wait parked until a weekly reset
 * stayed parked while fresh usage samples showed the window open, and a `blocked` wait never woke
 * at all. Each tick this sweep reads a bounded page of parked tasks and, when
 * `providerCapacityRestored` holds (no rejection in force over the credential's quota pool, and
 * the reset passed or every quota window was sampled `allowed` since the rejection), resumes
 * the task through the paths that already exist:
 *
 * - a queued or delegated task whose runner holds it at admission is nudged; admission re-checks
 *   the window and releases the wait (`provider-limit-admission.ts`);
 * - a sleeping task is resumed as the owner's Resume does (`resumeProviderLimitTask`), but with
 *   the credential fence kept: a changed credential still blocks for review at admission.
 *
 * A `blocked` wait is resumed only when its reason is SAM giving up on its own
 * (`AUTO_RESUMABLE_BLOCKED_REASONS`); a changed credential or an expired approval keeps the
 * person's Resume. A `waiting` wait whose retry is due right now is left to its own schedule.
 *
 * Budget (rule 47): one read over the partial index (`idx_tasks_provider_limit_parked`, migration
 * 0273) returning a random sample of at most `PROVIDER_LIMIT_CAPACITY_SWEEP_BATCH` parked tasks,
 * and per task a few bounded reads (pool keys, newest window per type, wait intents). Sampling
 * rather than "oldest first": tasks still without capacity, or whose resume fails, never hold the
 * same slots, so every parked task is looked at within a few ticks.
 */
import { parseProviderLimitWait } from '@simple-agent-manager/scheduler-core';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { AUTO_RESUMABLE_BLOCKED_REASONS, resumeProviderLimitTask } from './provider-limit-recovery';
import { providerCapacityRestored } from './provider-limit-window';
import { nudgeTaskRunnerDO } from './task-runner-do';

/** Parked tasks read per tick. */
export const PROVIDER_LIMIT_CAPACITY_SWEEP_BATCH = 10;

/**
 * Automatic resumes of one task's limit before it waits for the person's Resume: the provider
 * refused again although its quota samples read `allowed` (for example a limit outside the
 * sampled windows), and each resume costs a workspace wake.
 */
export const PROVIDER_LIMIT_MAX_AUTOMATIC_RESUMES = 3;

/**
 * Window after a waiting task's planned retry during which its own schedule owns the wake; the
 * sweep acts before it (capacity came back early) or after it (the schedule never fired).
 */
export const PROVIDER_LIMIT_SCHEDULE_OWNERSHIP_MS = 10 * 60_000;

export interface ProviderLimitCapacitySweepStats {
  scanned: number;
  nudged: number;
  resumed: number;
  failed: number;
}

export async function releaseProviderLimitWaitsWithCapacity(
  env: Env,
  now = Date.now()
): Promise<ProviderLimitCapacitySweepStats> {
  const stats: ProviderLimitCapacitySweepStats = { scanned: 0, nudged: 0, resumed: 0, failed: 0 };
  const reasons = AUTO_RESUMABLE_BLOCKED_REASONS.map(() => '?').join(',');
  const page = await env.DATABASE.prepare(
    `SELECT id FROM tasks
      WHERE admission_state IN ('provider_limit_waiting','provider_limit_blocked')
        AND status IN ('queued','delegated','sleeping')
        AND (admission_state = 'provider_limit_waiting' OR admission_reason IN (${reasons}))
      ORDER BY RANDOM() LIMIT ?`
  )
    .bind(...AUTO_RESUMABLE_BLOCKED_REASONS, PROVIDER_LIMIT_CAPACITY_SWEEP_BATCH)
    .all<{ id: string }>();
  const db = drizzle(env.DATABASE, { schema });
  for (const { id } of page.results ?? []) {
    stats.scanned += 1;
    try {
      const task = await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).get();
      const wait = parseProviderLimitWait(task?.providerLimitWaitJson);
      if (!task || !wait || wait.phase === 'released') continue;
      if ((wait.automaticResumes ?? 0) >= PROVIDER_LIMIT_MAX_AUTOMATIC_RESUMES) continue;
      if (
        wait.phase === 'waiting' &&
        now >= wait.nextRetryAt &&
        now <= wait.nextRetryAt + PROVIDER_LIMIT_SCHEDULE_OWNERSHIP_MS
      )
        continue;
      if (!(await providerCapacityRestored(env, wait, now))) continue;
      if (wait.phase === 'waiting' && task.status !== 'sleeping') {
        // Admission holds it: an early alarm re-checks the window and releases the wait.
        if (await nudgeTaskRunnerDO(env, task.id, 'Provider capacity restored')) {
          stats.nudged += 1;
          log.info('provider_limit.capacity_restored_nudge', { taskId: task.id });
        }
        continue;
      }
      await resumeProviderLimitTask(env, task, task.userId, { automatic: true });
      stats.resumed += 1;
      log.info('provider_limit.capacity_restored_resume', {
        taskId: task.id,
        projectId: task.projectId,
        phase: wait.phase,
      });
    } catch (error) {
      stats.failed += 1;
      log.warn('provider_limit.capacity_release_failed', { taskId: id, ...serializeError(error) });
    }
  }
  return stats;
}
