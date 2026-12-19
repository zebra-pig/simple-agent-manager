/**
 * Stalled-task watch, worker side (`scheduled/stalled-task-watch.ts`), on a real SQL engine with
 * the shipped `asks` migrations: which sleeping tasks it asks about, the continue prompt it
 * queues, the one inbox item (with push) it files, and the close when the task resumes. The
 * ProjectData decision is replaced here; it has its own test on the real DO schema
 * (`tests/unit/durable-objects/stalled-task-watch.test.ts`).
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const edges = vi.hoisted(() => ({
  acceptPromptDelivery: vi.fn(),
  claimStalledTaskWake: vi.fn(),
  releaseStalledTaskReport: vi.fn(),
  createNotification: vi.fn(),
  failFiling: false,
}));
vi.mock('../../../src/services/inbox/system-errors', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/inbox/system-errors')>(
    '../../../src/services/inbox/system-errors'
  );
  return {
    ...actual,
    fileAndNotify: (...args: Parameters<typeof actual.fileAndNotify>) =>
      edges.failFiling ? Promise.resolve(null) : actual.fileAndNotify(...args),
  };
});
vi.mock('../../../src/services/project-data', async () => ({
  ...(await vi.importActual<typeof import('../../../src/services/project-data')>(
    '../../../src/services/project-data'
  )),
  acceptPromptDelivery: edges.acceptPromptDelivery,
  claimStalledTaskWake: edges.claimStalledTaskWake,
  releaseStalledTaskReport: edges.releaseStalledTaskReport,
}));

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import {
  runStalledTaskWatch,
  stallContinueDeliveryId,
} from '../../../src/scheduled/stalled-task-watch';
import {
  applySqliteMigration,
  createAllSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const P1 = 'proj-1';
const MINUTE = 60_000;
const now = Date.parse('2026-12-19T12:00:00.000Z');
let sqlite: Database.Database;
let env: Env;

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}

function task(id: string, row: Record<string, unknown> = {}) {
  insert('tasks', {
    id,
    project_id: P1,
    user_id: 'owner',
    title: `Ship ${id}`,
    status: 'sleeping',
    task_mode: 'task',
    chat_session_id: `chat-${id}`,
    updated_at: new Date(now - 40 * MINUTE).toISOString(),
    ...row,
  });
}

function stallItems() {
  return sqlite
    .prepare(`SELECT * FROM asks WHERE kind = 'error' AND links_json LIKE '[{"kind":"task"%'`)
    .all() as Record<string, unknown>[];
}

beforeEach(() => {
  edges.acceptPromptDelivery
    .mockReset()
    .mockResolvedValue({ message: { id: 'd' }, transcriptInserted: true });
  edges.claimStalledTaskWake.mockReset();
  edges.releaseStalledTaskReport.mockReset().mockResolvedValue(true);
  edges.failFiling = false;
  edges.createNotification.mockReset().mockResolvedValue({ id: 'n-1' });
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  sqlite.exec('DROP TABLE asks');
  for (const file of ['0245_asks.sql', '0247_asks_questions.sql', '0248_asks_system_errors.sql'])
    applySqliteMigration(sqlite, new URL(`../../../src/db/migrations/${file}`, import.meta.url));
  insert('users', {
    id: 'owner',
    email: 'owner@x.test',
    name: 'owner',
    role: 'user',
    status: 'active',
  });
  insert('projects', { id: P1, user_id: 'owner', name: 'FilmKit', repository: 'o/filmkit' });
  insert('project_members', { project_id: P1, user_id: 'owner', role: 'owner', status: 'active' });
  env = {
    DATABASE: createSqliteD1(sqlite),
    BASE_DOMAIN: 'example.test',
    DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
    NOTIFICATION: {
      idFromName: (name: string) => name,
      get: () => ({
        createNotification: edges.createNotification,
        claimNotificationDeduplication: vi.fn().mockResolvedValue(true),
      }),
    },
  } as unknown as Env;
});

afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
});

describe('runStalledTaskWatch', () => {
  it('asks only about sleeping task-mode tasks that wait on no person, subtask or usage limit', async () => {
    task('t-stopped');
    task('t-conversation', { task_mode: 'conversation' });
    task('t-running', { status: 'in_progress' });
    task('t-just-slept', { updated_at: new Date(now - 2 * MINUTE).toISOString() });
    task('t-limited', { admission_state: 'provider_limit_waiting' });
    task('t-asked');
    insert('asks', {
      id: 'ask-1',
      project_id: P1,
      assignee_kind: 'user',
      assignee_user_id: 'owner',
      kind: 'question',
      blocking: 0,
      title: 'Which region?',
      answer_spec_json: '{"type":"text"}',
      status: 'open',
      source_session_id: 'chat-t-asked',
      source_task_id: 't-asked',
      created_at: now - 50 * MINUTE,
      updated_at: now - 50 * MINUTE,
    });
    task('t-human-task');
    insert('asks', {
      id: 'ask-2',
      project_id: P1,
      assignee_kind: 'user',
      assignee_user_id: 'owner',
      kind: 'task',
      blocking: 0,
      title: 'Approve the App Store build',
      answer_spec_json: '{"type":"acknowledge"}',
      status: 'open',
      source_session_id: 'chat-t-human-task',
      source_task_id: 't-human-task',
      created_at: now - 50 * MINUTE,
      updated_at: now - 50 * MINUTE,
    });
    task('t-secret');
    sqlite
      .prepare(
        `INSERT INTO runtime_secret_requests (id, project_id, env_key, reason, status,
           requester_user_id, requesting_task_id, requesting_authority_task_id,
           requesting_chat_session_id, expires_at, created_at, updated_at)
         VALUES ('sr-1', ?, 'API_KEY', 'needed', 'pending', 'owner', 't-secret', 't-secret',
           'chat-t-secret', ?, ?, ?)`
      )
      .run(P1, now + 60 * MINUTE, now - 50 * MINUTE, now - 50 * MINUTE);
    task('t-parent');
    task('t-child', { status: 'in_progress', parent_task_id: 't-parent', chat_session_id: 'c' });
    edges.claimStalledTaskWake.mockResolvedValue({ decision: 'skip', reason: 'waiting' });

    const stats = await runStalledTaskWatch(env, now);

    expect(edges.claimStalledTaskWake.mock.calls.map((call) => call[2].taskId)).toEqual([
      't-stopped',
    ]);
    expect(stats).toMatchObject({ scanned: 1, skipped: 1, woken: 0, reported: 0 });
  });

  it('wakes a stopped task with one continue prompt to its own chat', async () => {
    task('t-stopped');
    edges.claimStalledTaskWake.mockResolvedValue({
      decision: 'wake',
      attempt: 1,
      sequence: 3,
      lastMessageAt: now - 45 * MINUTE,
    });

    const stats = await runStalledTaskWatch(env, now);

    expect(stats.woken).toBe(1);
    expect(edges.claimStalledTaskWake).toHaveBeenCalledWith(env, P1, {
      sessionId: 'chat-t-stopped',
      taskId: 't-stopped',
      now,
      quietMs: 30 * MINUTE,
      maxWakes: 2,
    });
    expect(edges.acceptPromptDelivery).toHaveBeenCalledWith(
      env,
      P1,
      expect.objectContaining({
        // The lifetime sequence, so a wake after a budget reset is a new delivery.
        deliveryId: stallContinueDeliveryId('t-stopped', 3),
        targetSessionId: 'chat-t-stopped',
        sourceTaskId: 't-stopped',
        senderType: 'system',
        sourceKind: 'checkpoint_continuation',
        deliveryContent: expect.stringContaining('Continue with your task.'),
      })
    );
    expect(stallItems()).toEqual([]);
  });

  it('files one inbox item with a push when the wakes are used up, and closes it when the task resumes', async () => {
    task('t-stopped');
    edges.claimStalledTaskWake.mockResolvedValue({
      decision: 'report',
      reason: 'wakes_exhausted',
      wakes: 2,
      lastMessageAt: now - 3 * 60 * MINUTE,
      reportedAt: now,
    });

    const stats = await runStalledTaskWatch(env, now);

    expect(stats.reported).toBe(1);
    expect(edges.acceptPromptDelivery).not.toHaveBeenCalled();
    const [item] = stallItems();
    expect(item).toMatchObject({
      project_id: P1,
      assignee_user_id: 'owner',
      status: 'open',
      title: '“Ship t-stopped” stopped working before it finished',
      source_task_id: 't-stopped',
      source_session_id: 'chat-t-stopped',
      dedupe_key: 'error:stall:t-stopped',
    });
    expect(String(item!.body_md)).toContain('SAM restarted it 2 times');
    expect(edges.createNotification).toHaveBeenCalledOnce();

    // Still asleep: the item stays open.
    edges.claimStalledTaskWake.mockResolvedValue({ decision: 'skip', reason: 'already_reported' });
    expect((await runStalledTaskWatch(env, now + 5 * MINUTE)).closed).toBe(0);
    // The person wrote in the chat and the task woke: the item closes by itself.
    sqlite.prepare(`UPDATE tasks SET status = 'in_progress' WHERE id = 't-stopped'`).run();
    expect((await runStalledTaskWatch(env, now + 10 * MINUTE)).closed).toBe(1);
    expect(stallItems()[0]).toMatchObject({ status: 'done', dedupe_key: null });
  });

  it('a reused delivery id queues nothing and is not counted as a wake', async () => {
    task('t-stopped');
    edges.claimStalledTaskWake.mockResolvedValue({
      decision: 'wake',
      attempt: 1,
      sequence: 1,
      lastMessageAt: null,
    });
    edges.acceptPromptDelivery.mockResolvedValue({
      message: { id: 'd' },
      transcriptInserted: false,
    });

    expect((await runStalledTaskWatch(env, now)).woken).toBe(0);
  });

  it('without durable delivery a stopped task is reported at once (no wake budget)', async () => {
    task('t-stopped');
    env = { ...env, DURABLE_PROMPT_DELIVERY_ENABLED: 'false' } as Env;
    edges.claimStalledTaskWake.mockResolvedValue({ decision: 'skip', reason: 'waiting' });

    await runStalledTaskWatch(env, now);

    expect(edges.claimStalledTaskWake.mock.calls[0]?.[2]).toMatchObject({ maxWakes: 0 });
  });

  it('a report that could not be filed is released so the next tick files it', async () => {
    task('t-stopped');
    edges.claimStalledTaskWake.mockResolvedValue({
      decision: 'report',
      reason: 'checkins_paused',
      wakes: 0,
      lastMessageAt: null,
      reportedAt: now,
    });
    // Filing fails (D1 unavailable); the filing service logs it and returns null.
    edges.failFiling = true;

    const stats = await runStalledTaskWatch(env, now);

    expect(stats.reported).toBe(0);
    expect(edges.releaseStalledTaskReport).toHaveBeenCalledWith(env, P1, {
      sessionId: 'chat-t-stopped',
      taskId: 't-stopped',
      reportedAt: now,
    });
  });

  it('is off when stallWatch.quietMinutes is 0', async () => {
    task('t-stopped');
    insert('platform_settings', {
      key: 'stallWatch.quietMinutes',
      value: '0',
      updated_at: '2026-12-19T00:00:00Z',
    });

    const stats = await runStalledTaskWatch(env, now);

    expect(edges.claimStalledTaskWake).not.toHaveBeenCalled();
    expect(stats.scanned).toBe(0);
  });

  it('one failing project does not stop the sweep', async () => {
    task('t-a', { updated_at: new Date(now - 30 * MINUTE).toISOString() });
    task('t-b', { updated_at: new Date(now - 40 * MINUTE).toISOString() });
    edges.claimStalledTaskWake
      .mockRejectedValueOnce(new Error('DO unavailable'))
      .mockResolvedValueOnce({ decision: 'wake', attempt: 1, sequence: 1, lastMessageAt: null });

    const stats = await runStalledTaskWatch(env, now);

    expect(stats).toMatchObject({ errors: 1, woken: 1 });
  });
});
