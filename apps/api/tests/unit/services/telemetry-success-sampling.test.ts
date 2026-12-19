import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { log } from '../../../src/lib/logger';
import { recordAcpActivityCallbackMetric } from '../../../src/services/telemetry';

vi.mock('../../../src/lib/logger', () => ({ log: { info: vi.fn() } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('ACP activity success telemetry sampling', () => {
  it.each(['admitted', 'coalesced'] as const)('samples %s summaries at 1%', (outcome) => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const metric = {
      metric: 'acp_activity_callback' as const,
      outcome,
      projectId: 'p',
      sessionId: 's',
    };
    recordAcpActivityCallbackMetric(metric, {} as Env);
    expect(log.info).not.toHaveBeenCalled();
    random.mockReturnValue(0);
    recordAcpActivityCallbackMetric(metric, {} as Env);
    expect(log.info).toHaveBeenCalledExactlyOnceWith('acp_activity.telemetry', metric);
  });

  it.each(['rejected', 'healed'] as const)(
    'retains every %s summary outside the success sample',
    (outcome) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.99);
      const metric = {
        metric: 'acp_activity_callback' as const,
        outcome,
        projectId: 'p',
        sessionId: 's',
        reason: 'diagnostic',
      };
      recordAcpActivityCallbackMetric(metric, {} as Env);
      expect(log.info).toHaveBeenCalledExactlyOnceWith('acp_activity.telemetry', metric);
    }
  );
});
