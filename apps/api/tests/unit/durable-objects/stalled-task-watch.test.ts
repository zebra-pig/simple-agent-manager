/**
 * Stalled-task watch, ProjectData side (`stalled-task-watch.ts`), on the real DO schema
 * (`runMigrations` over better-sqlite3): a sleeping task-mode chat that silently stopped is
 * woken at most `maxWakes` times and then reported once; any registered wait keeps it asleep.
 */
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import { writeReconciliationEpisode } from '@simple-agent-manager/project-data/internal/do/reconciliation-episode';
import {
  claimStalledTaskWake,
  releaseStalledTaskReport,
} from '@simple-agent-manager/project-data/internal/do/stalled-task-watch';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { createSqlStorage } from './sql-storage-test-utils';

const MINUTE = 60_000;
const QUIET = 30 * MINUTE;
const now = Date.parse('2026-12-19T12:00:00.000Z');

let db: Database.Database;
let sql: SqlStorage;

function session(status = 'sleeping', taskId = 'task-1', id = 'chat-1') {
  db.prepare(
    `INSERT INTO chat_sessions (id, workspace_id, task_id, topic, status, message_count, started_at, created_at, updated_at)
     VALUES (?, 'ws-1', ?, 'Logging split', ?, 0, ?, ?, ?)`
  ).run(id, taskId, status, now - 3 * 60 * MINUTE, now - 3 * 60 * MINUTE, now - 60 * MINUTE);
}

function message(at: number, role = 'assistant', id = `m-${at}`) {
  db.prepare(
    `INSERT INTO chat_messages (id, session_id, role, content, tool_metadata, created_at)
     VALUES (?, 'chat-1', ?, 'Waiting for CI to finish.', NULL, ?)`
  ).run(id, role, at);
}

function claim(at = now, maxWakes = 2) {
  return claimStalledTaskWake(sql, {
    sessionId: 'chat-1',
    taskId: 'task-1',
    now: at,
    quietMs: QUIET,
    maxWakes,
  });
}

beforeEach(() => {
  db = new Database(':memory:');
  sql = createSqlStorage(db);
  runMigrations(sql);
});

describe('claimStalledTaskWake', () => {
  it('wakes a sleeping task silent past the quiet time, then reports it once the wakes are used', () => {
    session();
    message(now - 45 * MINUTE);

    expect(claim()).toEqual({
      decision: 'wake',
      attempt: 1,
      sequence: 1,
      lastMessageAt: now - 45 * MINUTE,
    });
    // Never twice within the quiet time, even if the wake has not produced a message yet.
    expect(claim(now + 10 * MINUTE)).toEqual({ decision: 'skip', reason: 'recent_wake' });
    expect(claim(now + QUIET + 1)).toMatchObject({ decision: 'wake', attempt: 2 });
    expect(claim(now + 2 * QUIET + 2)).toEqual({
      decision: 'report',
      reason: 'wakes_exhausted',
      wakes: 2,
      lastMessageAt: now - 45 * MINUTE,
      reportedAt: now + 2 * QUIET + 2,
    });
    // Reported once only.
    expect(claim(now + 3 * QUIET)).toEqual({ decision: 'skip', reason: 'already_reported' });
  });

  it('starts a fresh budget when someone stepped in after the report', () => {
    session();
    message(now - 45 * MINUTE);
    expect(claim(now, 0)).toMatchObject({ decision: 'report' });
    message(now + MINUTE, 'user', 'person-reply');

    // A fresh budget, but a new delivery: the lifetime sequence keeps counting.
    expect(claim(now + MINUTE + QUIET + 1, 1)).toMatchObject({
      decision: 'wake',
      attempt: 1,
      sequence: 1,
    });
    expect(claim(now + MINUTE + 2 * QUIET + 2, 1)).toMatchObject({ decision: 'report' });
    message(now + MINUTE + 2 * QUIET + 3, 'user', 'person-reply-2');
    expect(claim(now + MINUTE + 3 * QUIET + 4, 1)).toMatchObject({
      decision: 'wake',
      attempt: 1,
      sequence: 2,
    });
  });

  it('leaves a task alone while its chat had activity within the quiet time', () => {
    session();
    message(now - 10 * MINUTE);

    expect(claim()).toEqual({ decision: 'skip', reason: 'recent_activity' });
  });

  it('only acts on a sleeping chat of the same task', () => {
    session('active');
    expect(claim()).toEqual({ decision: 'skip', reason: 'not_sleeping' });
    db.prepare(`UPDATE chat_sessions SET status = 'sleeping', task_id = 'task-2'`).run();
    expect(claim()).toEqual({ decision: 'skip', reason: 'task_mismatch' });
    db.prepare(`DELETE FROM chat_sessions`).run();
    expect(claim()).toEqual({ decision: 'skip', reason: 'session_missing' });
  });

  it('an active event subscription for the chat is a registered wait (CI wait)', () => {
    session();
    message(now - 45 * MINUTE);
    db.prepare(
      `INSERT INTO project_event_subscriptions (id, project_id, owner_type, owner_id, idempotency_key,
         idempotency_fingerprint, filter_json, filter_fingerprint, match_key_count,
         requested_delivery, resolved_delivery, target_session_id, lifecycle_state, created_at,
         updated_at, expires_at)
       VALUES ('sub-1', 'p1', 'agent', 'agent-1', 'k', 'f', '{}', 'ff', 1, 'runtime_steer',
         'runtime_steer', 'chat-1', 'active', ?, ?, ?)`
    ).run(now - 50 * MINUTE, now - 50 * MINUTE, now + 60 * MINUTE);

    expect(claim()).toEqual({ decision: 'skip', reason: 'waiting' });

    // An expired subscription no longer counts.
    db.prepare(`UPDATE project_event_subscriptions SET expires_at = ?`).run(now - MINUTE);
    expect(claim()).toMatchObject({ decision: 'wake' });
  });

  it('a pending schedule targeting the chat is a registered wait (fallback wake-up)', () => {
    session();
    message(now - 45 * MINUTE);
    db.prepare(
      `INSERT INTO project_schedules (id, project_id, creator_user_id, creator_chat_session_id,
         target_session_id, action_json, fingerprint, state, due_at, display_timezone, expires_at,
         version, idempotency_key, created_at, updated_at)
       VALUES ('sch-1', 'p1', 'u1', 'chat-1', 'chat-1', '{}', 'f', 'pending', ?, 'UTC', ?, 1, 'k', ?, ?)`
    ).run(now + 30 * MINUTE, now + 90 * MINUTE, now - 50 * MINUTE, now - 50 * MINUTE);

    expect(claim()).toEqual({ decision: 'skip', reason: 'waiting' });
  });

  it('a subtask wait for the chat is a registered wait', () => {
    session();
    message(now - 45 * MINUTE);
    db.prepare(
      `INSERT INTO task_wait_subscriptions (id, parent_task_id, parent_session_id, wait_condition,
         state, child_count, wake_deadline, next_reconcile_at, wake_delivery_id, created_at, updated_at)
       VALUES ('w1', 'task-1', 'chat-1', 'all', 'active', 1, ?, ?, 'd1', ?, ?)`
    ).run(now + 60 * MINUTE, now + MINUTE, now - 50 * MINUTE, now - 50 * MINUTE);
    expect(claim()).toEqual({ decision: 'skip', reason: 'waiting' });
  });

  it('a question marker waits on a person; SAM’s paused check-ins are reported instead of woken', () => {
    session();
    message(now - 45 * MINUTE);
    db.prepare(
      `INSERT INTO session_attention_markers (id, session_id, task_id, kind, source, reason, created_at)
       VALUES ('mk-1', 'chat-1', 'task-1', 'needs_input', 'request_human_input', 'Which region?', ?)`
    ).run(now - 50 * MINUTE);
    expect(claim()).toEqual({ decision: 'skip', reason: 'waiting' });

    db.prepare(`UPDATE session_attention_markers SET source = 'reconciliation_loop'`).run();
    writeReconciliationEpisode(sql, 'chat-1', {
      generation: 'g1',
      attempts: 3,
      lastDeliveryId: 'd3',
      lastToolCallId: null,
      paused: true,
    });
    expect(claim()).toEqual({
      decision: 'report',
      reason: 'checkins_paused',
      wakes: 0,
      lastMessageAt: now - 45 * MINUTE,
      reportedAt: now,
    });
  });

  it('a report whose filing failed is released and claimed again on the next tick', () => {
    session();
    message(now - 45 * MINUTE);
    const first = claim(now, 0);
    expect(first).toMatchObject({ decision: 'report', reportedAt: now });
    expect(claim(now + MINUTE, 0)).toEqual({ decision: 'skip', reason: 'already_reported' });
    // Only the claim that was handed out is released.
    expect(
      releaseStalledTaskReport(sql, { sessionId: 'chat-1', taskId: 'task-1', reportedAt: now - 1 })
    ).toBe(false);
    expect(
      releaseStalledTaskReport(sql, { sessionId: 'chat-1', taskId: 'task-1', reportedAt: now })
    ).toBe(true);
    expect(claim(now + 2 * MINUTE, 0)).toMatchObject({ decision: 'report' });
  });
});
