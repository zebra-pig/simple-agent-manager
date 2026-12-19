-- The provider-limit capacity sweep (`services/provider-limit-capacity-release.ts`) reads parked
-- tasks oldest change first. A partial index keeps that read proportional to parked tasks only.
CREATE INDEX IF NOT EXISTS idx_tasks_provider_limit_parked
  ON tasks(updated_at, id)
  WHERE admission_state IN ('provider_limit_waiting', 'provider_limit_blocked');
