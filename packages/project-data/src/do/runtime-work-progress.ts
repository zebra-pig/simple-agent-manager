/** Current-generation runtime tool activity can outlive an ACP prompt's wall-clock ceiling. */
export function freshRuntimeWorkProgressAt(
  state: {
    runtimeWorkState: unknown;
    runtimeWorkProgressAt: unknown;
    runtimeWorkUpdatedAt: unknown;
  },
  now: number,
  maxSilenceMs: number,
  after = 0
): number | null {
  if (state.runtimeWorkState !== 'active' && state.runtimeWorkState !== 'settling') return null;
  // `runtimeWorkUpdatedAt` is when the report arrived, and the VM agent re-reports live work
  // every minute with an unchanged `runtimeWorkProgressAt`. Counting the receipt as progress
  // kept a stalled turn "fresh" forever, so its hard-stall cancel never fired (a task hung for
  // 267 minutes, 2026-12). The receipt stands in only for an agent that reports no progress clock.
  const progress =
    typeof state.runtimeWorkProgressAt === 'number' && state.runtimeWorkProgressAt > 0
      ? state.runtimeWorkProgressAt
      : state.runtimeWorkUpdatedAt;
  const fresh = [progress].filter(
    (value): value is number =>
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value > after &&
      now - value >= 0 &&
      now - value < maxSilenceMs
  );
  return fresh.length > 0 ? Math.max(...fresh) : null;
}
