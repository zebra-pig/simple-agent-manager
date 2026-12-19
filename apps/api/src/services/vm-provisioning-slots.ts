/**
 * Parallel VM provisioning (2026-12-19). One lease per user and provider credential serialized
 * every node boot: with 15 GB workspaces no waiter could share the node being booted, so five
 * queued tasks waited ~10 minutes each behind one another while the node cap had room. A scope
 * now has `operations.vmProvisioningConcurrency` slots. Slot 0 keeps the historical scope key,
 * so leases written before this change stay valid; slot n is `<scope>#slot<n>`. Waiters stay
 * keyed by the base scope. The user node cap is re-checked after a slot is won
 * (`enforceUserNodeLimitAfterLease`), counting earlier slots that have no node yet.
 */
export const PROVISIONING_SLOT_SEPARATOR = '#slot';

export function provisioningSlotScopeKey(baseScopeKey: string, slot: number): string {
  return slot === 0 ? baseScopeKey : `${baseScopeKey}${PROVISIONING_SLOT_SEPARATOR}${slot}`;
}

export function provisioningLeaseBaseScopeKey(scopeKey: string): string {
  const index = scopeKey.indexOf(PROVISIONING_SLOT_SEPARATOR);
  return index === -1 ? scopeKey : scopeKey.slice(0, index);
}
