/** `createNodeRecord` persists the node-local task provenance proof (`nodes.task_provisioned`). */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createNodeRecord } from '../../../src/services/nodes';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

function env(): { env: Env; sqlite: Database.Database } {
  const sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  sqlite
    .prepare(
      `INSERT INTO users (id, email, created_at, updated_at) VALUES ('user-1', 'u@example.test', 0, 0)`
    )
    .run();
  return { env: { DATABASE: createSqliteD1(sqlite) } as unknown as Env, sqlite };
}

const base = {
  userId: 'user-1',
  name: 'Auto: test',
  vmSize: 'large',
  vmLocation: 'dc4-a',
  heartbeatStaleAfterSeconds: 180,
  cloudProvider: 'infomaniak',
};

describe('createNodeRecord task provenance', () => {
  it('writes task_provisioned = 1 for a task-provisioned node and 0 otherwise', async () => {
    const { env: e, sqlite } = env();
    const task = await createNodeRecord(e, { ...base, taskProvisioned: true });
    const manual = await createNodeRecord(e, base);
    const read = (id: string) =>
      (
        sqlite.prepare('SELECT task_provisioned FROM nodes WHERE id = ?').get(id) as {
          task_provisioned: number;
        }
      ).task_provisioned;
    expect(read(task.id)).toBe(1);
    expect(read(manual.id)).toBe(0);
  });
});
