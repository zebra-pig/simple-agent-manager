/**
 * Policy a3780107 (2026-11-03): a required sleep must not fail. These pin which sleeps are
 * required, which only skip the idle interval, and which are unchanged.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  classifyRequiredSleepTurn,
  sleepStateChanged,
} from '../../../src/services/session-sleep-eligibility';
import {
  classifySleepRequirement,
  isLifetimeGovernedNode,
  isPersonRequiredSleepEpisode,
  resolveSleepRequirement,
} from '../../../src/services/session-sleep-requirement';

const { lastWorkAtMock } = vi.hoisted(() => ({ lastWorkAtMock: vi.fn() }));
vi.mock('../../../src/services/runtime-recent-work', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/runtime-recent-work')>()),
  loadWorkspaceLastWorkAt: lastWorkAtMock,
}));

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-11-03T12:00:00.000Z');
const LIFETIME = 24 * HOUR;
const LEEWAY = 30 * 60 * 1000;

function node(ageMs: number, overrides: Record<string, unknown> = {}) {
  return {
    nodeCreatedAt: new Date(NOW.getTime() - ageMs).toISOString(),
    nodeRole: 'workspace',
    nodeClass: 'managed',
    nodeAutoProvisioned: 1,
    ...overrides,
  };
}

function classify(ageMs: number, overrides: Record<string, unknown> = {}, person = false) {
  return classifySleepRequirement(node(ageMs, overrides), NOW, {
    absoluteMaxLifetimeMs: LIFETIME,
    forceSleepAfterMs: LEEWAY,
    requestedByPerson: person,
  });
}

describe('classifySleepRequirement', () => {
  it('makes every person-initiated sleep required, even on a young node', () => {
    expect(classify(HOUR, {}, true)).toBe('required');
  });

  it('leaves a node inside its lifetime normal', () => {
    expect(classify(LIFETIME - 1)).toBe('normal');
  });

  it('is a deadline from the absolute lifetime until the leeway runs out', () => {
    expect(classify(LIFETIME)).toBe('deadline');
    expect(classify(LIFETIME + LEEWAY - 1)).toBe('deadline');
  });

  it('is required once the leeway after the absolute lifetime has passed', () => {
    expect(classify(LIFETIME + LEEWAY)).toBe('required');
    expect(classify(LIFETIME + 5 * HOUR)).toBe('required');
  });

  it.each([
    ['a user-owned node', { nodeClass: 'user-owned' }],
    ['a deployment node', { nodeRole: 'deployment' }],
    ['a node no task auto-provisioned', { nodeAutoProvisioned: 0 }],
    ['a node with an unreadable age', { nodeCreatedAt: 'not-a-date' }],
  ])('never forces %s, however old', (_label, overrides) => {
    expect(classify(LIFETIME + 5 * HOUR, overrides)).toBe('normal');
  });
});

describe('isLifetimeGovernedNode', () => {
  it('matches the lifetime sweep population: auto-provisioned managed workspace nodes', () => {
    expect(isLifetimeGovernedNode(node(0))).toBe(true);
    expect(isLifetimeGovernedNode(node(0, { nodeAutoProvisioned: null }))).toBe(false);
  });
});

describe('resolveSleepRequirement', () => {
  it('does not read the leeway setting for a node inside its lifetime', async () => {
    // An env with no admin-settings store: a read would fall back loudly, not return normal.
    const env = { NODE_ABSOLUTE_MAX_LIFETIME_MS: String(LIFETIME) } as never;
    await expect(
      resolveSleepRequirement(env, node(HOUR), NOW, { requestedByPerson: false })
    ).resolves.toBe('normal');
  });

  it('enforces the deadline even when the settings store is unavailable', async () => {
    const env = { NODE_ABSOLUTE_MAX_LIFETIME_MS: String(LIFETIME) } as never;
    await expect(
      resolveSleepRequirement(env, node(LIFETIME + 31 * 60 * 1000), NOW, {
        requestedByPerson: false,
      })
    ).resolves.toBe('required');
  });
});

/**
 * 2026-12-19: a working task must not be force-slept at node age 24 h + leeway. With the settings
 * store unavailable the code defaults apply (30-minute window, 72-hour hard ceiling).
 */
describe('resolveSleepRequirement past the node lifetime with recent agent work', () => {
  const env = { NODE_ABSOLUTE_MAX_LIFETIME_MS: String(LIFETIME) } as never;
  const workspace = { id: 'ws-1', projectId: 'project-1' };
  const resolve = (ageMs: number, requestedByPerson = false) =>
    resolveSleepRequirement(env, node(ageMs), NOW, { requestedByPerson, workspace });

  it('keeps normal sleep rules while the agent worked within the window', async () => {
    lastWorkAtMock.mockResolvedValue(NOW.getTime() - 5 * 60 * 1000);
    await expect(resolve(LIFETIME + 31 * 60 * 1000)).resolves.toBe('normal');
    await expect(resolve(LIFETIME + 1)).resolves.toBe('normal');
    expect(lastWorkAtMock).toHaveBeenCalledWith(env, 'project-1', 'ws-1');
  });

  it('applies the lifetime to a quiet agent, a failed read, and past the hard ceiling', async () => {
    lastWorkAtMock.mockResolvedValue(NOW.getTime() - 2 * HOUR);
    await expect(resolve(LIFETIME + 31 * 60 * 1000)).resolves.toBe('required');
    lastWorkAtMock.mockResolvedValue(undefined);
    await expect(resolve(LIFETIME + 1)).resolves.toBe('deadline');
    lastWorkAtMock.mockResolvedValue(NOW.getTime() - 60 * 1000);
    await expect(resolve(73 * HOUR)).resolves.toBe('required');
  });

  it("never softens a person's Sleep", async () => {
    lastWorkAtMock.mockResolvedValue(NOW.getTime());
    await expect(resolve(HOUR, true)).resolves.toBe('required');
  });
});

describe('classifyRequiredSleepTurn', () => {
  it('blocks only while a turn is running', () => {
    expect(classifyRequiredSleepTurn({ activity: 'prompting' })).toMatchObject({ idle: false });
  });

  it('does not count the cancelled agent restarting (recovering) as a turn', () => {
    expect(classifyRequiredSleepTurn({ activity: 'recovering' })).toMatchObject({ idle: true });
  });

  it('ignores a harness lease, the idle interval and an unknown state', () => {
    expect(
      classifyRequiredSleepTurn({
        activity: 'idle',
        activityAt: NOW.getTime(),
        runtimeWorkState: 'active',
        runtimeWorkUpdatedAt: NOW.getTime(),
        runtimeWorkProgressAt: NOW.getTime(),
      })
    ).toMatchObject({ idle: true });
    expect(classifyRequiredSleepTurn(null)).toMatchObject({ idle: true });
  });
});

describe('sleepStateChanged', () => {
  const idle = { activity: 'idle', activityAt: 1, workAt: 1 };

  it('aborts a required sleep when the VM reports a new turn start, even one already over', () => {
    expect(
      sleepStateChanged(
        { ...idle, reportedPromptStartedAt: 10 },
        { ...idle, reportedPromptStartedAt: 20 },
        'required'
      )
    ).toBe(true);
    expect(
      sleepStateChanged(
        { ...idle, reportedPromptStartedAt: 10 },
        { ...idle, activity: 'recovering', reportedPromptStartedAt: 10 },
        'required'
      )
    ).toBe(false);
  });

  it('is not aborted by a running turn read alone; the required gate refuses that', () => {
    expect(
      sleepStateChanged(idle, { ...idle, runtimeWorkState: 'inactive', workAt: 2 }, 'required')
    ).toBe(false);
    // A new prompt turn is refused by the required gate itself (classifyRequiredSleepTurn).
    expect(sleepStateChanged(idle, { ...idle, activity: 'prompting' }, 'required')).toBe(false);
    expect(sleepStateChanged(idle, { ...idle, activity: 'recovering' }, 'required')).toBe(false);
  });

  it('keeps the work-clock comparison for normal and deadline sleeps', () => {
    expect(sleepStateChanged(idle, { ...idle, workAt: 2 }, 'normal')).toBe(true);
    expect(sleepStateChanged(idle, { ...idle, workAt: 2 }, 'deadline')).toBe(true);
    expect(sleepStateChanged(idle, { ...idle }, 'normal')).toBe(false);
  });
});

describe('isPersonRequiredSleepEpisode', () => {
  const episode = '2026-11-03T11:00:00.000Z';

  it('is required while the marked episode lasts', () => {
    expect(
      isPersonRequiredSleepEpisode({
        sleepEpisodeStartedAt: episode,
        sleepRequiredEpisodeStartedAt: episode,
      })
    ).toBe(true);
  });

  it.each([
    ['the episode ended', { sleepEpisodeStartedAt: null, sleepRequiredEpisodeStartedAt: episode }],
    [
      'a new episode started',
      { sleepEpisodeStartedAt: '2026-11-03T11:30:00.000Z', sleepRequiredEpisodeStartedAt: episode },
    ],
    ['no person asked', { sleepEpisodeStartedAt: episode, sleepRequiredEpisodeStartedAt: null }],
    ['there is no row', null],
  ])('is not required when %s', (_label, row) => {
    expect(isPersonRequiredSleepEpisode(row)).toBe(false);
  });
});
