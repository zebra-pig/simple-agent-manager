/**
 * Failed-prompt cause and the one automatic retry of a temporary failure, entered through the
 * real trigger (rule 62): the VM-agent failure callback with `errorDetail` and
 * `promptFailureFatal` (`makeTaskCompletionCallback`). Real SQL for the task, its status events
 * and the callback workspace fence; substituted: the callback JWT, ProjectData (the durable
 * prompt delivery is observed), lifecycle fan-out, VM admission and runtime teardown.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import { AppError } from '../../../src/middleware/error';
import { taskCallbackRoute } from '../../../src/routes/tasks/callback';
import { recordActivityEvent } from '../../../src/services/project-data';
import { recordTaskLifecycleEventBestEffort } from '../../../src/services/project-lifecycle-events';
import {
  isTransientPromptFailure,
  transientRetryDeliveryId,
} from '../../../src/services/transient-prompt-retry';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  cleanupTaskRun: vi.fn(),
  failSession: vi.fn(),
  persistMessage: vi.fn(),
  acceptPromptDelivery: vi.fn(),
  waitUntil: [] as Promise<unknown>[],
}));

vi.mock('../../../src/services/jwt', () => ({
  verifyCallbackToken: vi
    .fn()
    .mockResolvedValue({ workspace: 'ws-1', type: 'callback', scope: 'workspace' }),
}));

vi.mock('../../../src/services/project-data', () => ({
  recordActivityEvent: vi.fn().mockResolvedValue(undefined),
  failSession: (...args: unknown[]) => mocks.failSession(...args),
  persistMessage: (...args: unknown[]) => mocks.persistMessage(...args),
  acceptPromptDelivery: (...args: unknown[]) => mocks.acceptPromptDelivery(...args),
  stopSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/services/project-lifecycle-events', () => ({
  isLifecycleTaskStatus: () => true,
  recordTaskLifecycleEventBestEffort: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/services/task-runner', () => ({
  cleanupTaskRun: (...args: unknown[]) => mocks.cleanupTaskRun(...args),
}));

vi.mock('../../../src/services/vm-admission-control', () => ({
  cancelVmTaskAdmission: vi.fn().mockResolvedValue(undefined),
}));

const NOW = new Date('2026-12-19T10:00:00.000Z');

function fakeCallbackToken(): string {
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${segment({ alg: 'RS256', typ: 'JWT' })}.${segment({
    iat: Math.floor(NOW.getTime() / 1000),
    workspace: 'ws-1',
  })}.sig`;
}

function delivery(transcriptInserted: boolean, deliveryState = 'queued') {
  return {
    message: { id: 'transient-retry-task-1', deliveryState },
    transcriptMessageId: 'm-1',
    transcriptInserted,
    transcriptCreatedAt: NOW.getTime(),
    transcriptSequence: 1,
    workspaceId: 'ws-1',
  };
}

describe('VM-agent failure callback: cause and one transient retry', () => {
  let sqlite: Database.Database;
  let app: Hono;

  function seed(taskMode = 'task') {
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO projects (id, name, repository) VALUES ('project-1', 'Test', 'acme/widget')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO nodes (id, user_id, status, node_role, runtime)
         VALUES ('node-1', 'user-1', 'running', 'workspace', 'vm')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO workspaces (id, node_id, project_id, user_id, chat_session_id, status, updated_at)
         VALUES ('ws-1', 'node-1', 'project-1', 'user-1', 'chat-1', 'running', ?)`
      )
      .run(NOW.toISOString());
    sqlite
      .prepare(
        `INSERT INTO tasks
           (id, project_id, user_id, workspace_id, chat_session_id, title, status, execution_step,
            task_mode, created_at, updated_at)
         VALUES ('task-1', 'project-1', 'user-1', 'ws-1', 'chat-1', 'Rebase PR', 'in_progress',
                 'running', ?, ?, ?)`
      )
      .run(taskMode, NOW.toISOString(), NOW.toISOString());
    sqlite
      .prepare(
        `INSERT INTO agent_sessions (id, workspace_id, status, agent_type, created_at)
         VALUES ('agent-1', 'ws-1', 'running', 'claude-code', ?)`
      )
      .run(NOW.toISOString());
  }

  function postCallback(body: Record<string, unknown>): Promise<Response> {
    return app.request(
      '/api/projects/project-1/tasks/task-1/status/callback',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fakeCallbackToken()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      { DATABASE: createSqliteD1(sqlite) },
      { waitUntil: (promise: Promise<unknown>) => mocks.waitUntil.push(promise) }
    );
  }

  const task = () =>
    sqlite
      .prepare(`SELECT status, execution_step, error_message FROM tasks WHERE id = 'task-1'`)
      .get() as Record<string, unknown>;
  const failedEvent = () =>
    sqlite
      .prepare(
        `SELECT reason FROM task_status_events WHERE task_id = 'task-1' AND to_status = 'failed'`
      )
      .get() as { reason: string | null } | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    mocks.waitUntil.length = 0;
    mocks.cleanupTaskRun.mockResolvedValue(undefined);
    mocks.failSession.mockResolvedValue(undefined);
    mocks.persistMessage.mockResolvedValue('notice-1');
    mocks.acceptPromptDelivery.mockResolvedValue(delivery(true));
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    sqlite.exec(
      'CREATE UNIQUE INDEX idx_session_snapshots_chat_session_id ON session_snapshots(chat_session_id)'
    );
    sqlite.exec(
      'CREATE UNIQUE INDEX idx_pull_requests_project_repo_number ON pull_requests(project_id, repository, number)'
    );
    app = new Hono();
    app.route('/api/projects', taskCallbackRoute);
    app.onError((err, c) => {
      if (err instanceof AppError) {
        return c.json(err.toJSON(), err.statusCode as 400 | 401 | 403 | 404 | 409 | 410 | 500);
      }
      return c.json({ error: 'INTERNAL_ERROR', message: String(err) }, 500);
    });
  });

  afterEach(async () => {
    await Promise.allSettled(mocks.waitUntil);
    sqlite.close();
    vi.useRealTimers();
  });

  it('records the cause with the failed status event and keeps the stable code', async () => {
    seed();
    const response = await postCallback({
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'agent_prompt_failed',
      errorDetail: 'ACP error -32603: Internal error (errorKind=invalid_tool_schema)',
      promptFailureFatal: false,
    });
    expect(response.status).toBe(200);
    expect(task()).toMatchObject({ status: 'failed', error_message: 'agent_prompt_failed' });
    expect(failedEvent()?.reason).toBe(
      'Agent prompt failed: ACP error -32603: Internal error (errorKind=invalid_tool_schema)'
    );
    expect(mocks.acceptPromptDelivery).not.toHaveBeenCalled();
    await Promise.allSettled(mocks.waitUntil);
    const failedActivity = vi
      .mocked(recordActivityEvent)
      .mock.calls.find((call) => call[2] === 'task.failed');
    expect(failedActivity?.[8]).toMatchObject({
      errorMessage: 'agent_prompt_failed',
      errorDetail: 'ACP error -32603: Internal error (errorKind=invalid_tool_schema)',
    });
  });

  it('keeps the agent’s error text out of the project lifecycle event other agents receive', async () => {
    seed();
    await postCallback({
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'agent_prompt_failed',
      errorDetail: 'stderr: fatal: token=redacted-but-free-text',
      promptFailureFatal: false,
    });
    await Promise.allSettled(mocks.waitUntil);
    const lifecycle = vi.mocked(recordTaskLifecycleEventBestEffort).mock.calls.at(-1)?.[1];
    expect(lifecycle?.reason).toBe('Agent prompt failed');
  });

  it('bounds a long cause', async () => {
    seed();
    await postCallback({
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'agent_prompt_failed',
      errorDetail: 'x'.repeat(10_000),
    });
    expect(failedEvent()?.reason?.length).toBeLessThanOrEqual(
      'Agent prompt failed: '.length + 2_000
    );
  });

  it('retries a temporary failure of a ready agent once: the task keeps running', async () => {
    seed();
    const response = await postCallback({
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'agent_prompt_failed',
      errorDetail: 'API Error: 529 {"type":"overloaded_error"}',
      promptFailureFatal: false,
    });
    expect(response.status).toBe(200);
    expect(task()).toMatchObject({
      status: 'in_progress',
      execution_step: 'awaiting_followup',
      error_message: null,
    });
    expect(failedEvent()).toBeUndefined();
    expect(mocks.acceptPromptDelivery).toHaveBeenCalledOnce();
    const [, projectId, input] = mocks.acceptPromptDelivery.mock.calls[0]!;
    expect(projectId).toBe('project-1');
    expect(input).toMatchObject({
      deliveryId: transientRetryDeliveryId('task-1'),
      targetSessionId: 'chat-1',
      sourceTaskId: 'task-1',
      senderType: 'system',
      sourceKind: 'checkpoint_continuation',
    });
    expect(input.deliveryContent).toContain('agent_prompt_failed');
    expect(input.deliveryContent).toContain('Continue with your task');
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
  });

  it('a repeat report while the retry is still queued changes nothing', async () => {
    seed();
    mocks.acceptPromptDelivery.mockResolvedValue(delivery(false, 'queued'));
    await postCallback({
      toStatus: 'failed',
      errorMessage: 'provider_overloaded',
      promptFailureFatal: false,
    });
    expect(task()).toMatchObject({ status: 'in_progress', execution_step: 'running' });
    expect(failedEvent()).toBeUndefined();
  });

  it('a failure while the retry itself is being delivered fails the task instead of waiting forever', async () => {
    seed();
    mocks.acceptPromptDelivery.mockResolvedValue(delivery(false, 'delivering'));
    await postCallback({
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'network_error',
      errorDetail: 'Network error: connection reset',
      promptFailureFatal: false,
    });
    expect(task()).toMatchObject({ status: 'failed', error_message: 'network_error' });
  });

  it('a second temporary failure after the retry was delivered fails the task', async () => {
    seed();
    mocks.acceptPromptDelivery.mockResolvedValue(delivery(false, 'acked'));
    await postCallback({
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'network_error',
      errorDetail: 'Network error: connection reset',
      promptFailureFatal: false,
    });
    expect(task()).toMatchObject({ status: 'failed', error_message: 'network_error' });
    expect(failedEvent()?.reason).toBe('Agent prompt failed: Network error: connection reset');
  });

  it.each([
    ['fatal failure', { errorMessage: 'provider_overloaded', promptFailureFatal: true }],
    ['older VM agent without the flag', { errorMessage: 'provider_overloaded' }],
    [
      'permanent cause',
      {
        errorMessage: 'agent_prompt_failed',
        errorDetail: '401 Unauthorized: invalid api key',
        promptFailureFatal: false,
      },
    ],
    [
      'unclassified cause',
      {
        errorMessage: 'agent_prompt_failed',
        errorDetail: 'ACP error -32603: Internal error',
        promptFailureFatal: false,
      },
    ],
  ])('does not retry a %s', async (_label, extra) => {
    seed();
    await postCallback({ toStatus: 'failed', reason: 'Agent prompt failed', ...extra });
    expect(mocks.acceptPromptDelivery).not.toHaveBeenCalled();
    expect(task()).toMatchObject({ status: 'failed' });
  });

  it('does not retry a conversation-mode task', async () => {
    seed('conversation');
    await postCallback({
      toStatus: 'failed',
      errorMessage: 'provider_overloaded',
      promptFailureFatal: false,
    });
    expect(mocks.acceptPromptDelivery).not.toHaveBeenCalled();
    expect(task()).toMatchObject({ status: 'failed' });
  });
});

describe('isTransientPromptFailure', () => {
  it.each([
    ['provider_overloaded', null, true],
    ['network_error', null, true],
    ['agent_prompt_failed', 'upstream 502 Bad Gateway', true],
    ['agent_prompt_failed', 'read ECONNRESET', true],
    ['agent_prompt_failed', 'stream disconnected before completion', true],
    ['agent_prompt_failed', 'ACP error -32603: Internal error', false],
    ['agent_prompt_failed', null, false],
    ['agent_prompt_failed', '503 but invalid_api_key', false],
    ['provider_overloaded', 'usage limit reached', false],
    ['model_unavailable', '503', false],
    ['model_provider_credential_rejected', 'timed out', false],
    ['agent_crash', 'connection reset', false],
  ])('%s / %s -> %s', (code, detail, expected) => {
    expect(isTransientPromptFailure(code, detail)).toBe(expected);
  });
});
