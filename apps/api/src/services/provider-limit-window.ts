import {
  parseProviderLimitWait,
  PROVIDER_LIMIT_POLICY,
} from '@simple-agent-manager/scheduler-core';
import {
  isCredentialLimitReferenceDigest,
  isRejectionSupersededByFreshQuota,
  PROMPT_REJECTION_WINDOW_TYPE,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { credentialLimitReferenceKey } from './credential-limit-events/values';

/** Most stored copies of one secret read as one quota pool (a person holds a handful). */
const MAX_POOL_REFERENCES = 8;

/**
 * Credential references naming copies of the same secret as `reference` (same owner, same
 * ciphertext), the reference itself first. Copies share one provider quota, so a fresh sample
 * recorded under a sibling copy is evidence for this one too (`profile-account-bindings.ts`
 * groups pools the same way for the usage read). The equality is computed in SQL, so no
 * ciphertext reaches this Worker.
 */
export async function credentialPoolReferences(env: Env, reference: string): Promise<string[]> {
  try {
    return await poolReferences(env, reference);
  } catch (error) {
    // Pool siblings only add evidence; the credential's own samples still decide alone.
    log.warn('provider_limit.pool_lookup_failed', serializeError(error));
    return [reference];
  }
}

async function poolReferences(env: Env, reference: string): Promise<string[]> {
  const [table, id] = reference.split(':', 2) as [string, string | undefined];
  if (!id) return [reference];
  let siblings: { results?: Array<{ reference: string }> } = { results: [] };
  if (table === 'cc_credentials') {
    siblings = await env.DATABASE.prepare(
      `SELECT 'cc_credentials:' || b.id AS reference FROM cc_credentials a
         JOIN cc_credentials b ON b.owner_id = a.owner_id AND b.id != a.id
          AND b.encrypted_token = a.encrypted_token AND b.iv = a.iv
        WHERE a.id = ?
       UNION
       SELECT 'credentials:' || l.id FROM cc_credentials c
         JOIN credentials l ON l.user_id = c.owner_id AND l.credential_type = 'agent-api-key'
          AND l.encrypted_token = c.encrypted_token AND l.iv = c.iv
        WHERE c.id = ?
       LIMIT ?`
    )
      .bind(id, id, MAX_POOL_REFERENCES - 1)
      .all<{ reference: string }>();
  } else if (table === 'credentials') {
    siblings = await env.DATABASE.prepare(
      `SELECT 'cc_credentials:' || c.id AS reference FROM credentials l
         JOIN cc_credentials c ON c.owner_id = l.user_id
          AND c.encrypted_token = l.encrypted_token AND c.iv = l.iv
        WHERE l.id = ? AND l.credential_type = 'agent-api-key'
       LIMIT ?`
    )
      .bind(id, MAX_POOL_REFERENCES - 1)
      .all<{ reference: string }>();
  }
  return [reference, ...(siblings.results ?? []).map((row) => row.reference)];
}

/** Window keys of a credential's quota pool: its own key first, then its copies'. */
export async function credentialPoolKeys(env: Env, reference: string): Promise<string[]> {
  const keys = await Promise.all(
    (await credentialPoolReferences(env, reference)).map((member) =>
      credentialLimitReferenceKey(member)
    )
  );
  return [...new Set(keys.filter((key): key is string => !!key))];
}

/**
 * Pool keys for a stored wait key. A digest key cannot be turned back into its reference, so it
 * stands alone; a short key is the reference itself.
 */
export async function credentialPoolKeysForKey(env: Env, key: string): Promise<string[]> {
  return isCredentialLimitReferenceDigest(key) ? [key] : credentialPoolKeys(env, key);
}

const WindowSchema = v.object({
  status: v.string(),
  resets_at: v.nullable(v.number()),
  observed_at: v.number(),
  window_type: v.string(),
});
export interface RejectedProviderWindow {
  credentialKey: string;
  resetsAt: number | null;
  observedAt: number;
}
/** The newest observation per credential/window wins across projects. Keys are
 * resolved internally from authorized selection/session attribution, never user input. */
export async function rejectedProviderWindow(
  env: Env,
  reference: string | null,
  now = Date.now()
): Promise<RejectedProviderWindow | null> {
  const key = reference ? await credentialLimitReferenceKey(reference) : null;
  if (!key || !reference) return null;
  const keys = await credentialPoolKeys(env, reference);
  return rejectedProviderWindowForKeys(env, key, keys.length > 0 ? keys : [key], now);
}

/**
 * The rejection in force for one credential, judged over its whole quota pool (`keys`, the
 * credential's own `key` among them). A recorded prompt rejection or task wait intent stops
 * holding once fresh quota samples outrank it (`isRejectionSupersededByFreshQuota`): every quota
 * window of the pool was sampled `allowed` after the rejection. Usage display and admission read
 * the same samples, so a 100 %-remaining display can no longer sit beside a parked task.
 */
export async function rejectedProviderWindowForKeys(
  env: Env,
  key: string,
  keys: readonly string[],
  now = Date.now()
): Promise<RejectedProviderWindow | null> {
  const pool = keys.includes(key) ? [...keys] : [key, ...keys];
  const placeholders = pool.map(() => '?').join(',');
  const rows = await env.DATABASE.prepare(
    `SELECT status, resets_at, observed_at, window_type FROM (
        SELECT status, resets_at, observed_at, window_type,
          ROW_NUMBER() OVER (PARTITION BY window_type ORDER BY observed_at DESC, updated_at DESC, project_id) AS newest
        FROM credential_limit_windows WHERE credential_reference IN (${placeholders}) AND observed_at <= ?
      ) WHERE newest = 1 ORDER BY observed_at DESC LIMIT ?`
  )
    .bind(...pool, now, PROVIDER_LIMIT_POLICY.maxWindows)
    .all();
  // Task wait is the durable rejection intent. It closes a crash/capacity gap
  // before the observation producer commits its credential-wide window.
  const intents = await env.DATABASE.prepare(
    `SELECT provider_limit_wait_json FROM (
    SELECT provider_limit_wait_json,
      json_extract(CASE WHEN json_valid(provider_limit_wait_json) THEN provider_limit_wait_json ELSE '{}' END, '$.origin') AS origin,
      json_extract(CASE WHEN json_valid(provider_limit_wait_json) THEN provider_limit_wait_json ELSE '{}' END, '$.phase') AS phase,
      json_extract(CASE WHEN json_valid(provider_limit_wait_json) THEN provider_limit_wait_json ELSE '{}' END, '$.observedAt') AS observed_at,
      json_extract(CASE WHEN json_valid(provider_limit_wait_json) THEN provider_limit_wait_json ELSE '{}' END, '$.resetsAt') AS resets_at
    FROM tasks
    WHERE json_extract(CASE WHEN json_valid(provider_limit_wait_json) THEN provider_limit_wait_json ELSE '{}' END, '$.credentialKey') IN (${placeholders})
      AND status IN ('queued','delegated','in_progress','sleeping')
      AND admission_state IN ('provider_limit_waiting','provider_limit_blocked')
      AND json_valid(provider_limit_wait_json)
    ) WHERE origin = 'callback' AND phase IN ('waiting','blocked')
      AND observed_at <= ?
      AND (resets_at > ? OR (resets_at IS NULL AND observed_at >= ?))
    ORDER BY observed_at DESC LIMIT ?`
  )
    .bind(
      ...pool,
      now,
      now,
      now - PROVIDER_LIMIT_POLICY.recentRejectionMs,
      PROVIDER_LIMIT_POLICY.maxWindows
    )
    .all<{ provider_limit_wait_json: string }>();
  const newest: Array<v.InferOutput<typeof WindowSchema>> = [];
  const seen = new Set<string>();
  for (const raw of rows.results) {
    const parsed = v.safeParse(WindowSchema, raw);
    if (!parsed.success || seen.has(parsed.output.window_type)) continue;
    seen.add(parsed.output.window_type);
    newest.push(parsed.output);
  }
  const quota = newest.map((row) => ({
    windowType: row.window_type,
    status: row.status,
    observedAt: row.observed_at,
  }));
  const generic = newest.find((row) => row.window_type === PROMPT_REJECTION_WINDOW_TYPE);
  let reset: number | null = null;
  let observedAt = 0;
  let rejected = false;
  for (const row of newest) {
    if (row.status !== 'rejected' || row.observed_at > now) continue;
    // Known windows stop rejecting at reset. Unknown observations have a short
    // freshness bound; no stale rejected row can hold admission indefinitely.
    if (
      row.resets_at != null
        ? row.resets_at <= now
        : now - row.observed_at > PROVIDER_LIMIT_POLICY.recentRejectionMs
    )
      continue;
    // A prompt rejection carries no window of its own: fresh plan-quota samples taken after it
    // show whether the provider still refuses. A quota window is its own newest sample.
    if (
      row.window_type === PROMPT_REJECTION_WINDOW_TYPE &&
      isRejectionSupersededByFreshQuota(row.observed_at, quota)
    )
      continue;
    rejected = true;
    observedAt = Math.max(observedAt, row.observed_at);
    if (row.resets_at != null) reset = Math.max(reset ?? 0, row.resets_at);
  }
  for (const intent of intents.results) {
    const wait = parseProviderLimitWait(intent.provider_limit_wait_json);
    if (
      !wait ||
      wait.origin !== 'callback' ||
      wait.phase === 'released' ||
      wait.observedAt > now ||
      (wait.resetsAt !== null
        ? wait.resetsAt <= now
        : now - wait.observedAt > PROVIDER_LIMIT_POLICY.recentRejectionMs)
    )
      continue;
    // A newer generic observation (including success) owns this intent's result.
    if (generic && generic.observed_at >= wait.observedAt) continue;
    // So do fresh quota samples taken after the rejection the intent records.
    if (isRejectionSupersededByFreshQuota(wait.observedAt, quota)) continue;
    rejected = true;
    observedAt = Math.max(observedAt, wait.observedAt);
    if (wait.resetsAt !== null) reset = Math.max(reset ?? 0, wait.resetsAt);
  }
  return rejected ? { credentialKey: key, resetsAt: reset, observedAt } : null;
}

/**
 * Fresh evidence that a parked credential has capacity again: no rejection is in force over its
 * pool and either the wait's reset has passed or every quota window was sampled `allowed` after
 * the wait's rejection. Without such evidence (no samples since, or a window still refusing) the
 * wait keeps its own schedule.
 */
export async function providerCapacityRestored(
  env: Env,
  wait: { credentialKey: string | null; observedAt: number; resetsAt: number | null },
  now = Date.now()
): Promise<boolean> {
  if (!wait.credentialKey) return false;
  const keys = await credentialPoolKeysForKey(env, wait.credentialKey);
  if (await rejectedProviderWindowForKeys(env, wait.credentialKey, keys, now)) return false;
  if (wait.resetsAt !== null && wait.resetsAt <= now) return true;
  const placeholders = keys.map(() => '?').join(',');
  const rows = await env.DATABASE.prepare(
    `SELECT status, observed_at, window_type FROM (
        SELECT status, observed_at, window_type,
          ROW_NUMBER() OVER (PARTITION BY window_type ORDER BY observed_at DESC, updated_at DESC, project_id) AS newest
        FROM credential_limit_windows WHERE credential_reference IN (${placeholders}) AND observed_at <= ?
      ) WHERE newest = 1 LIMIT ?`
  )
    .bind(...keys, now, PROVIDER_LIMIT_POLICY.maxWindows)
    .all<{ status: string; observed_at: number; window_type: string }>();
  return isRejectionSupersededByFreshQuota(
    wait.observedAt,
    rows.results.map((row) => ({
      windowType: row.window_type,
      status: row.status,
      observedAt: row.observed_at,
    }))
  );
}
