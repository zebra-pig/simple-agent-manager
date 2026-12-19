/**
 * Repeated placement refusals park the task on the admission queue instead of failing it
 * (2026-12-19: FilmKit tasks failed after ~530 s of refusals). The wait is the admission queue's
 * own, so its 2 h deadline still bounds it; once that expires the caller fails as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const admission = vi.hoisted(() => ({
  getVmAdmissionConfig: vi.fn(),
  releaseVmProvisioningLease: vi.fn(),
  waitForVmAdmissionCapacity: vi.fn(),
  buildAdmissionIdentity: vi.fn(),
  scheduleAdmissionWait: vi.fn(),
  resumeWorkspacePlacementFallback: vi.fn(),
}));
vi.mock('../../../src/services/vm-admission-control', () => ({
  getVmAdmissionConfig: admission.getVmAdmissionConfig,
  releaseVmProvisioningLease: admission.releaseVmProvisioningLease,
  waitForVmAdmissionCapacity: admission.waitForVmAdmissionCapacity,
}));
vi.mock('../../../src/durable-objects/task-runner/node-provisioning-admission', () => ({
  buildAdmissionIdentity: admission.buildAdmissionIdentity,
  scheduleAdmissionWait: admission.scheduleAdmissionWait,
}));
vi.mock('../../../src/durable-objects/task-runner/workspace-placement-fallback', () => ({
  resumeWorkspacePlacementFallback: admission.resumeWorkspacePlacementFallback,
}));

import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';
import { waitAfterPlacementRefusals } from '../../../src/durable-objects/task-runner/workspace-placement-rejection';

const HOUR = 60 * 60 * 1000;

const WAIT = {
  kind: 'waiting',
  reason: 'workspace_placement_refused',
  nextRetryAt: '2026-12-19T12:01:00.000Z',
  waitDeadlineAt: '2026-12-19T14:00:00.000Z',
};

function state(autoProvisioned = false): TaskRunnerState {
  return {
    taskId: 'task-1',
    admissionScopeKey: 'scope#slot1',
    admissionLeaseToken: 4,
    workspacePlacementRejections: 3,
    stepResults: {
      nodeId: 'node-1',
      autoProvisioned,
      provisionedVmSize: 'large',
      capacityPlacementSnapshot: {},
      rankedStartupBacklog: null,
      claimedWarmNodeId: null,
    },
  } as unknown as TaskRunnerState;
}

function context(): TaskRunnerContext {
  return {
    env: {},
    advanceToStep: vi.fn(),
    ctx: { storage: { put: vi.fn() } },
  } as unknown as TaskRunnerContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  admission.getVmAdmissionConfig.mockReturnValue({ mode: 'enforce', waitTimeoutMs: 2 * HOUR });
  admission.buildAdmissionIdentity.mockResolvedValue({ scopeKey: 'scope', taskId: 'task-1' });
  admission.waitForVmAdmissionCapacity.mockResolvedValue(WAIT);
});

describe('waitAfterPlacementRefusals', () => {
  it('queues the task and reselects a reused node when the backoff fires', async () => {
    const s = state();
    const rc = context();

    await expect(waitAfterPlacementRefusals(s, rc, 'node-1')).resolves.toBe(true);

    expect(admission.waitForVmAdmissionCapacity).toHaveBeenCalledWith(
      rc.env,
      expect.objectContaining({ scopeKey: 'scope' }),
      'workspace_placement_refused'
    );
    expect(admission.releaseVmProvisioningLease).toHaveBeenCalledWith(
      rc.env,
      'scope#slot1',
      'task-1',
      4,
      'workspace_placement_refused'
    );
    expect(s).toMatchObject({
      admissionScopeKey: null,
      admissionLeaseToken: null,
      workspacePlacementRejections: 0,
      stepResults: { nodeId: null, autoProvisioned: false, provisionedVmSize: null },
    });
    expect(rc.advanceToStep).toHaveBeenCalledWith(s, 'node_selection');
    // The wait's alarm replaces the immediate one advanceToStep set.
    expect(admission.scheduleAdmissionWait).toHaveBeenCalledWith(s, rc, WAIT);
    expect(vi.mocked(rc.advanceToStep).mock.invocationCallOrder[0]).toBeLessThan(
      admission.scheduleAdmissionWait.mock.invocationCallOrder[0]!
    );
  });

  it('hands off a node this task provisioned instead of holding and re-adopting it', async () => {
    const s = state(true);
    const rc = context();

    await expect(waitAfterPlacementRefusals(s, rc, 'node-1')).resolves.toBe(true);

    expect(s.rejectedAutoProvisionedNodeId).toBe('node-1');
    expect(admission.resumeWorkspacePlacementFallback).toHaveBeenCalledWith(s, rc);
    expect(rc.advanceToStep).not.toHaveBeenCalled();
    expect(admission.scheduleAdmissionWait).toHaveBeenCalledWith(s, rc, WAIT);
  });

  it('bounds all refusal waits from the first one, whatever the admission row says', async () => {
    const s = state();
    s.placementRefusalWaitStartedAt = Date.now() - 2 * HOUR - 1;
    await expect(waitAfterPlacementRefusals(s, context(), 'node-1')).resolves.toBe(false);
    expect(admission.waitForVmAdmissionCapacity).not.toHaveBeenCalled();

    const fresh = state();
    await waitAfterPlacementRefusals(fresh, context(), 'node-1');
    const started = fresh.placementRefusalWaitStartedAt;
    expect(started).toEqual(expect.any(Number));
    // A later wait keeps the first start.
    await waitAfterPlacementRefusals(fresh, context(), 'node-1');
    expect(fresh.placementRefusalWaitStartedAt).toBe(started);
  });

  it('lets the caller fail once the admission wait deadline has expired', async () => {
    admission.waitForVmAdmissionCapacity.mockResolvedValue({
      kind: 'expired',
      reason: 'wait_deadline_expired',
      waitDeadlineAt: '2026-12-19T12:00:00.000Z',
    });
    const s = state();
    await expect(waitAfterPlacementRefusals(s, context(), 'node-1')).resolves.toBe(false);
    expect(s.stepResults.nodeId).toBe('node-1');
    expect(admission.releaseVmProvisioningLease).not.toHaveBeenCalled();
  });

  it('keeps the old failure when admission is not enforced or has no scope', async () => {
    admission.getVmAdmissionConfig.mockReturnValue({ mode: 'off' });
    await expect(waitAfterPlacementRefusals(state(), context(), 'node-1')).resolves.toBe(false);
    admission.getVmAdmissionConfig.mockReturnValue({ mode: 'enforce', waitTimeoutMs: 2 * HOUR });
    admission.buildAdmissionIdentity.mockResolvedValue(null);
    await expect(waitAfterPlacementRefusals(state(), context(), 'node-1')).resolves.toBe(false);
    expect(admission.waitForVmAdmissionCapacity).not.toHaveBeenCalled();
  });
});
