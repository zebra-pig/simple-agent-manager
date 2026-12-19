import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

/**
 * Stalled-task watch (`scheduled/stalled-task-watch.ts`): a sleeping task-mode task that stopped
 * without finishing and without registering a wait is woken with a continue prompt, then reported
 * to its owner in the inbox once the wakes are used up.
 */
export const STALL_WATCH_DEFAULTS = {
  quietMinutes: 30,
  maxWakes: 2,
  batchSize: 10,
  lookbackHours: 48,
} as const;

export const STALL_WATCH_SETTING_NAMES = {
  quietMinutes: 'stallWatch.quietMinutes',
  maxWakes: 'stallWatch.maxWakes',
  batchSize: 'stallWatch.batchSize',
  lookbackHours: 'stallWatch.lookbackHours',
} as const;

export type StallWatchSettingName =
  (typeof STALL_WATCH_SETTING_NAMES)[keyof typeof STALL_WATCH_SETTING_NAMES];

const details: Record<
  keyof typeof STALL_WATCH_DEFAULTS,
  { min: number; max: number; description: string }
> = {
  quietMinutes: {
    min: 0,
    max: 1_440,
    description:
      'Minutes without any chat activity after which a sleeping, unfinished task that is not waiting on anything counts as stopped and is woken. 0 turns the watch off.',
  },
  maxWakes: {
    min: 0,
    max: 10,
    description:
      'Times SAM wakes a stopped task with a continue prompt before it files one inbox item for the owner instead.',
  },
  batchSize: {
    min: 1,
    max: 50,
    description: 'Stopped tasks one five-minute sweep wakes or reports at most.',
  },
  lookbackHours: {
    min: 1,
    max: 336,
    description: 'How long after it went to sleep a task is still checked by the watch.',
  },
};

export const STALL_WATCH_SETTINGS: readonly AdminSettingDefinition[] = (
  Object.keys(STALL_WATCH_DEFAULTS) as Array<keyof typeof STALL_WATCH_DEFAULTS>
).map((key) =>
  integerDefinition(
    STALL_WATCH_SETTING_NAMES[key],
    STALL_WATCH_DEFAULTS[key],
    'Operations',
    details[key].description,
    { min: details[key].min, max: details[key].max }
  )
);
