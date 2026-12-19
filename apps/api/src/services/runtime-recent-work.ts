/**
 * "Is this runtime visibly making progress?" for the two 24-hour runtime ceilings.
 *
 * `TASK_RUN_ABSOLUTE_CEILING_MS` (task, `scheduled/stuck-task-ceiling.ts`) and
 * `NODE_ABSOLUTE_MAX_LIFETIME_MS` (auto-provisioned node, `scheduled/node-cleanup/node-phases.ts`)
 * both used to stop a runtime at 24 h whatever it was doing. On 2026-12-19 that failed a
 * screenplay-split task mid-work. Past either ceiling a runtime is now kept while its agent did
 * real work within `operations.runtimeCeilingRecentWorkWindowMinutes`, and only until
 * `operations.runtimeCeilingActiveWorkMaxHours`. Idle or stuck work is still stopped at 24 h, and looping
 * work at the hard ceiling.
 *
 * The signal is the session work clock (`workAt`, falling back to the turn start) and harness
 * progress (`runtimeWorkProgressAt`): prompt starts, agent output and background-work progress
 * move them; heartbeats and same-turn re-reports never do (`.claude/rules/74`). Unlike
 * `sessionWorkAnchor`, the last-report clock `activityAt` is never a fallback here: an idle
 * agent re-reporting "idle" must not keep a runtime past its ceiling. A failed read answers `undefined`, which callers
 * treat as "no proof of work": a degraded input must not weaken a cost backstop.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { resolveAdminSetting } from './admin-settings-resolution';
import * as projectDataService from './project-data';
import type { SessionIdlenessActivityState } from './session-idleness';
import { SLEEP_RESUMABLE_AGENT_SESSION_STATUSES } from './sleep-preserved-task-status';

export interface RecentWorkExtensionConfig {
  /** Real work this recent keeps a runtime past its ceiling. */
  windowMs: number;
  /** Age past which recent work no longer keeps it. */
  hardCeilingMs: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The extension's admin settings, read once per sweep. `null` when the window is 0 (turned off).
 * `resolveAdminSetting` answers the code default during a settings outage.
 */
export async function resolveRecentWorkExtensionConfig(
  env: Env
): Promise<RecentWorkExtensionConfig | null> {
  const windowMinutes = Number(
    await resolveAdminSetting(env, 'operations.runtimeCeilingRecentWorkWindowMinutes')
  );
  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) return null;
  const maxHours = Number(
    await resolveAdminSetting(env, 'operations.runtimeCeilingActiveWorkMaxHours')
  );
  if (!Number.isFinite(maxHours) || maxHours <= 0) return null;
  return { windowMs: windowMinutes * MINUTE_MS, hardCeilingMs: maxHours * HOUR_MS };
}

/** When the session last did real work, from work clocks only. */
export function lastRealWorkAt(state: SessionIdlenessActivityState | null): number | null {
  if (!state) return null;
  const positive = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  const work = positive(state.workAt) ?? positive(state.promptStartedAt);
  const progress = positive(state.runtimeWorkProgressAt);
  if (work === null) return progress;
  return progress === null ? work : Math.max(work, progress);
}

/** True when `lastWorkAt` lies within the window. A future-dated clock counts as now. */
export function isRecentWork(
  lastWorkAt: number | null | undefined,
  nowMs: number,
  windowMs: number
): boolean {
  if (typeof lastWorkAt !== 'number' || !Number.isFinite(lastWorkAt) || lastWorkAt <= 0) {
    return false;
  }
  return nowMs - lastWorkAt <= windowMs;
}

/**
 * When the workspace's agent last did real work: its latest resumable agent session, then that
 * session's ProjectData state. `null` when nothing is recorded; `undefined` when a read failed.
 * One indexed D1 read and one DO read, reached only for runtimes already past a 24 h ceiling.
 */
export async function loadWorkspaceLastWorkAt(
  env: Env,
  projectId: string,
  workspaceId: string
): Promise<number | null | undefined> {
  try {
    const [agentSession] = await drizzle(env.DATABASE, { schema })
      .select({ id: schema.agentSessions.id })
      .from(schema.agentSessions)
      .where(
        and(
          eq(schema.agentSessions.workspaceId, workspaceId),
          inArray(schema.agentSessions.status, SLEEP_RESUMABLE_AGENT_SESSION_STATUSES)
        )
      )
      .orderBy(desc(schema.agentSessions.createdAt))
      .limit(1);
    if (!agentSession) return null;
    const state = await projectDataService.getSessionState(env, projectId, agentSession.id);
    return lastRealWorkAt(state ?? null);
  } catch (err) {
    log.warn('runtime_ceiling.recent_work_lookup_failed', {
      projectId,
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
