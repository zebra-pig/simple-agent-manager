/**
 * Capacity exhaustion on an unpooled (size-only) run waits on the admission queue instead of
 * failing (2026-12-19: never fail a task because the cloud is momentarily out of hosts). A pool's
 * own exhaustion policy still decides for pooled runs.
 */
import { describe, expect, it } from 'vitest';

import {
  exhaustionPolicyQueues,
  type ProvisioningExhaustionPlan,
} from '../../../src/durable-objects/task-runner/node-provisioning-exhaustion';

const sizeOnly = {
  candidate: null,
  tierIndex: 0,
  vmSize: 'large',
  provider: 'infomaniak',
  location: 'dc4-a',
  providerInstanceType: null,
} as const;
const offering = { ...sizeOnly, candidate: { id: 'offering-1' } } as never;

function plan(
  policy: ProvisioningExhaustionPlan['policy'],
  attempts: ProvisioningExhaustionPlan['attempts']
): ProvisioningExhaustionPlan {
  return { policy, attempts, diagnostics: [] };
}

describe('exhaustionPolicyQueues', () => {
  it('queues an unpooled size-only run', () => {
    expect(exhaustionPolicyQueues(plan('fail', [sizeOnly]))).toBe(true);
  });

  it("follows a pool's own policy", () => {
    expect(exhaustionPolicyQueues(plan('queue', [offering]))).toBe(true);
    expect(exhaustionPolicyQueues(plan('fail', [offering]))).toBe(false);
    expect(exhaustionPolicyQueues(plan('fallback-chain', [offering, offering]))).toBe(false);
  });
});
