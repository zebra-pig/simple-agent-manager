import { describe, expect, it } from 'vitest';

import { diagnostic } from '../../src/operational-projections';

describe('operational diagnostic', () => {
  it.each([
    ['agent_prompt_failed', 'agent_request_failed'],
    ['provider_overloaded', 'provider_overloaded'],
    ['network_error', 'runtime_connection'],
    ['agent_crash', 'agent_crash'],
    ['agent_prompt_deadline_exceeded', 'prompt_timeout'],
    ['model_unavailable', 'model_unavailable'],
    ['model_provider_credential_rejected', 'agent_credential'],
    ['provider_limit_reached', 'provider_limit'],
  ])('maps SAM code %s to category %s and echoes the code', (code, category) => {
    expect(diagnostic(code, 'TASK_ERROR')).toEqual({
      code: 'TASK_ERROR',
      category,
      reasonCode: code,
      detail: 'Details withheld; inspect the authorized SAM UI',
    });
  });

  it('recognises SAM prompt timeout sentences without echoing them', () => {
    expect(diagnostic('Prompt timed out after 2h0m0s', 'TASK_ERROR')).toMatchObject({
      category: 'prompt_timeout',
      reasonCode: 'agent_prompt_timeout',
    });
  });

  it('never echoes free text as the reason code', () => {
    const result = diagnostic(
      'connection reset by https://evil.example/?token=sk-canary-1234567890',
      'TASK_ERROR'
    );
    expect(result).toMatchObject({ category: 'runtime_connection', reasonCode: null });
    expect(JSON.stringify(result)).not.toContain('evil.example');
  });

  it('does not treat inherited object keys as codes', () => {
    expect(diagnostic('constructor', 'TASK_ERROR')).toMatchObject({
      category: 'unspecified',
      reasonCode: null,
    });
  });

  it('returns null without a value', () => {
    expect(diagnostic(null, 'TASK_ERROR')).toBeNull();
  });
});
