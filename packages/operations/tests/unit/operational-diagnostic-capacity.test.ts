import { describe, expect, it } from 'vitest';

import { diagnostic } from '../../src/operational-projections';

/**
 * 2026-12-19: FilmKit tasks that failed for lack of node capacity showed only
 * TASK_ERROR "unspecified". Capacity failures now get their own category.
 */
describe('diagnostic capacity category', () => {
  it.each([
    'Workspace placement was refused 3 times in a row; node n-1 cannot admit this task: measured memory use above the host reserve leaves no room for this reservation',
    'Timed out waiting for VM capacity',
    'Timed out waiting for cloud capacity. The cloud provider kept refusing new machines: Infomaniak server s-1 failed to build: No valid host was found.',
    'Maximum 20 nodes allowed. Cannot auto-provision.',
    'Capacity pool node limit (3) reached and no node can fit the request.',
  ])('%s', (message) => {
    expect(diagnostic(message, 'TASK_ERROR')).toMatchObject({
      code: 'TASK_ERROR',
      category: 'capacity',
    });
  });

  it('keeps quota as provider_limit and boot failures as startup', () => {
    expect(diagnostic('Quota exceeded for cores', 'TASK_ERROR')?.category).toBe('provider_limit');
    expect(diagnostic('Node boot recovery exhausted: no heartbeat', 'TASK_ERROR')?.category).toBe(
      'startup'
    );
  });
});
