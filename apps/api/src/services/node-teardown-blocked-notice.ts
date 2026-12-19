/**
 * Tell a person when SAM cannot finish a node's teardown and only their attestation can.
 *
 * The blocked state was visible only as a rate-limited operator error row
 * (`alertNodeCleanupBlocked`) and, for SAM capacity, the admin Stuck nodes list. Nobody was told,
 * so a providerless Infomaniak node sat in `destroying` for nine days (production, 2026-12-09).
 * For a refusal a person may attest past (`OPERATOR_REMOVABLE_BLOCK_REASONS`), this sends one
 * notification (Inbox → Updates) per node runtime and refusal, linking to the attest action:
 * the node page's "I already deleted this server" for the owner's own credential, Admin →
 * Infrastructure → Stuck nodes for SAM capacity (superadmins).
 */
import {
  isOperatorRemovableBlockReason,
  NOTIFICATION_TYPE_URGENCY,
} from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { isOnSamCapacity } from './node-manual-deletion';
import { sendNotificationOnce } from './notification';
import type { NodeRow } from './strict-node-deletion-shared';

/** One notice per node runtime and refusal; a later block of a new runtime notifies again. */
const NOTICE_DEDUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function teardownBlockedNotice(
  node: Pick<
    NodeRow,
    | 'id'
    | 'cloudProvider'
    | 'credentialSource'
    | 'placementCredentialSource'
    | 'credentialAttributionSource'
  >
) {
  const onSamCapacity = isOnSamCapacity(node);
  const provider = node.cloudProvider ?? 'cloud provider';
  return {
    onSamCapacity,
    title: `SAM cannot confirm node ${node.id} is gone`,
    body: onSamCapacity
      ? `SAM could not find or delete this node's server in its ${provider} account. Check the ` +
        `${provider} console. If no server is left, confirm it under Admin → Infrastructure → ` +
        'Stuck nodes so SAM can finish removing the node.'
      : `SAM could not find or delete this node's server in your ${provider} account. Check the ` +
        `${provider} console. If no server is left, open the node and choose "I already deleted ` +
        'this server" so SAM can finish removing it.',
    actionUrl: onSamCapacity ? '/admin/infrastructure' : `/nodes/${node.id}`,
  };
}

async function recipients(env: Env, node: NodeRow, onSamCapacity: boolean): Promise<string[]> {
  if (!onSamCapacity) return [node.userId];
  const rows = await env.DATABASE.prepare(
    `SELECT id FROM users WHERE role = 'superadmin' AND status = 'active' ORDER BY id`
  ).all<{ id: string }>();
  return (rows.results ?? []).map((row) => row.id);
}

/** Never throws: the teardown error stays the one its caller sees. */
export async function notifyNodeTeardownBlocked(
  env: Env,
  node: NodeRow,
  reason: string,
  now = Date.now()
): Promise<void> {
  if (!isOperatorRemovableBlockReason(reason)) return;
  try {
    const notice = teardownBlockedNotice(node);
    const dedupKey = `node-teardown-blocked:${node.id}:${node.runtimeIncarnationId ?? 'none'}:${reason}`;
    for (const userId of await recipients(env, node, notice.onSamCapacity)) {
      await sendNotificationOnce(
        env,
        userId,
        dedupKey,
        now + NOTICE_DEDUP_TTL_MS,
        {
          type: 'error',
          urgency: NOTIFICATION_TYPE_URGENCY.error,
          title: notice.title,
          body: notice.body,
          projectId: null,
          actionUrl: notice.actionUrl,
          metadata: { nodeId: node.id, reason, provider: node.cloudProvider },
        },
        now
      );
    }
  } catch (error) {
    log.error('node_teardown.blocked_notice_failed', {
      nodeId: node.id,
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
