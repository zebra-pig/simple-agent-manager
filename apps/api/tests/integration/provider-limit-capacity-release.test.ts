/**
 * The capacity sweep ends provider-limit waits on fresh evidence, on a real SQL engine. Replaced
 * edges only: the TaskRunner nudge, session recovery (the wake itself) and ProjectData attention.
 */
import { readFileSync } from 'node:fs';

import { newProviderLimitWait, parseProviderLimitWait } from '@simple-agent-manager/scheduler-core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const edges = vi.hoisted(() => ({
  nudge: vi.fn(),
  ensureSessionRecovery: vi.fn(),
  syncProviderLimitAttention: vi.fn(),
}));
vi.mock('../../src/services/task-runner-do', () => ({ nudgeTaskRunnerDO: edges.nudge }));
vi.mock('../../src/services/session-recovery', () => ({
  ensureSessionRecovery: edges.ensureSessionRecovery,
}));
vi.mock('../../src/services/project-data', () => ({
  syncProviderLimitAttention: edges.syncProviderLimitAttention,
  persistMessage: vi.fn(),
}));

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import {
  PROVIDER_LIMIT_SCHEDULE_OWNERSHIP_MS,
  releaseProviderLimitWaitsWithCapacity,
} from '../../src/services/provider-limit-capacity-release';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

const NOW = Date.parse('2026-12-19T09:00:00Z');
const DAY = 24 * 60 * 60_000;
const REF = 'cc_credentials:codex-pool';

describe('provider-limit capacity sweep', () => {
  let sqlite: Database.Database;
  let env: Env;

  beforeEach(() => {
    // Evidence expiry is compared with the real clock; unpinned, this suite broke on 2026-12-25.
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    for (const edge of Object.values(edges)) edge.mockReset();
    edges.nudge.mockResolvedValue(true);
    edges.ensureSessionRecovery.mockResolvedValue({ status: 'waking', taskId: 'task' });
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    sqlite.exec(
      readFileSync(
        new URL('../../src/db/migrations/0273_provider_limit_parked_index.sql', import.meta.url),
        'utf8'
      )
    );
    env = { DATABASE: createSqliteD1(sqlite) } as Env;
    sqlite.exec(
      "INSERT INTO users(id,email,name,role,status) VALUES ('owner','o@x.test','o','user','active')"
    );
    sqlite.exec(
      "INSERT INTO projects(id,user_id,name,repository) VALUES ('project','owner','P','o/p')"
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    sqlite.close();
  });

  function park(
    id: string,
    input: {
      status: string;
      phase?: 'waiting' | 'blocked';
      reason?: string;
      resetsAt?: number;
      automaticResumes?: number;
    }
  ) {
    const base = newProviderLimitWait({
      taskId: id,
      origin: 'callback',
      incidentId: `${id}:incident`,
      credentialKey: REF,
      previous: null,
      now: NOW - 60 * 60_000,
      resetsAt: input.resetsAt ?? NOW + 5 * DAY,
    });
    const wait = {
      ...base,
      phase: input.phase ?? 'waiting',
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.automaticResumes ? { automaticResumes: input.automaticResumes } : {}),
    };
    sqlite
      .prepare(
        `INSERT INTO tasks(id,project_id,user_id,title,status,chat_session_id,workspace_id,
           provider_limit_wait_json,admission_state,admission_reason,updated_at)
         VALUES (?,?,?,?,?,?,NULL,?,?,?,?)`
      )
      .run(
        id,
        'project',
        'owner',
        `Task ${id}`,
        input.status,
        `chat-${id}`,
        JSON.stringify(wait),
        `provider_limit_${wait.phase}`,
        wait.reason,
        new Date(NOW - 60 * 60_000).toISOString()
      );
    sqlite
      .prepare(
        `INSERT INTO session_snapshots(id,project_id,user_id,chat_session_id,runtime,status,degradation,
           manifest_r2_key,expires_at,sleeping_at)
         VALUES (?,?,?,?,'vm','available','none','m',?,?)`
      )
      .run(
        `snap-${id}`,
        'project',
        'owner',
        `chat-${id}`,
        new Date(NOW + 6 * DAY).toISOString(),
        new Date(NOW - 50 * 60_000).toISOString()
      );
    return wait;
  }

  function sample(windowType: string, status: string, at: number, project = 'project') {
    sqlite
      .prepare(
        `INSERT INTO credential_limit_windows(project_id,credential_reference,window_type,status,observed_at,updated_at,resets_at)
         VALUES (?,?,?,?,?,?,NULL)`
      )
      .run(project, REF, windowType, status, at, at);
  }

  function task(id: string) {
    const row = sqlite
      .prepare(
        'SELECT status,admission_state,admission_reason,provider_limit_wait_json FROM tasks WHERE id=?'
      )
      .get(id) as Record<string, string | null>;
    return { ...row, wait: parseProviderLimitWait(row.provider_limit_wait_json) };
  }

  it('leaves a parked task alone until fresh samples show capacity, then resumes it with the credential fence kept', async () => {
    park('sleeper', { status: 'sleeping' });
    // A sample taken before the rejection proves nothing.
    sample('codex.primary', 'allowed', NOW - 2 * 60 * 60_000);
    sample('codex.secondary', 'allowed', NOW - 2 * 60 * 60_000);
    await releaseProviderLimitWaitsWithCapacity(env, NOW);
    expect(edges.ensureSessionRecovery).not.toHaveBeenCalled();
    expect(task('sleeper')).toMatchObject({ admission_state: 'provider_limit_waiting' });

    // The usage tool's fresh 0 % sample: both windows open after the rejection.
    sample('codex.primary', 'allowed', NOW - 60_000, 'other-project');
    sample('codex.secondary', 'allowed', NOW - 60_000, 'other-project');
    const stats = await releaseProviderLimitWaitsWithCapacity(env, NOW);
    expect(stats).toMatchObject({ scanned: 1, resumed: 1, failed: 0 });
    expect(edges.ensureSessionRecovery).toHaveBeenCalledOnce();
    const after = task('sleeper');
    expect(after).toMatchObject({
      status: 'sleeping',
      admission_state: null,
      admission_reason: null,
    });
    expect(after.wait?.phase).toBe('released');
    // Not an owner Resume: admission still blocks for review if the credential changed.
    expect(after.wait?.scheduleKey).toMatch(/^provider-limit:sleeper:capacity:/);
  });

  it('keeps the wait budget on an automatic resume and stops after the cap, leaving it to the person', async () => {
    park('refusing', { status: 'sleeping', automaticResumes: 2 });
    sample('codex.primary', 'allowed', NOW - 60_000);
    sample('codex.secondary', 'allowed', NOW - 60_000);
    await releaseProviderLimitWaitsWithCapacity(env, NOW);
    const after = task('refusing');
    expect(after.wait).toMatchObject({ phase: 'released', attempts: 1, automaticResumes: 3 });

    park('capped', { status: 'sleeping', automaticResumes: 3 });
    edges.ensureSessionRecovery.mockClear();
    const stats = await releaseProviderLimitWaitsWithCapacity(env, NOW);
    expect(stats.resumed).toBe(0);
    expect(edges.ensureSessionRecovery).not.toHaveBeenCalled();
    expect(task('capped')).toMatchObject({ admission_state: 'provider_limit_waiting' });
  });

  it('nudges a dispatch held at admission instead of waking it', async () => {
    park('queued', { status: 'queued' });
    sample('codex.primary', 'allowed', NOW - 60_000);
    sample('codex.secondary', 'allowed', NOW - 60_000);
    expect(await releaseProviderLimitWaitsWithCapacity(env, NOW)).toMatchObject({ nudged: 1 });
    expect(edges.nudge).toHaveBeenCalledWith(env, 'queued', 'Provider capacity restored');
    expect(edges.ensureSessionRecovery).not.toHaveBeenCalled();
  });

  it('resumes a blocked wait SAM gave up on, but never one that needs review', async () => {
    park('exhausted', {
      status: 'sleeping',
      phase: 'blocked',
      reason:
        'Blocked: provider limit wait budget exhausted. Review the provider limit before resuming.',
    });
    park('changed', {
      status: 'sleeping',
      phase: 'blocked',
      reason: 'Blocked: selected provider credential changed; review before resuming.',
    });
    sample('codex.primary', 'allowed', NOW - 60_000);
    sample('codex.secondary', 'allowed', NOW - 60_000);
    const stats = await releaseProviderLimitWaitsWithCapacity(env, NOW);
    // The review-only wait is not even read.
    expect(stats).toMatchObject({ scanned: 1, resumed: 1 });
    expect(task('exhausted').wait?.phase).toBe('released');
    expect(task('changed')).toMatchObject({ admission_state: 'provider_limit_blocked' });
  });

  it('leaves a waiting task to its own schedule while that retry is due, and rescues it once the schedule missed', async () => {
    const wait = park('due', { status: 'sleeping', resetsAt: NOW - 60_000 });
    const due = wait.nextRetryAt + 1;
    await releaseProviderLimitWaitsWithCapacity(env, due);
    expect(edges.ensureSessionRecovery).not.toHaveBeenCalled();
    await releaseProviderLimitWaitsWithCapacity(
      env,
      wait.nextRetryAt + PROVIDER_LIMIT_SCHEDULE_OWNERSHIP_MS + 1
    );
    expect(edges.ensureSessionRecovery).toHaveBeenCalledOnce();
  });

  it('restores the wait when the wake cannot start', async () => {
    const wait = park('stuck', { status: 'sleeping' });
    sample('codex.primary', 'allowed', NOW - 60_000);
    sample('codex.secondary', 'allowed', NOW - 60_000);
    edges.ensureSessionRecovery.mockResolvedValue({ status: 'unavailable', reason: 'no capacity' });
    expect(await releaseProviderLimitWaitsWithCapacity(env, NOW)).toMatchObject({ failed: 1 });
    expect(task('stuck')).toMatchObject({
      admission_state: 'provider_limit_waiting',
      admission_reason: wait.reason,
    });
    expect(task('stuck').wait?.phase).toBe('waiting');
  });

  it('reads parked tasks through the partial index', () => {
    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM tasks
          WHERE admission_state IN ('provider_limit_waiting','provider_limit_blocked')
            AND status IN ('queued','delegated','sleeping')
            AND (admission_state = 'provider_limit_waiting' OR admission_reason IN ('x'))
          ORDER BY updated_at ASC, id ASC LIMIT 10`
      )
      .all() as { detail: string }[];
    expect(plan.map((row) => row.detail).join(' ')).toContain('idx_tasks_provider_limit_parked');
  });
});
