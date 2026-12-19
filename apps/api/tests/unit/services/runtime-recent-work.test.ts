import { describe, expect, it } from 'vitest';

import { isRecentWork, lastRealWorkAt } from '../../../src/services/runtime-recent-work';

const NOW = Date.parse('2026-12-19T03:20:00.000Z');
const MINUTE = 60_000;

describe('lastRealWorkAt', () => {
  it('takes the later of the work clock and harness progress', () => {
    expect(
      lastRealWorkAt({ workAt: NOW - 40 * MINUTE, runtimeWorkProgressAt: NOW - 5 * MINUTE })
    ).toBe(NOW - 5 * MINUTE);
    expect(lastRealWorkAt({ workAt: NOW - 5 * MINUTE, runtimeWorkProgressAt: null })).toBe(
      NOW - 5 * MINUTE
    );
  });

  it('falls back to the turn start when a row predates the work clock', () => {
    expect(lastRealWorkAt({ promptStartedAt: NOW - 3 * MINUTE })).toBe(NOW - 3 * MINUTE);
  });

  it('never counts the last-report clock: an idle agent re-reporting is not working', () => {
    expect(lastRealWorkAt({ activity: 'idle', activityAt: NOW - MINUTE })).toBeNull();
    expect(lastRealWorkAt(null)).toBeNull();
  });
});

describe('isRecentWork', () => {
  it('is true inside the window and false outside it or without a clock', () => {
    expect(isRecentWork(NOW - 29 * MINUTE, NOW, 30 * MINUTE)).toBe(true);
    expect(isRecentWork(NOW - 31 * MINUTE, NOW, 30 * MINUTE)).toBe(false);
    expect(isRecentWork(null, NOW, 30 * MINUTE)).toBe(false);
    expect(isRecentWork(undefined, NOW, 30 * MINUTE)).toBe(false);
  });
});
