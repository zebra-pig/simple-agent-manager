/**
 * Recent-work extension of the absolute node lifetime (`sweepMaxLifetimeNodes`).
 *
 * Past `NODE_ABSOLUTE_MAX_LIFETIME_MS` every session on an auto-provisioned node used to be put
 * to sleep, busy or not, and a turn still running 30 minutes later was stopped. A task whose agent
 * is visibly working is kept on its node instead, while the node is younger than
 * `operations.runtimeCeilingActiveWorkMaxHours`. Idle or stuck sessions (no real work within the window)
 * still sleep at the original ceiling. See `services/runtime-recent-work.ts` for the signal.
 *
 * Bounded: one indexed D1 read for the node's active workspaces (at most `workspaceSweepLimit`),
 * then one D1 and one DO read per workspace until the first one with recent work, reached only
 * for busy nodes already past the 24 h ceiling.
 */
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import {
  isRecentWork,
  loadWorkspaceLastWorkAt,
  type RecentWorkExtensionConfig,
} from '../../services/runtime-recent-work';
import type { CleanupConfig } from './config';

export async function nodeHasRecentAgentWork(
  env: Env,
  node: { id: string; created_at: string },
  now: Date,
  config: Pick<CleanupConfig, 'workspaceSweepLimit' | 'absoluteMaxLifetimeMs'>,
  recentWork: RecentWorkExtensionConfig
): Promise<boolean> {
  const createdAtMs = Date.parse(node.created_at);
  if (!Number.isFinite(createdAtMs)) return false;
  const nodeAgeMs = now.getTime() - createdAtMs;
  if (nodeAgeMs > Math.max(recentWork.hardCeilingMs, config.absoluteMaxLifetimeMs)) return false;

  let workspaces: Array<{ id: string; project_id: string }>;
  try {
    const rows = await env.DATABASE.prepare(
      `SELECT id, project_id FROM workspaces
       WHERE node_id = ? AND status IN ('running', 'recovery') AND project_id IS NOT NULL
       ORDER BY id LIMIT ?`
    )
      .bind(node.id, config.workspaceSweepLimit)
      .all<{ id: string; project_id: string }>();
    workspaces = rows.results;
  } catch (err) {
    // Fail closed for this node only: the lifetime applies, and the sweep moves on.
    log.warn('node_cleanup.absolute_lifetime_recent_work_lookup_failed', {
      nodeId: node.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  for (const workspace of workspaces) {
    const lastWorkAt = await loadWorkspaceLastWorkAt(env, workspace.project_id, workspace.id);
    if (isRecentWork(lastWorkAt, now.getTime(), recentWork.windowMs)) {
      log.info('node_cleanup.absolute_lifetime_extended_recent_work', {
        nodeId: node.id,
        workspaceId: workspace.id,
        nodeAgeMs,
        lastWorkAgeMs: typeof lastWorkAt === 'number' ? now.getTime() - lastWorkAt : null,
        windowMs: recentWork.windowMs,
        hardCeilingMs: recentWork.hardCeilingMs,
      });
      return true;
    }
  }
  return false;
}
