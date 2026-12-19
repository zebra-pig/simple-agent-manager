/**
 * Pre-allocation gates for the TaskRunner `node_provisioning` step: the per-user
 * node limit and the platform compute quota.
 *
 * Split out of `node-provisioning-step.ts` (rule 18). Pure code motion; the only
 * adaptation is that the user-node-limit wait now reports `'waiting'` to its
 * caller instead of returning from the step directly.
 */
import { type CredentialProvider, DEFAULT_MAX_NODES_PER_USER } from '@simple-agent-manager/shared';

import { resolveCapacityAwareQuotaCredentialSource } from '../../services/placement-resolver';
import {
  getVmAdmissionConfig,
  releaseVmProvisioningLease,
  type VmTaskAdmissionIdentity,
  waitForVmAdmissionCapacity,
} from '../../services/vm-admission-control';
import { PROVISIONING_SLOT_SEPARATOR } from '../../services/vm-provisioning-slots';
import { parseEnvInt } from './helpers';
import { scheduleAdmissionWait } from './node-provisioning-admission';
import { persistPlacementDiagnostics } from './placement-diagnostics';
import type { TaskRunnerContext, TaskRunnerState } from './types';

export async function enforceUserNodeLimit(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  admissionIdentity: VmTaskAdmissionIdentity | null
): Promise<'proceed' | 'waiting'> {
  // Check user node limit. User-owned (BYO) nodes are excluded — they cost SAM nothing to run, so
  // they must not consume an auto-provisioning slot or block cloud provisioning (critique #8).
  const maxNodes = parseEnvInt(rc.env.MAX_NODES_PER_USER, DEFAULT_MAX_NODES_PER_USER);
  const countResult = await rc.env.DATABASE.prepare(
    `SELECT COUNT(*) as c FROM nodes WHERE user_id = ? AND status IN ('running', 'creating', 'recovery') AND node_role = 'workspace' AND node_class != 'user-owned'`
  )
    .bind(state.userId)
    .first<{ c: number }>();

  if ((countResult?.c ?? 0) >= maxNodes) {
    return enforceUserNodeLimitWait(state, rc, admissionIdentity, maxNodes);
  }
  return 'proceed';
}

async function enforceUserNodeLimitWait(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  admissionIdentity: VmTaskAdmissionIdentity | null,
  maxNodes: number
): Promise<'waiting'> {
  if (admissionIdentity && getVmAdmissionConfig(rc.env).mode === 'enforce') {
    const waitResult = await waitForVmAdmissionCapacity(
      rc.env,
      admissionIdentity,
      'user_node_limit'
    );
    if (waitResult.kind === 'expired') {
      await persistPlacementDiagnostics(state, rc, {
        selectedNodeId: null,
        queue: {
          state: 'expired',
          reason: waitResult.reason,
          waitDeadlineAt: waitResult.waitDeadlineAt,
        },
      });
      throw Object.assign(new Error(`Maximum ${maxNodes} nodes allowed. Cannot auto-provision.`), {
        permanent: true,
      });
    }
    await scheduleAdmissionWait(state, rc, waitResult);
    return 'waiting';
  }
  throw Object.assign(new Error(`Maximum ${maxNodes} nodes allowed. Cannot auto-provision.`), {
    permanent: true,
  });
}

/**
 * Re-check the node cap after a provisioning slot was won. With several slots, two tasks can pass
 * `enforceUserNodeLimit` at cap - 1 together; each slot whose node row does not exist yet is a
 * node about to be created. Only slots won before this one count (ties by task id), so exactly
 * the later winners wait and the cap holds. Returns 'waiting' after releasing the slot.
 */
export async function enforceUserNodeLimitAfterLease(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  admissionIdentity: VmTaskAdmissionIdentity
): Promise<'proceed' | 'waiting'> {
  if (!state.admissionScopeKey) return 'proceed';
  const maxNodes = parseEnvInt(rc.env.MAX_NODES_PER_USER, DEFAULT_MAX_NODES_PER_USER);
  const baseScopeKey = admissionIdentity.scopeKey;
  // Prefix compare, not LIKE: D1 refuses LIKE patterns as long as a scope key.
  const slotPrefix = `${baseScopeKey}${PROVISIONING_SLOT_SEPARATOR}`;
  const row = await rc.env.DATABASE.prepare(
    `SELECT
       (SELECT COUNT(*) FROM nodes WHERE user_id = ? AND status IN ('running', 'creating', 'recovery')
          AND node_role = 'workspace' AND node_class != 'user-owned') AS nodes,
       (SELECT COUNT(*) FROM vm_provisioning_leases other, vm_provisioning_leases mine
         WHERE mine.scope_key = ? AND mine.owner_task_id = ?
           AND (other.scope_key = ? OR substr(other.scope_key, 1, ?) = ?)
           AND other.owner_task_id != mine.owner_task_id
           -- A slot whose node row is gone (discarded mid-chain) is about to create another.
           AND (other.inflight_node_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM nodes live WHERE live.id = other.inflight_node_id
               AND live.status IN ('running', 'creating', 'recovery')))
           AND other.expires_at > ?
           AND (other.acquired_at < mine.acquired_at
             OR (other.acquired_at = mine.acquired_at AND other.owner_task_id < mine.owner_task_id))
       ) AS pending,
       (SELECT l.inflight_node_id FROM vm_provisioning_leases l
         JOIN nodes live ON live.id = l.inflight_node_id
          AND live.status IN ('running', 'creating', 'recovery')
         WHERE l.scope_key = ? AND l.owner_task_id = ?) AS mine_inflight`
  )
    .bind(
      state.userId,
      state.admissionScopeKey,
      state.taskId,
      baseScopeKey,
      slotPrefix.length,
      slotPrefix,
      new Date().toISOString(),
      state.admissionScopeKey,
      state.taskId
    )
    .first<{ nodes: number; pending: number; mine_inflight: string | null }>();
  // A slot whose node is live (crash recovery) is counted in `nodes` itself.
  if (row?.mine_inflight) return 'proceed';
  if ((row?.nodes ?? 0) + (row?.pending ?? 0) < maxNodes) return 'proceed';

  await releaseVmProvisioningLease(
    rc.env,
    state.admissionScopeKey,
    state.taskId,
    state.admissionLeaseToken,
    'user_node_limit'
  );
  state.admissionScopeKey = null;
  state.admissionLeaseToken = null;
  return enforceUserNodeLimitWait(state, rc, admissionIdentity, maxNodes);
}

export async function enforceComputeQuota(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<void> {
  // Re-check quota before provisioning (hard gate for platform compute).
  // Resolves credential source for the target provider — not just whether the user
  // has ANY cloud credential. A user with a Hetzner credential who provisions on
  // Scaleway (platform) must still be quota-enforced.
  const quotaEnforcementEnabled = rc.env.COMPUTE_QUOTA_ENFORCEMENT_ENABLED !== 'false';
  if (quotaEnforcementEnabled) {
    const { drizzle } = await import('drizzle-orm/d1');
    const drizzleSchema = await import('../../db/schema');
    const db = drizzle(rc.env.DATABASE, { schema: drizzleSchema });
    const { resolveCredentialSource } = await import('../../services/provider-credentials');
    const attributionProjectId =
      state.config.credentialAttributionSource === 'project'
        ? state.config.credentialAttributionProjectId
        : null;
    const credResult = await resolveCredentialSource(
      db,
      state.config.credentialAttributionUserId,
      (state.config.cloudProvider as CredentialProvider) ?? undefined,
      attributionProjectId
    );

    if (!credResult) {
      throw Object.assign(new Error('No cloud provider credentials available for provisioning.'), {
        permanent: true,
      });
    }

    const selection = state.config.capacityPoolSelection ?? null;
    // The offering this attempt provisions, which on a later provider tier is not the first.
    const targetCandidateId = state.stepResults.capacityPlacementSnapshot?.capacityPoolCandidateId;
    const targetCandidate = targetCandidateId
      ? (selection?.candidates.find((candidate) => candidate.id === targetCandidateId) ?? null)
      : (selection?.candidates[0] ?? null);
    if (targetCandidateId && !targetCandidate) {
      // Charging another candidate's quota could bill a user tier as platform or the reverse.
      throw new Error(
        `Provisioning target ${targetCandidateId} is not in the task's capacity pool selection`
      );
    }
    const quotaCredentialSource = resolveCapacityAwareQuotaCredentialSource(
      credResult,
      selection,
      targetCandidate
    );
    if (quotaCredentialSource === 'platform') {
      const { checkQuotaForUser } = await import('../../services/compute-quotas');
      const quotaCheck = await checkQuotaForUser(db, state.userId);

      if (!quotaCheck.allowed) {
        throw Object.assign(
          new Error(
            `Monthly compute quota exceeded: ${quotaCheck.used} of ${quotaCheck.limit} vCPU-hours used. ` +
              'Add your own cloud provider credentials or contact your admin.'
          ),
          { permanent: true }
        );
      }
    }
  }
}
