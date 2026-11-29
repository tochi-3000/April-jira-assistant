import { describe, expect, it } from 'vitest';
import { HealthCheckInputSchema, IssueKeySchema } from '../src/domain/schemas';
import { sanitizeLogContext } from '../src/config/logger';

describe('Phase 0 input validation', () => {
  it('accepts valid Jira issue keys', () => {
    expect(IssueKeySchema.parse('DEAL-42')).toBe('DEAL-42');
    expect(IssueKeySchema.parse('  ENG_2-109  ')).toBe('ENG_2-109');
  });

  it('rejects injection attempts and malformed Jira issue keys', () => {
    const invalidInputs = [
      '',
      'deal-12',
      'DEAL-12; DROP TABLE rfp_runs;',
      'DEAL-12/../../admin',
      '123-45',
      'VERYVERYLONGPROJECTKEYNAME-1'
    ];

    for (const candidate of invalidInputs) {
      expect(() => IssueKeySchema.parse(candidate)).toThrow();
    }
  });

  it('validates HealthCheckInputSchema payloads strictly', () => {
    expect(HealthCheckInputSchema.parse({ issueKey: 'DEAL-1' })).toEqual({
      issueKey: 'DEAL-1'
    });
    expect(() => HealthCheckInputSchema.parse({ issueKey: 'bad' })).toThrow();
    expect(() => HealthCheckInputSchema.parse({})).toThrow();
  });
});

describe('Structured logger truncation safeguard', () => {
  it('truncates oversized string values and preserves structured fields', () => {
    const huge = 'x'.repeat(1200);
    const result = sanitizeLogContext({
      issueKey: 'DEAL-7',
      rawPayload: huge,
      count: 3
    });

    expect(result.issueKey).toBe('DEAL-7');
    expect(result.count).toBe(3);
    expect(typeof result.rawPayload).toBe('string');
    expect((result.rawPayload as string).endsWith('...[truncated]')).toBe(true);
    expect((result.rawPayload as string).length).toBeLessThan(600);
  });

  it('serializes Error instances without throwing', () => {
    const result = sanitizeLogContext({
      err: new Error('Query failed')
    });

    expect(result.err).toEqual({
      name: 'Error',
      message: 'Query failed'
    });
  });
});
