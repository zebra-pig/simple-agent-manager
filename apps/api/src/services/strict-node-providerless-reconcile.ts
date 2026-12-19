/**
 * Providerless strict teardown: a `destroying` VM row whose provider create response was lost.
 * Split out of `strict-node-deletion.ts` (rule 18).
 */
import { type ProviderRequestContext } from '@simple-agent-manager/providers';

import type { Env } from '../env';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { resolveEnvironmentLabel, resolveInstallationId } from './node-provider-labels';
import {
  adoptProviderlessServer,
  findExactProviderlessServer,
} from './node-providerless-inventory';
import { NodeTeardownBlockedError } from './node-teardown-authority';
import { hasExactProviderCredentialGenerationProof } from './provider-credential-exact';
import { diagnoseExactCredentialUnresolved } from './provider-credential-exact-diagnosis';
import { createProviderForUser } from './provider-credentials';
import {
  describeMissingExactBinding,
  getStrictNodeCredentialContext,
  hasManagedVmPlacementProof,
  type NodeDb,
  type NodeRow,
  type ProviderForUserResult,
  requireSameNodeIncarnation,
} from './strict-node-deletion-shared';
import { getProvisioningTimeoutMs } from './timeout';

/**
 * Resolve ONLY the exact credential generation this node was placed with. A providerless node has
 * no instance ID, so the only evidence about it is a complete inventory under that same account;
 * the current-credential fallback strict teardown uses for nodes WITH an instance ID cannot help
 * (an empty list under another credential proves nothing). When the pinned generation does not
 * resolve, name why (rule 72): a re-saved or rotated credential can never resolve again, which is
 * a different recovery action from a removed one.
 */
async function requirePinnedProviderlessCredential(
  db: NodeDb,
  node: NodeRow,
  userId: string,
  env: Env
): Promise<ProviderForUserResult> {
  const { targetProvider, attributionUserId, attributionProjectId, exactCredential } =
    getStrictNodeCredentialContext(node, userId);
  if (
    !targetProvider ||
    !exactCredential ||
    !hasExactProviderCredentialGenerationProof(exactCredential)
  ) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact provider credential binding is missing ` +
        `(${describeMissingExactBinding(node, targetProvider, exactCredential)})`
    );
  }
  const providerResult = await createProviderForUser(
    db,
    attributionUserId,
    getCredentialEncryptionKey(env),
    env,
    targetProvider,
    attributionProjectId,
    exactCredential
  );
  if (providerResult) return providerResult;
  const cause = await diagnoseExactCredentialUnresolved(
    db,
    attributionUserId,
    targetProvider,
    attributionProjectId,
    exactCredential
  );
  if (cause === 'generation_changed') {
    throw new NodeTeardownBlockedError(
      'teardown_credential_generation_changed',
      `node=${node.id} provider=${targetProvider}: the ${exactCredential.credentialSource} ` +
        'credential this node was placed with was re-saved or rotated, so its inventory can no ' +
        'longer prove the node has no server'
    );
  }
  throw new NodeTeardownBlockedError(
    'teardown_credential_unavailable',
    `node=${node.id} provider=${targetProvider}: the ${exactCredential.credentialSource} ` +
      'credential this node was placed with was removed or disabled'
  );
}

/**
 * Resolve a stale providerless destroy claim against the exact provider inventory.
 *
 * This path is deliberately narrower than ordinary strict deletion: the row must
 * already be destroying, carry a complete server-authored placement snapshot, and
 * resolve the exact credential generation used for allocation. Provider filtering is
 * never trusted by itself; every returned server must repeat the node, incarnation,
 * environment, installation, role, and managed labels locally, and is re-read by ID.
 *
 * A server found that way is adopted: its ID is recorded on the node and the row is returned, so
 * the caller deletes and confirms it by ID like any other node. That holds for every provider:
 * presence under the exact credential is evidence whether or not the provider's listing is
 * complete. Absence is never allocation finality (a listing can be partial, a create can land
 * late): the node stays blocked as `teardown_allocation_unresolved` until a person attests the
 * server is gone (`OPERATOR_REMOVABLE_BLOCK_REASONS`).
 */
export async function adoptStrictProviderlessVm(
  db: NodeDb,
  node: NodeRow,
  userId: string,
  env: Env,
  requestContext?: ProviderRequestContext
): Promise<NodeRow> {
  // A node whose capacity source was released is not admitted here: the release means its
  // pinned credential was deleted, and this path resolves only that exact credential
  // (`requirePinnedProviderlessCredential`). Such a node stays `destroying` and surfaces through
  // `node_destroying_too_long`.
  if (node.status !== 'destroying' || !hasManagedVmPlacementProof(node)) {
    throw new Error(
      `Cannot confirm managed VM termination for node ${node.id}: instance identity is missing`
    );
  }
  // A fresh createVM may still be in flight. Keep every deployment entry
  // point (including direct node Stop) quarantined until the existing recovery
  // window passes for workspace nodes too; an empty inventory can be transient.
  if (
    !Number.isFinite(Date.parse(node.createdAt)) ||
    Date.now() - Date.parse(node.createdAt) < getProvisioningTimeoutMs(env)
  ) {
    throw new Error('Node allocation is still within its provisioning recovery window');
  }

  // Without the exact ownership labels no inventory answer can be attributed to this node, so
  // no credential is resolved for it either.
  if (!resolveInstallationId(env) || !resolveEnvironmentLabel(env) || !node.runtimeIncarnationId) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact ownership scope is unavailable`
    );
  }
  const providerResult = await requirePinnedProviderlessCredential(db, node, userId, env);
  if (providerResult.providerName !== node.cloudProvider) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: persisted provider binding did not resolve exactly`
    );
  }
  const discovered = await findExactProviderlessServer(
    providerResult.provider,
    node,
    env,
    requestContext
  );
  if (!discovered) {
    // No later attempt can turn an empty list into proof, so this is a named refusal for an
    // operator to resolve (attest, or remove the VM by hand), recorded once and retried on the
    // full failure backoff (idea 01M7GVRC956Q8JMGCRP1PQ4R5B). A retry still adopts a server
    // that shows up later.
    throw new NodeTeardownBlockedError(
      'teardown_allocation_unresolved',
      node.cloudProvider === 'hetzner'
        ? `node=${node.id}: allocation remains unresolved despite empty inventory`
        : `node=${node.id} provider=${node.cloudProvider ?? 'unknown'}: allocation remains ` +
            'unresolved despite empty inventory; provider inventory completeness is not ' +
            'guaranteed, so an empty list cannot prove the create never produced a server'
    );
  }
  await requireSameNodeIncarnation(db, node, 'providerless inventory adoption');
  return await adoptProviderlessServer(db, node, discovered);
}
