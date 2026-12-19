/**
 * The per-user node cap the TaskRunner provisioning gate enforces (`enforceUserNodeLimit`):
 * 20 by default for this installation (2026-12-19), overridable by MAX_NODES_PER_USER, counting
 * running/creating/recovery managed workspace nodes (warm included) but never user-owned ones.
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { enforceUserNodeLimit } from '../../../src/durable-objects/task-runner/node-provisioning-gates';
import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';
import { createSqliteD1 } from '../../helpers/sqlite-d1';

function setup(nodes: Array<{ status: string; nodeClass?: string }>, env: Record<string, string>) {
  const sqlite = new Database(':memory:');
  sqlite.exec(
    `CREATE TABLE nodes (id TEXT PRIMARY KEY, user_id TEXT, status TEXT, node_role TEXT, node_class TEXT)`
  );
  nodes.forEach((node, i) =>
    sqlite
      .prepare(`INSERT INTO nodes VALUES (?, 'user-1', ?, 'workspace', ?)`)
      .run(`node-${i}`, node.status, node.nodeClass ?? 'managed')
  );
  const rc = { env: { DATABASE: createSqliteD1(sqlite), ...env } } as unknown as TaskRunnerContext;
  const state = { taskId: 'task-1', userId: 'user-1' } as TaskRunnerState;
  return () => enforceUserNodeLimit(state, rc, null);
}

const running = (count: number, status = 'running') =>
  Array.from({ length: count }, () => ({ status }));

describe('enforceUserNodeLimit', () => {
  it('allows the 20th node by default and refuses the 21st', async () => {
    await expect(setup(running(19), {})()).resolves.toBe('proceed');
    await expect(setup(running(20), {})()).rejects.toThrow('Maximum 20 nodes allowed');
  });

  it('reads MAX_NODES_PER_USER', async () => {
    await expect(setup(running(20), { MAX_NODES_PER_USER: '24' })()).resolves.toBe('proceed');
    await expect(setup(running(5), { MAX_NODES_PER_USER: '5' })()).rejects.toThrow(
      'Maximum 5 nodes allowed'
    );
  });

  it('counts creating and recovering nodes but not destroyed or user-owned ones', async () => {
    const nodes = [
      ...running(10),
      ...running(5, 'creating'),
      ...running(4, 'recovery'),
      ...running(6, 'destroying'),
      ...running(3, 'deleted'),
      ...Array.from({ length: 3 }, () => ({ status: 'running', nodeClass: 'user-owned' })),
    ];
    await expect(setup(nodes, {})()).resolves.toBe('proceed');
    await expect(setup([...nodes, { status: 'creating' }], {})()).rejects.toThrow(
      'Maximum 20 nodes allowed'
    );
  });
});
