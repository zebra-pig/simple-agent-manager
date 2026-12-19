/**
 * Parallel VM provisioning slots (2026-12-19), on the production D1 statements.
 *
 * One lease per user and provider credential serialized every node boot, so queued 15 GB tasks
 * waited behind one another while the node cap had room. A scope now has
 * `operations.vmProvisioningConcurrency` slots (default 3), and the user node cap is re-checked
 * after a slot is won so parallel boots cannot exceed it.
 */
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { enforceUserNodeLimitAfterLease } from '../../src/durable-objects/task-runner/node-provisioning-gates';
import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../src/durable-objects/task-runner/types';
import {
  releaseVmProvisioningLease,
  tryAcquireVmProvisioningLease,
  type VmTaskAdmissionIdentity,
} from '../../src/services/vm-admission-control';
import { seedInstallation, seedNode, seedProject, seedTask, seedUser } from './helpers/seed-d1';

const USER_ID = 'user-provisioning-slots';
const PROJECT_ID = 'project-provisioning-slots';
const PROVIDER_DOMAIN = 'infomaniak:platform:infomaniak:provisioning-slots';

beforeAll(async () => {
  await seedUser(USER_ID);
  await seedInstallation('installation-provisioning-slots', USER_ID);
  await seedProject(PROJECT_ID, USER_ID, 'installation-provisioning-slots');
});

function admission(taskId: string, scopeKey: string): VmTaskAdmissionIdentity {
  return {
    taskId,
    projectId: PROJECT_ID,
    userId: USER_ID,
    provider: 'infomaniak',
    credentialSource: 'platform',
    credentialDomainKey: 'platform:infomaniak:provisioning-slots',
    providerDomainKey: PROVIDER_DOMAIN,
    scopeKey,
    requestedVmSize: 'large',
    requestedVmLocation: 'dc4-a',
    preferredNodeId: null,
  } as VmTaskAdmissionIdentity;
}

async function seedQueued(taskIds: string[]): Promise<void> {
  await Promise.all(
    taskIds.map((taskId) =>
      seedTask(taskId, PROJECT_ID, USER_ID, {
        status: 'queued',
        executionStep: 'node_provisioning',
      })
    )
  );
}

async function leaseKeys(scopeKey: string): Promise<string[]> {
  const rows = await env.DATABASE.prepare(
    `SELECT scope_key FROM vm_provisioning_leases
     WHERE scope_key = ? OR substr(scope_key, 1, ?) = ? ORDER BY scope_key`
  )
    .bind(scopeKey, `${scopeKey}#slot`.length, `${scopeKey}#slot`)
    .all<{ scope_key: string }>();
  return rows.results.map((row) => row.scope_key);
}

describe('VM provisioning slots', () => {
  it('lets three nodes boot at once and queues the rest', async () => {
    const scopeKey = `user:${USER_ID}:workspace-vm:${PROVIDER_DOMAIN}:burst`;
    const taskIds = Array.from({ length: 5 }, (_, i) => `task-slots-burst-${i}`);
    await seedQueued(taskIds);

    const outcomes = await Promise.all(
      taskIds.map((taskId) => tryAcquireVmProvisioningLease(env, admission(taskId, scopeKey)))
    );

    const granted = outcomes.filter((o) => o.kind === 'granted');
    expect(granted).toHaveLength(3);
    expect(outcomes.filter((o) => o.kind === 'waiting')).toHaveLength(2);
    // Slot 0 keeps the historical key, so leases from before the change stay valid.
    expect(await leaseKeys(scopeKey)).toEqual([scopeKey, `${scopeKey}#slot1`, `${scopeKey}#slot2`]);
    // Waiters stay keyed by the base scope.
    const waiting = await env.DATABASE.prepare(
      `SELECT COUNT(*) AS c FROM vm_task_admissions WHERE scope_key = ? AND state = 'waiting'`
    )
      .bind(scopeKey)
      .first<{ c: number }>();
    expect(waiting?.c).toBe(2);
  });

  it('keeps the slot a task already owns instead of taking a second one', async () => {
    const scopeKey = `user:${USER_ID}:workspace-vm:${PROVIDER_DOMAIN}:owned`;
    await seedQueued(['task-slots-owned-a', 'task-slots-owned-b']);
    const first = await tryAcquireVmProvisioningLease(
      env,
      admission('task-slots-owned-a', scopeKey)
    );
    const second = await tryAcquireVmProvisioningLease(
      env,
      admission('task-slots-owned-b', scopeKey)
    );
    expect(second).toMatchObject({ kind: 'granted', scopeKey: `${scopeKey}#slot1` });
    // Slot 0 frees up; task b re-enters and must keep slot 1, not also take slot 0.
    expect(first.kind).toBe('granted');
    await releaseVmProvisioningLease(env, scopeKey, 'task-slots-owned-a', 1);
    const again = await tryAcquireVmProvisioningLease(
      env,
      admission('task-slots-owned-b', scopeKey)
    );
    expect(again).toMatchObject({ kind: 'granted', scopeKey: `${scopeKey}#slot1` });
    expect(await leaseKeys(scopeKey)).toEqual([`${scopeKey}#slot1`]);
  });

  it('frees a slot on release so a waiter can take it', async () => {
    const scopeKey = `user:${USER_ID}:workspace-vm:${PROVIDER_DOMAIN}:release`;
    const taskIds = Array.from({ length: 4 }, (_, i) => `task-slots-release-${i}`);
    await seedQueued(taskIds);
    const outcomes = [];
    for (const taskId of taskIds) {
      outcomes.push(await tryAcquireVmProvisioningLease(env, admission(taskId, scopeKey)));
    }
    expect(outcomes.map((o) => o.kind)).toEqual(['granted', 'granted', 'granted', 'waiting']);
    const second = outcomes[1]!;
    if (second.kind !== 'granted') throw new Error('expected a grant');
    expect(
      await releaseVmProvisioningLease(env, second.scopeKey, taskIds[1]!, second.fencingToken)
    ).toBe(true);
    await expect(
      tryAcquireVmProvisioningLease(env, admission(taskIds[3]!, scopeKey))
    ).resolves.toMatchObject({ kind: 'granted', scopeKey: `${scopeKey}#slot1` });
  });

  it('holds the node cap when several slots boot at once', async () => {
    const userId = 'user-provisioning-slots-cap';
    await seedUser(userId);
    const scopeKey = `user:${userId}:workspace-vm:${PROVIDER_DOMAIN}:cap`;
    // MAX_NODES_PER_USER = 3 with one node running: two more may boot, the third winner waits.
    await seedNode('node-slots-cap-existing', userId, { status: 'running' });
    await env.DATABASE.prepare(`UPDATE nodes SET node_role = 'workspace' WHERE id = ?`)
      .bind('node-slots-cap-existing')
      .run();
    const taskIds = ['task-slots-cap-0', 'task-slots-cap-1', 'task-slots-cap-2'];
    await Promise.all(
      taskIds.map((taskId) =>
        seedTask(taskId, PROJECT_ID, userId, {
          status: 'queued',
          executionStep: 'node_provisioning',
        })
      )
    );
    const grants = [];
    for (const taskId of taskIds) {
      const lease = await tryAcquireVmProvisioningLease(env, {
        ...admission(taskId, scopeKey),
        userId,
      });
      if (lease.kind !== 'granted') throw new Error(`expected a grant for ${taskId}`);
      grants.push(lease);
    }

    // Admission control off for the re-check, so a refusal surfaces as the cap error.
    const rc = {
      env: { ...env, MAX_NODES_PER_USER: '3', VM_ADMISSION_CONTROL_MODE: 'off' },
    } as unknown as TaskRunnerContext;
    const check = (index: number) =>
      enforceUserNodeLimitAfterLease(
        {
          taskId: taskIds[index]!,
          userId,
          admissionScopeKey: grants[index]!.scopeKey,
          admissionLeaseToken: grants[index]!.fencingToken,
        } as TaskRunnerState,
        rc,
        { ...admission(taskIds[index]!, scopeKey), userId }
      );

    // Slot 0 created a node that was then discarded mid-chain (quota descent, transient capacity):
    // its lease still names the deleted node and it is about to create another, so it still counts.
    await env.DATABASE.prepare(
      `UPDATE vm_provisioning_leases SET inflight_node_id = 'node-slots-cap-discarded'
        WHERE owner_task_id = ?`
    )
      .bind(taskIds[0]!)
      .run();
    await expect(check(0)).resolves.toBe('proceed');
    await expect(check(1)).resolves.toBe('proceed');
    await expect(check(2)).rejects.toThrow('Maximum 3 nodes allowed');
    // The refused winner gave its slot back.
    expect(await leaseKeys(scopeKey)).toEqual([scopeKey, `${scopeKey}#slot1`]);
  });
});
