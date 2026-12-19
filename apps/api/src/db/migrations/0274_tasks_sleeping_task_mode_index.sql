-- The stalled-task watch (`scheduled/stalled-task-watch.ts`) samples sleeping task-mode tasks of
-- its lookback window every five minutes. A partial index keeps that read proportional to the
-- sleeping task-mode tasks only.
CREATE INDEX IF NOT EXISTS idx_tasks_sleeping_task_mode
  ON tasks(updated_at, id)
  WHERE status = 'sleeping' AND task_mode = 'task';
