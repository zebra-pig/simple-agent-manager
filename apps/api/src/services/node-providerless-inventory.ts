/**
 * Exact-ownership inventory lookup for a VM node whose create failed before its provider instance
 * ID reached SAM. Teardown-time adoption lives in `strict-node-providerless-reconcile.ts`.
 *
 * A create can allocate a server and still lose its ID (a timed-out request or read after the
 * POST). Without the ID SAM can neither delete nor confirm the server, so the node used to stay
 * `destroying` forever while the server ran (production, 2026-12-09, Infomaniak). A server whose
 * labels repeat this node's exact ownership (node, incarnation, environment, installation, role,
 * managed) is positive evidence of the allocation: its ID is recorded on the node, and ordinary
 * ID-based deletion and confirmation take over.
 *
 * Only presence is evidence. An empty inventory never proves the create produced nothing (a
 * partial list, a late create, another region): callers keep `teardown_allocation_unresolved`
 * and the operator attestation for that case.
 */
import {
  type Provider,
  ProviderError,
  type ProviderRequestContext,
  type VMInstance,
} from '@simple-agent-manager/providers';

import type { Env } from '../env';
import { log } from '../lib/logger';
import {
  buildNodeProviderLabels,
  nodeProviderLabelsMatch,
  resolveEnvironmentLabel,
  resolveInstallationId,
} from './node-provider-labels';
import type { NodeRow } from './strict-node-deletion-shared';

type InventoryNode = Pick<
  NodeRow,
  'id' | 'nodeRole' | 'runtimeIncarnationId' | 'createdAt' | 'vmLocation' | 'providerInstanceType'
>;

function sameProviderInventoryIdentity(current: VMInstance, discovered: VMInstance): boolean {
  return (
    current.id === discovered.id &&
    current.createdAt === discovered.createdAt &&
    current.location === discovered.location &&
    current.serverType === discovered.serverType
  );
}

/**
 * The one server in `provider`'s inventory that proves exact ownership of `node`'s current
 * incarnation, re-read by ID; `null` when the inventory shows none. Throws when the inventory is
 * foreign, ambiguous, duplicated or inconsistent with the node, so nothing is adopted on doubt.
 * `provider` must be the exact credential the node was placed with.
 */
export async function findExactProviderlessServer(
  provider: Provider,
  node: InventoryNode,
  env: Env,
  requestContext?: ProviderRequestContext
): Promise<VMInstance | null> {
  const installationId = resolveInstallationId(env);
  const environmentLabel = resolveEnvironmentLabel(env);
  if (!installationId || !environmentLabel || !node.runtimeIncarnationId) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact ownership scope is unavailable`
    );
  }
  const labels = buildNodeProviderLabels({
    nodeId: node.id,
    isDeploymentNode: node.nodeRole === 'deployment',
    environmentLabel,
    installationId,
    runtimeIncarnationId: node.runtimeIncarnationId,
  });
  const servers = requestContext
    ? await provider.listVMs(labels, requestContext)
    : await provider.listVMs(labels);

  if (servers.some((server) => !nodeProviderLabelsMatch(server.labels, labels))) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: provider inventory returned foreign or ambiguous ownership`
    );
  }
  if (servers.length > 1) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: provider inventory returned duplicate exact ownership`
    );
  }
  const discovered = servers[0];
  if (!discovered) return null;

  const createdAt = Date.parse(discovered.createdAt);
  const nodeCreatedAt = Date.parse(node.createdAt);
  if (
    !Number.isFinite(createdAt) ||
    !Number.isFinite(nodeCreatedAt) ||
    createdAt < Math.floor(nodeCreatedAt / 1000) * 1000 ||
    createdAt > Date.now() ||
    discovered.location !== node.vmLocation ||
    discovered.serverType !== node.providerInstanceType
  ) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: provider inventory identity is inconsistent`
    );
  }

  const current = requestContext
    ? await provider.getVM(discovered.id, requestContext)
    : await provider.getVM(discovered.id);
  if (
    !current ||
    !sameProviderInventoryIdentity(current, discovered) ||
    !nodeProviderLabelsMatch(current.labels, labels)
  ) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact ownership changed before adoption`
    );
  }
  return current;
}

/**
 * Whether a failed `createVM` may have allocated a server whose ID never reached SAM: no HTTP
 * answer (timeout, transport, unreadable body) or a 5xx. A 4xx is the provider refusing the
 * create; `server_error` is a server Nova put in ERROR, which the adapter already deletes.
 */
function createMayHaveAllocatedUnseen(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return true;
  if (error.providerCode === 'server_error') return false;
  return error.statusCode === undefined || error.statusCode >= 500;
}

/**
 * After a create that failed without a server ID, look for the server it may have allocated in the
 * exact credential's inventory. Returns the server ID to record on the failed node (so teardown
 * deletes and confirms it by ID), or `null`. Best effort and never throws: an empty or unreadable
 * inventory leaves the node providerless, and teardown (`reconcileStrictProviderlessVm`) looks again.
 */
export async function findServerAfterLostCreate(
  provider: Provider,
  node: InventoryNode,
  env: Env,
  createError: unknown,
  requestContext?: ProviderRequestContext
): Promise<string | null> {
  if (!createMayHaveAllocatedUnseen(createError) || requestContext?.signal?.aborted) return null;
  try {
    const server = await findExactProviderlessServer(provider, node, env, requestContext);
    if (server) {
      log.warn('node_provisioning.lost_create_server_adopted', {
        nodeId: node.id,
        providerInstanceId: server.id,
        runtimeIncarnationId: node.runtimeIncarnationId,
      });
    }
    return server?.id ?? null;
  } catch (error) {
    log.warn('node_provisioning.lost_create_inventory_failed', {
      nodeId: node.id,
      runtimeIncarnationId: node.runtimeIncarnationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
