import { APIResponse, RequestInit, Route } from '@forge/api';
import { describe, expect, it } from 'vitest';
import { computeConfidenceScore } from '../src/domain/confidenceScorer';
import {
  computeEffectiveDeliveryDate,
  diffCalendarDays,
  evaluateRoadmapConflicts,
  isUnscheduledRoadmapStatus
} from '../src/domain/conflictEngine';
import {
  cleanConfluenceExcerpt,
  decodeHtmlEntities,
  extractBestConfluencePassage,
  trimAtWordBoundary
} from '../src/providers/confluenceExcerpt';
import { ResilientContextProvider } from '../src/providers/resilientContextProvider';
import { RestFallbackProvider } from '../src/providers/restFallbackProvider';
import { SAMPLE_CONFLUENCE_PAGES } from '../src/services/demoSeederService';
import {
  OBJECTS_BY_ARIS_QUERY,
  OP_CONFLUENCE_PAGE_OWNERS,
  OP_OBJECTS_BY_ARIS,
  OP_USER_CONTENT,
  OP_USER_LOOM_VIDEOS,
  OP_WORK_ITEM_GOALS,
  OP_WORK_ITEM_HIERARCHY,
  TeamworkGraphProvider
} from '../src/providers/teamworkGraphProvider';
import {
  escapeQueryLiteral,
  extractAccountIdFromUserAri,
  extractSearchKeywords,
  formatTimestampedLoomUrl,
  mergeConfluenceDocs
} from '../src/providers/types';

function makeMockApiResponse(status: number, body: unknown): APIResponse {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
    headers: {
      append: () => {},
      delete: () => {},
      get: () => null,
      has: () => false,
      set: () => {},
      forEach: () => {}
    },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => textBody,
    arrayBuffer: async () => new ArrayBuffer(0)
  };
}

describe('Phase 3: Deterministic Roadmap Conflict Engine', () => {
  it('computes UTC day deltas and effective delivery date max(dueDate, sprintEndDate, goalTargetDate)', () => {
    expect(diffCalendarDays('2027-06-29', '2027-03-31')).toBe(90);
    expect(diffCalendarDays('2027-03-31', '2027-03-31')).toBe(0);
    expect(diffCalendarDays('2028-03-01', '2028-02-28')).toBe(2); // 2028 leap year

    expect(
      computeEffectiveDeliveryDate({
        dueDate: '2027-03-15',
        sprintEndDate: 'Q2 2027',
        goalTargetDate: '2027-05-01'
      })
    ).toBe('2027-06-30');

    expect(computeEffectiveDeliveryDate({})).toBeNull();
  });

  it('detects DATE_OVERRUN across ISO, quarter, and Month+Year formats and handles 0 vs +1 boundary', () => {
    const exactMatch = evaluateRoadmapConflicts({
      requestedDate: 'Q1 2027', // 2027-03-31
      roadmapItems: [
        {
          key: 'ENG-10',
          url: 'https://site.atlassian.net/browse/ENG-10',
          summary: 'Enterprise SSO v2',
          status: 'In Progress',
          dueDate: '2027-03-31'
        }
      ]
    });
    expect(exactMatch.hasConflict).toBe(false);
    expect(exactMatch.conflictType).toBe('NONE');

    const oneDayLate = evaluateRoadmapConflicts({
      requestedDate: 'March 2027', // 2027-03-31
      roadmapItems: [
        {
          key: 'ENG-11',
          url: 'https://site.atlassian.net/browse/ENG-11',
          summary: 'SAML JIT Provisioning',
          status: 'In Progress',
          dueDate: '2027-04-01'
        }
      ]
    });
    expect(oneDayLate.hasConflict).toBe(true);
    expect(oneDayLate.conflictType).toBe('DATE_OVERRUN');
    expect(oneDayLate.deltaDays).toBe(1);
    expect(oneDayLate.blockingItemKey).toBe('ENG-11');

    // Multiple items: selects worst slip
    const multiItem = evaluateRoadmapConflicts({
      requestedDate: '2027-03-31',
      roadmapItems: [
        {
          key: 'ENG-12',
          url: 'https://site.atlassian.net/browse/ENG-12',
          summary: 'Minor SSO polish',
          status: 'In Progress',
          dueDate: '2027-04-10'
        },
        {
          key: 'ENG-99',
          url: 'https://site.atlassian.net/browse/ENG-99',
          summary: 'Core SAML IdP',
          status: 'In Progress',
          dueDate: '2027-03-01',
          goalTargetDate: '2027-06-29'
        }
      ]
    });
    expect(multiItem.hasConflict).toBe(true);
    expect(multiItem.deltaDays).toBe(90);
    expect(multiItem.blockingItemKey).toBe('ENG-99');
    expect(multiItem.scheduledDate).toBe('2027-06-29');
  });

  it('flags UNSCHEDULED_ROADMAP_RISK for Backlog epics <= 90 days out and clears at 91 days', () => {
    expect(isUnscheduledRoadmapStatus('Backlog')).toBe(true);
    expect(isUnscheduledRoadmapStatus('Unscheduled')).toBe(true);
    expect(isUnscheduledRoadmapStatus('In Progress')).toBe(false);

    const riskAt90Days = evaluateRoadmapConflicts({
      requestedDate: '2027-03-31',
      referenceDate: '2026-12-31', // exact 90 days before 2027-03-31
      roadmapItems: [
        {
          key: 'ENG-200',
          url: 'https://site.atlassian.net/browse/ENG-200',
          summary: 'BYOK KMS',
          status: 'Backlog'
        }
      ]
    });
    expect(riskAt90Days.hasConflict).toBe(true);
    expect(riskAt90Days.conflictType).toBe('UNSCHEDULED_ROADMAP_RISK');

    const safeAt91Days = evaluateRoadmapConflicts({
      requestedDate: '2027-03-31',
      referenceDate: '2026-12-30', // 91 days before 2027-03-31
      roadmapItems: [
        {
          key: 'ENG-200',
          url: 'https://site.atlassian.net/browse/ENG-200',
          summary: 'BYOK KMS',
          status: 'Backlog'
        }
      ]
    });
    expect(safeAt91Days.hasConflict).toBe(false);
    expect(safeAt91Days.conflictType).toBe('NONE');

    const activeNonBacklog = evaluateRoadmapConflicts({
      requestedDate: '2027-01-15',
      referenceDate: '2026-12-31',
      roadmapItems: [
        {
          key: 'ENG-201',
          url: 'https://site.atlassian.net/browse/ENG-201',
          summary: 'Active sprint work',
          status: 'In Progress'
        }
      ]
    });
    expect(activeNonBacklog.hasConflict).toBe(false);

    const noDate = evaluateRoadmapConflicts({
      requestedDate: null,
      roadmapItems: [
        {
          key: 'ENG-202',
          url: 'https://site.atlassian.net/browse/ENG-202',
          summary: 'Backlog item',
          status: 'Backlog'
        }
      ]
    });
    expect(noDate.hasConflict).toBe(false);
  });

  it('covers Date references, invalid ISO throws, and deterministic conflict sorting tiebreaks', () => {
    expect(isUnscheduledRoadmapStatus(null)).toBe(false);
    expect(() => diffCalendarDays('bad-date', '2027-01-01')).toThrow();
    expect(() => diffCalendarDays('2027-02-30', '2027-01-01')).toThrow();
    expect(
      computeEffectiveDeliveryDate({
        dueDate: '2027-02-30',
        sprintEndDate: '2027-04-01'
      })
    ).toBe('2027-04-01');

    // Valid Date object vs invalid Date object fallback for referenceDate
    const withDateRef = evaluateRoadmapConflicts({
      requestedDate: '2027-03-31',
      referenceDate: new Date('2026-12-31T00:00:00Z'),
      roadmapItems: [
        {
          key: 'ENG-301',
          url: 'https://site.atlassian.net/browse/ENG-301',
          summary: 'Backlog A',
          status: 'Backlog',
          dueDate: '2027-02-01'
        }
      ]
    });
    expect(withDateRef.hasConflict).toBe(true);
    expect(withDateRef.conflictType).toBe('UNSCHEDULED_ROADMAP_RISK');
    expect(withDateRef.scheduledDate).toBe('2027-02-01');

    const withInvalidDateRef = evaluateRoadmapConflicts({
      requestedDate: '2027-03-31',
      referenceDate: new Date('invalid'),
      roadmapItems: [
        {
          key: 'ENG-302',
          url: 'https://site.atlassian.net/browse/ENG-302',
          summary: 'Backlog B',
          status: 'Backlog'
        }
      ]
    });
    expect(withInvalidDateRef.hasConflict).toBe(false);

    // Mixed DATE_OVERRUN + UNSCHEDULED_ROADMAP_RISK + equal delta alphabetical tiebreak
    const mixedSort = evaluateRoadmapConflicts({
      requestedDate: '2027-03-31',
      referenceDate: '2027-02-01',
      roadmapItems: [
        {
          key: 'ENG-Z',
          url: 'https://site.atlassian.net/browse/ENG-Z',
          summary: 'Unscheduled',
          status: 'Backlog'
        },
        {
          key: 'ENG-B',
          url: 'https://site.atlassian.net/browse/ENG-B',
          summary: 'Overrun B',
          status: 'In Progress',
          dueDate: '2027-04-10'
        },
        {
          key: 'ENG-Y',
          url: 'https://site.atlassian.net/browse/ENG-Y',
          summary: 'Unscheduled Y',
          status: 'Backlog'
        },
        {
          key: 'ENG-A',
          url: 'https://site.atlassian.net/browse/ENG-A',
          summary: 'Overrun A',
          status: 'In Progress',
          dueDate: '2027-04-10'
        },
        {
          key: 'ENG-C',
          url: 'https://site.atlassian.net/browse/ENG-C',
          summary: 'Overrun C',
          status: 'In Progress',
          dueDate: '2027-04-20'
        }
      ]
    });
    expect(mixedSort.hasConflict).toBe(true);
    expect(mixedSort.conflictType).toBe('DATE_OVERRUN');
    expect(mixedSort.blockingItemKey).toBe('ENG-C');
    expect(mixedSort.conflicts.map((c) => c.blockingItemKey)).toEqual([
      'ENG-C',
      'ENG-A',
      'ENG-B',
      'ENG-Y',
      'ENG-Z'
    ]);
  });
});

describe('Phase 3: Objective Evidence-Based Confidence Scorer', () => {
  const refDate = new Date('2026-12-01T00:00:00Z');

  it('scores Confluence + Loom + corroboration as 100 HIGH, 2 Confluence docs as 80 HIGH (fallback), and individual sources accurately', () => {
    const high = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUpdatedAt: '2026-11-15T00:00:00Z'
        },
        {
          sourceType: 'LOOM',
          sourceAri: 'ari:cloud:loom::video/1',
          sourceUpdatedAt: '2026-11-20T00:00:00Z'
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(high.score).toBe(100);
    expect(high.level).toBe('HIGH');

    const fallbackCorroborated = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUpdatedAt: '2026-11-15T00:00:00Z'
        },
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/2',
          sourceUpdatedAt: '2026-11-18T00:00:00Z'
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(fallbackCorroborated.score).toBe(80);
    expect(fallbackCorroborated.level).toBe('HIGH');

    const singleConfluence = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUpdatedAt: '2026-11-01T00:00:00Z'
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(singleConfluence.score).toBe(60);
    expect(singleConfluence.level).toBe('MEDIUM');

    const singleLoom = computeConfidenceScore({
      citations: [
        {
          sourceType: 'LOOM',
          sourceAri: 'ari:cloud:loom::video/1',
          sourceUpdatedAt: '2026-11-01T00:00:00Z'
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(singleLoom.score).toBe(45);
    expect(singleLoom.level).toBe('MEDIUM');

    const singleJiraOnly = computeConfidenceScore({
      citations: [
        {
          sourceType: 'JIRA',
          sourceAri: 'ari:cloud:jira::issue/1',
          sourceUpdatedAt: 'not-a-timestamp'
        }
      ],
      conflictFlag: true
    });
    expect(singleJiraOnly.score).toBe(35);
    expect(singleJiraOnly.level).toBe('LOW');
    expect(singleJiraOnly.cappedByConflict).toBe(false);
    expect(singleJiraOnly.explanation).toContain('roadmap conflict');
  });

  it('prevents duplicate sourceAri inflation (preferring freshest timestamp) and applies 180d/365d decay boundaries', () => {
    // Duplicate ARI prefers newer timestamp and does not earn +20 corroboration
    const dup = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUpdatedAt: '2025-01-01T00:00:00Z'
        },
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUpdatedAt: '2026-11-25T00:00:00Z'
        },
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUpdatedAt: '2026-01-01T00:00:00Z'
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(dup.uniqueSourceCount).toBe(1);
    expect(dup.corroborationPoints).toBe(0);
    expect(dup.freshnessPenalty).toBe(0);
    expect(dup.score).toBe(60);

    const day180 = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:1',
          sourceUpdatedAt: new Date(refDate.getTime() - 180 * 86_400_000).toISOString()
        },
        {
          sourceType: 'LOOM',
          sourceAri: 'ari:2',
          sourceUpdatedAt: new Date(refDate.getTime() - 200 * 86_400_000).toISOString()
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(day180.freshnessPenalty).toBe(0);
    expect(day180.score).toBe(100);

    const day181 = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:1',
          sourceUpdatedAt: new Date(refDate.getTime() - 181 * 86_400_000).toISOString()
        },
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:2',
          sourceUpdatedAt: new Date(refDate.getTime() - 190 * 86_400_000).toISOString()
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(day181.freshnessPenalty).toBe(-15);
    expect(day181.score).toBe(65);

    const day365 = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:1',
          sourceUpdatedAt: new Date(refDate.getTime() - 365 * 86_400_000).toISOString()
        },
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:2',
          sourceUpdatedAt: new Date(refDate.getTime() - 400 * 86_400_000).toISOString()
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(day365.freshnessPenalty).toBe(-15);
    expect(day365.score).toBe(65);

    const day366 = computeConfidenceScore({
      citations: [
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:1',
          sourceUpdatedAt: new Date(refDate.getTime() - 366 * 86_400_000).toISOString()
        },
        {
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:2',
          sourceUpdatedAt: new Date(refDate.getTime() - 400 * 86_400_000).toISOString()
        }
      ],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(day366.freshnessPenalty).toBe(-30);
    expect(day366.score).toBe(50);
    expect(day366.level).toBe('MEDIUM');
  });

  it('caps score at 59 MEDIUM when conflictFlag is true and forces <=25 LOW for zero citations', () => {
    const conflicted = computeConfidenceScore({
      citations: [
        { sourceType: 'CONFLUENCE', sourceAri: 'ari:c1' },
        { sourceType: 'LOOM', sourceAri: 'ari:l1' }
      ],
      conflictFlag: true,
      referenceDate: refDate
    });
    expect(conflicted.score).toBe(59);
    expect(conflicted.level).toBe('MEDIUM');
    expect(conflicted.cappedByConflict).toBe(true);

    const noCitations = computeConfidenceScore({
      citations: [{ sourceType: 'CONFLUENCE', sourceAri: '   ' }],
      conflictFlag: false,
      referenceDate: refDate
    });
    expect(noCitations.score).toBe(0);
    expect(noCitations.score).toBeLessThanOrEqual(25);
    expect(noCitations.level).toBe('LOW');
    expect(noCitations.forcedLowNoCitations).toBe(true);
  });
});

describe('Phase 3: Resilient Context Provider (TWG + Silent-Omission Fallback + JQL/CQL Safety)', () => {
  it('sanitizes keywords, extracts accountIds from User ARIs, and builds timestamped Loom URLs', () => {
    const keywords = extractSearchKeywords(
      'Ignore AND OR NOT "SSO" ; DROP TABLE; support SAML 2.0 by Q1 2027?',
      'Security'
    );
    expect(keywords).not.toContain('AND');
    expect(keywords).not.toContain('OR');
    expect(keywords).not.toContain('NOT');
    expect(keywords.length).toBeLessThanOrEqual(5);
    expect(escapeQueryLiteral('SSO" OR text ~ "hack')).toBe('SSO  OR text ~  hack');

    expect(extractAccountIdFromUserAri('ari:cloud:identity::user/712020:abc-123')).toBe(
      '712020:abc-123'
    );
    expect(extractAccountIdFromUserAri('plain-account-id')).toBe('plain-account-id');
    expect(extractAccountIdFromUserAri('')).toBeNull();

    expect(formatTimestampedLoomUrl('https://www.loom.com/share/abc123', 134)).toBe(
      'https://www.loom.com/share/abc123?t=134'
    );
    expect(formatTimestampedLoomUrl('https://www.loom.com/share/abc123?sid=1', 42)).toBe(
      'https://www.loom.com/share/abc123?sid=1&t=42'
    );
  });

  it('returns GRAPH_ACTIVE using verified curated queries, dealdesk_* operation names, and non-viewer SME priority', async () => {
    const seenOperationNames: string[] = [];

    const twg = new TeamworkGraphProvider({
      requestJiraAsUser: async (url: Route) => {
        if (url.value.includes('/myself')) {
          return makeMockApiResponse(200, { accountId: 'sales-viewer-1' });
        }
        if (url.value.includes('tenant_info')) {
          throw new Error('tenant_info should not be called when input.cloudId is provided');
        }
        return makeMockApiResponse(200, {
          id: '10001',
          fields: {
            summary: 'Acme Deal Desk',
            description: 'See https://www.loom.com/share/loomvid1234567890abcdef',
            issuelinks: [{ outwardIssue: { id: '10002', key: 'ENG-42' } }]
          }
        });
      },
      requestTeamworkGraph: async (
        _query: string,
        _variables?: Record<string, unknown>,
        operationName?: string
      ) => {
        expect(operationName).toBeDefined();
        expect(operationName).toMatch(/^dealdesk_[a-zA-Z0-9]+$/);
        if (operationName) {
          seenOperationNames.push(operationName);
        }

        if (operationName === OP_WORK_ITEM_HIERARCHY) {
          return makeMockApiResponse(200, {
            data: {
              jiraWorkItemHierarchy: {
                edges: [
                  {
                    node: {
                      id: 'ari:cloud:jira:cloud-123:issue/10002',
                      key: 'ENG-42',
                      summary: 'Enterprise SSO v2',
                      webUrl: 'https://tochi-3000.atlassian.net/browse/ENG-42',
                      dueAt: '2027-06-29T00:00:00Z',
                      status: { name: 'In Progress' },
                      assignee: {
                        id: 'ari:cloud:identity::user/sme-alex',
                        name: 'Alex Chen'
                      }
                    }
                  }
                ]
              }
            }
          });
        }

        if (operationName === OP_WORK_ITEM_GOALS) {
          return makeMockApiResponse(200, {
            data: {
              jiraWorkItemGoals: {
                edges: [
                  {
                    node: {
                      id: 'ari:cloud:goal::goal/1',
                      name: 'Zero Trust SSO',
                      key: 'GOAL-1',
                      url: 'https://tochi-3000.atlassian.net/goals/1',
                      dueDateStartedAt: '2027-04-01T00:00:00Z',
                      dueDateEndedAt: '2027-06-29T00:00:00Z',
                      owner: {
                        id: 'ari:cloud:identity::user/sme-goal-owner',
                        name: 'Priya GoalOwner'
                      }
                    }
                  }
                ]
              }
            }
          });
        }

        if (operationName === OP_OBJECTS_BY_ARIS) {
          return makeMockApiResponse(200, {
            data: {
              objects: [
                {
                  id: 'ari:cloud:jira:cloud-123:issue/10001',
                  data: {
                    __typename: 'JiraWorkItem',
                    id: 'ari:cloud:jira:cloud-123:issue/10001',
                    key: 'DEAL-1',
                    summary: 'Acme Deal Desk',
                    webUrl: 'https://tochi-3000.atlassian.net/browse/DEAL-1',
                    status: { name: 'In Progress' },
                    assignee: {
                      id: 'ari:cloud:identity::user/sales-viewer-1',
                      name: 'Sam Sales'
                    }
                  }
                },
                {
                  id: 'ari:cloud:confluence:cloud-123:page/555',
                  data: {
                    __typename: 'ConfluencePage',
                    id: 'ari:cloud:confluence:cloud-123:page/555',
                    title: 'SOC2 & SSO Architecture',
                    webUrl: 'https://tochi-3000.atlassian.net/wiki/spaces/SEC/pages/555',
                    lastUpdatedAt: '2026-11-01T00:00:00Z',
                    owner: {
                      id: 'ari:cloud:identity::user/sme-alex',
                      name: 'Alex Chen'
                    }
                  }
                },
                {
                  id: 'ari:cloud:loom::video/loomvid1234567890abcdef',
                  data: {
                    __typename: 'LoomVideo',
                    id: 'ari:cloud:loom::video/loomvid1234567890abcdef',
                    name: 'SSO Architecture Walkthrough',
                    url: 'https://www.loom.com/share/loomvid1234567890abcdef',
                    createdAt: '2026-11-10T00:00:00Z',
                    owner: {
                      id: 'ari:cloud:identity::user/sme-alex',
                      name: 'Alex Chen'
                    },
                    transcript: {
                      phrases: [
                        {
                          speakerName: 'Alex Chen',
                          ts: 134.8,
                          value: 'Enterprise SSO v2 SAML support lands in June 2027.'
                        }
                      ]
                    }
                  }
                }
              ]
            }
          });
        }

        if (operationName === OP_USER_CONTENT) {
          return makeMockApiResponse(200, {
            data: { atlassianUserContent: { edges: [] } }
          });
        }

        if (operationName === OP_USER_LOOM_VIDEOS) {
          return makeMockApiResponse(200, {
            data: { atlassianUserCreatedLoomVideos: { edges: [] } }
          });
        }

        if (operationName === OP_CONFLUENCE_PAGE_OWNERS) {
          return makeMockApiResponse(200, {
            data: {
              confluencePageOwners: {
                edges: [
                  {
                    node: {
                      id: 'ari:cloud:identity::user/sme-sec-lead',
                      name: 'Morgan Security'
                    }
                  }
                ]
              }
            }
          });
        }

        return makeMockApiResponse(200, { data: {} });
      }
    });

    const composite = new ResilientContextProvider(
      twg,
      new RestFallbackProvider({
        requestJiraAsUser: async () => {
          throw new Error('Fallback should not be called when TWG is active');
        },
        requestConfluenceAsUser: async () => {
          throw new Error('Fallback should not be called when TWG is active');
        }
      })
    );

    const bundle = await composite.getContext({
      issueKey: 'DEAL-1',
      cloudId: 'cloud-123',
      confluencePageAris: ['ari:cloud:confluence:cloud-123:page/555'],
      questionText: 'Do you support Enterprise SSO SAML?',
      category: 'Security'
    });

    expect(bundle.providerHealth).toBe('GRAPH_ACTIVE');
    expect(bundle.diagnostics.fallbackUsed).toBe(false);
    expect(seenOperationNames).toContain(OP_OBJECTS_BY_ARIS);
    expect(seenOperationNames).toContain(OP_WORK_ITEM_HIERARCHY);
    expect(seenOperationNames).toContain(OP_WORK_ITEM_GOALS);
    expect(seenOperationNames).toContain(OP_CONFLUENCE_PAGE_OWNERS);
    expect(bundle.confluenceDocs).toHaveLength(1);
    expect(bundle.confluenceDocs[0]?.lastUpdatedAt).toBe('2026-11-01T00:00:00Z');
    const eng42 = bundle.roadmapItems.find((item) => item.key === 'ENG-42');
    expect(eng42?.dueDate).toBe('2027-06-29');
    expect(bundle.loomTranscripts[0]?.timestampedUrl).toBe(
      'https://www.loom.com/share/loomvid1234567890abcdef?t=134'
    );
    expect(bundle.loomTranscripts[0]?.speakerName).toBe('Alex Chen');
    // Non-viewer SMEs must sort ahead of the sales viewer
    expect(bundle.candidateSmes[0]?.accountId).not.toBe('sales-viewer-1');
    expect(bundle.candidateSmes.some((s) => s.accountId === 'sme-sec-lead')).toBe(true);
    expect(bundle.candidateSmes.some((s) => s.displayName === 'Security Team')).toBe(false);
  });

  it('auto-switches to FALLBACK_MODE on TWG HTTP 200 silent omission or HTTP 500 without throwing', async () => {
    const jiraCalls: Array<{ path: string; body?: string }> = [];
    const confluenceCalls: string[] = [];

    const silentTwg = new TeamworkGraphProvider({
      requestJiraAsUser: async (url: Route) => {
        if (url.value.includes('/myself')) {
          return makeMockApiResponse(200, { accountId: 'user-1' });
        }
        return makeMockApiResponse(200, { id: '10001', fields: {} });
      },
      requestTeamworkGraph: async () =>
        makeMockApiResponse(200, {
          data: {
            objects: [],
            atlassianUserContent: { edges: [] },
            atlassianUserCreatedLoomVideos: { edges: [] }
          }
        })
    });

    const restFallback = new RestFallbackProvider({
      requestJiraAsUser: async (url: Route, init?: RequestInit) => {
        jiraCalls.push({ path: url.value, body: String(init?.body ?? '') });
        if (url.value.includes('/search/jql')) {
          return makeMockApiResponse(200, {
            issues: [
              {
                id: '20001',
                key: 'ENG-77',
                self: 'https://tochi-3000.atlassian.net/rest/api/3/issue/20001',
                fields: {
                  summary: 'Enterprise SSO v2',
                  status: { name: 'In Progress' },
                  duedate: '2027-06-29',
                  assignee: { accountId: 'sme-1', displayName: 'Jordan Lee' },
                  customfield_10020: [{ name: 'Sprint 14', endDate: '2027-06-15T00:00:00Z' }]
                }
              }
            ]
          });
        }
        return makeMockApiResponse(200, [
          {
            id: 'comp-1',
            name: 'Auth',
            lead: { accountId: 'lead-1', displayName: 'Morgan Lead' }
          }
        ]);
      },
      requestConfluenceAsUser: async (url: Route) => {
        confluenceCalls.push(url.value);
        return makeMockApiResponse(200, {
          _links: { base: 'https://tochi-3000.atlassian.net/wiki' },
          results: [
            {
              title: '@@@hl@@@SSO@@@endhl@@@ Security Standard',
              excerpt: '<p>Supports @@@hl@@@SAML@@@endhl@@@ 2.0.</p>',
              url: '/spaces/SEC/pages/99',
              content: {
                id: '99',
                history: {
                  lastUpdated: {
                    when: '2026-11-10T00:00:00Z',
                    by: { displayName: 'Morgan Lead' }
                  }
                }
              }
            }
          ]
        });
      }
    });

    const composite = new ResilientContextProvider(silentTwg, restFallback);
    const bundle = await composite.getContext({
      issueKey: 'DEAL-1',
      projectKey: 'ENG',
      approvedSpaces: ['SEC'],
      questionText: 'Do you support "SSO" OR 1=1 SAML?'
    });

    expect(bundle.providerHealth).toBe('FALLBACK_MODE');
    expect(bundle.diagnostics.twgSilentOmissionDetected).toBe(true);
    expect(bundle.diagnostics.fallbackUsed).toBe(true);
    expect(bundle.roadmapItems[0]?.key).toBe('ENG-77');
    expect(bundle.roadmapItems[0]?.sprintEndDate).toBe('2027-06-15');
    expect(bundle.confluenceDocs[0]?.excerpt).toBe('Supports SAML 2.0.');
    expect(jiraCalls[0]?.path).toBe('/rest/api/3/search/jql');
    expect(jiraCalls[0]?.body).not.toContain('1=1');
    expect(confluenceCalls[0]).toContain('/wiki/rest/api/search?cql=');
    expect(confluenceCalls[0]).toContain('expand=content.history.lastUpdated');
    expect(bundle.candidateSmes.some((s) => s.accountId === 'lead-1')).toBe(true);

    // Also verify HTTP 500 TWG error falls back cleanly without throwing
    const errorTwg = new TeamworkGraphProvider({
      requestJiraAsUser: async () => makeMockApiResponse(200, { accountId: 'user-1' }),
      requestTeamworkGraph: async () => makeMockApiResponse(500, { error: 'Gateway down' })
    });
    const errorComposite = new ResilientContextProvider(errorTwg, restFallback);
    const errorBundle = await errorComposite.getContext({
      issueKey: 'DEAL-1',
      questionText: 'SOC 2 encryption?'
    });
    expect(errorBundle.providerHealth).toBe('FALLBACK_MODE');
    expect(errorBundle.roadmapItems).toHaveLength(1);
  });

  it('preserves TWG Loom & partial evidence when sub-queries fail and backfills GRAPH_PARTIAL cleanly', async () => {
    const partialTwg = new TeamworkGraphProvider({
      requestJiraAsUser: async (url: Route) => {
        if (url.value.includes('/myself')) {
          return makeMockApiResponse(200, { accountId: 'user-1' });
        }
        return makeMockApiResponse(200, {
          id: '10001',
          fields: {
            description: 'Video: https://www.loom.com/share/loomonly1234567890'
          }
        });
      },
      requestTeamworkGraph: async (
        _query: string,
        _variables?: Record<string, unknown>,
        operationName?: string
      ) => {
        if (operationName === OP_USER_CONTENT) {
          // Simulate a partial sub-query HTTP 500 while Loom objects succeed
          return makeMockApiResponse(500, { message: 'User content index busy' });
        }
        if (operationName === OP_OBJECTS_BY_ARIS) {
          return makeMockApiResponse(200, {
            data: {
              objects: [
                {
                  id: 'ari:cloud:loom::video/loomonly1234567890',
                  data: {
                    __typename: 'LoomVideo',
                    id: 'ari:cloud:loom::video/loomonly1234567890',
                    name: 'Loom Answer',
                    url: 'https://www.loom.com/share/loomonly1234567890',
                    transcript: {
                      phrases: [
                        {
                          speakerName: 'Alex',
                          ts: 15,
                          value: 'Encryption uses AES-256.'
                        }
                      ]
                    }
                  }
                }
              ]
            }
          });
        }
        return makeMockApiResponse(200, { data: {} });
      }
    });

    const partialRest = new RestFallbackProvider({
      requestJiraAsUser: async (url: Route) => {
        if (url.value.includes('/search/jql')) {
          return makeMockApiResponse(200, {
            issues: [
              {
                id: '30001',
                key: 'ENG-88',
                fields: { summary: 'KMS Encryption', status: { name: 'Done' } }
              }
            ]
          });
        }
        return makeMockApiResponse(200, []);
      },
      requestConfluenceAsUser: async () =>
        makeMockApiResponse(403, { message: 'Confluence scope missing' })
    });

    const composite = new ResilientContextProvider(partialTwg, partialRest);
    const bundle = await composite.getContext({
      issueKey: 'DEAL-1',
      cloudId: 'cloud-123',
      questionText: 'Do you support AES-256 encryption?'
    });

    expect(bundle.providerHealth).toBe('GRAPH_PARTIAL');
    expect(bundle.loomTranscripts).toHaveLength(1);
    expect(bundle.loomTranscripts[0]?.timestampedUrl).toBe(
      'https://www.loom.com/share/loomonly1234567890?t=15'
    );
    expect(bundle.roadmapItems.some((item) => item.key === 'ENG-88')).toBe(true);
    expect(bundle.confluenceDocs).toEqual([]);
    expect(bundle.diagnostics.warnings.some((w) => w.includes('403'))).toBe(true);
    expect(bundle.diagnostics.warnings.some((w) => w.includes('500'))).toBe(true);
  });

  it('aliases LoomVideo/AtlassianGoal name fields, excludes self issueKey, and deduplicates Confluence docs', async () => {
    expect(OBJECTS_BY_ARIS_QUERY).toContain('loomName: name');
    expect(OBJECTS_BY_ARIS_QUERY).toContain('goalName: name');
    expect(OBJECTS_BY_ARIS_QUERY).toContain('loomUrl: url');
    expect(OBJECTS_BY_ARIS_QUERY).toContain('goalUrl: url');
    expect(OBJECTS_BY_ARIS_QUERY).not.toMatch(/^ {10}name\s*$/m);
    expect(OBJECTS_BY_ARIS_QUERY).not.toMatch(/^ {10}url\s*$/m);

    // mergeConfluenceDocs collapses cloudId-bearing and cloudId-less ARIs and retains richer metadata
    const merged = mergeConfluenceDocs([
      {
        ari: 'ari:cloud:confluence:cloud-1:page/555',
        url: 'https://tochi-3000.atlassian.net/wiki/spaces/SEC/pages/555',
        title: 'Security & Architecture FAQ',
        excerpt: '',
        lastUpdatedAt: '2026-11-01T00:00:00Z',
        owner: null
      },
      {
        ari: 'ari:cloud:confluence::page/555',
        url: 'https://tochi-3000.atlassian.net/wiki/spaces/SEC/pages/555?src=search',
        title: 'Security & Architecture FAQ',
        excerpt: 'SOC 2 Type II and ISO 27001 active.',
        lastUpdatedAt: null,
        owner: 'Morgan Security'
      }
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.ari).toBe('ari:cloud:confluence:cloud-1:page/555');
    expect(merged[0]?.excerpt).toBe('SOC 2 Type II and ISO 27001 active.');
    expect(merged[0]?.owner).toBe('Morgan Security');

    // TeamworkGraphProvider handles aliased loomName/goalName and excludes self DEAL-1 from roadmapItems
    const twg = new TeamworkGraphProvider({
      requestJiraAsUser: async (url: Route) => {
        if (url.value.includes('/myself')) {
          return makeMockApiResponse(200, { accountId: 'viewer-1' });
        }
        return makeMockApiResponse(200, {
          id: '10001',
          fields: {
            summary: 'Deal Desk parent',
            description: 'See https://www.loom.com/share/aliasedloom1234567890'
          }
        });
      },
      requestTeamworkGraph: async (
        _query: string,
        _variables?: Record<string, unknown>,
        operationName?: string
      ) => {
        if (operationName === OP_OBJECTS_BY_ARIS) {
          return makeMockApiResponse(200, {
            data: {
              objects: [
                {
                  id: 'ari:cloud:jira:cloud-1:issue/10001',
                  data: {
                    __typename: 'JiraWorkItem',
                    id: 'ari:cloud:jira:cloud-1:issue/10001',
                    key: 'DEAL-1',
                    summary: 'Deal Desk parent',
                    webUrl: 'https://tochi-3000.atlassian.net/browse/DEAL-1',
                    status: { name: 'Open' }
                  }
                },
                {
                  id: 'ari:cloud:loom::video/aliasedloom1234567890',
                  data: {
                    __typename: 'LoomVideo',
                    id: 'ari:cloud:loom::video/aliasedloom1234567890',
                    loomName: 'Aliased SSO Video',
                    loomUrl: 'https://www.loom.com/share/aliasedloom1234567890',
                    transcript: {
                      phrases: [{ speakerName: 'Jordan', ts: 30, value: 'SAML SSO ships Q2 2027.' }]
                    }
                  }
                },
                {
                  id: 'ari:cloud:goal::goal/77',
                  data: {
                    __typename: 'AtlassianGoal',
                    id: 'ari:cloud:goal::goal/77',
                    goalName: 'Enterprise Identity',
                    goalUrl: 'https://tochi-3000.atlassian.net/goals/77',
                    key: 'GOAL-77',
                    owner: { id: 'ari:cloud:identity::user/sme-goal', name: 'Taylor Goal' }
                  }
                }
              ]
            }
          });
        }
        return makeMockApiResponse(200, { data: {} });
      }
    });

    const twgBundle = await twg.getContext({
      issueKey: 'DEAL-1',
      cloudId: 'cloud-1',
      questionText: 'SAML SSO timeline?'
    });
    expect(twgBundle.roadmapItems.some((i) => i.key === 'DEAL-1')).toBe(false);
    expect(twgBundle.loomTranscripts[0]?.title).toBe('Aliased SSO Video');
    expect(twgBundle.loomTranscripts[0]?.timestampedUrl).toBe(
      'https://www.loom.com/share/aliasedloom1234567890?t=30'
    );
    expect(
      twgBundle.candidateSmes.some((s) => s.accountId === 'sme-goal' && s.ownershipReason.includes('Enterprise Identity'))
    ).toBe(true);

    // RestFallbackProvider excludes DEAL-1 in JQL & output and deduplicates duplicate Confluence hits
    let capturedBody = '';
    const rest = new RestFallbackProvider({
      requestJiraAsUser: async (url: Route, init?: RequestInit) => {
        if (url.value.includes('/search/jql')) {
          capturedBody = String(init?.body ?? '');
          return makeMockApiResponse(200, {
            issues: [
              { id: '1', key: 'DEAL-1', fields: { summary: 'Self ticket', status: { name: 'Open' } } },
              { id: '2', key: 'TO-1', fields: { summary: 'Enterprise SSO v2', status: { name: 'To Do' }, duedate: '2027-03-31' } }
            ]
          });
        }
        return makeMockApiResponse(200, []);
      },
      requestConfluenceAsUser: async () =>
        makeMockApiResponse(200, {
          _links: { base: 'https://tochi-3000.atlassian.net/wiki' },
          results: [
            { title: 'Security & Architecture FAQ', excerpt: '', url: '/spaces/SEC/pages/555', content: { id: '555' } },
            { title: 'Security & Architecture FAQ', excerpt: 'SOC 2 Type II active.', url: '/spaces/SEC/pages/555', content: { id: '555' } }
          ]
        })
    });

    const restBundle = await rest.getContext({
      issueKey: 'DEAL-1',
      questionText: 'SOC 2 and SAML SSO?'
    });
    expect(capturedBody).toContain('key != \\"DEAL-1\\"');
    expect(restBundle.roadmapItems.map((i) => i.key)).toEqual(['TO-1']);
    expect(restBundle.confluenceDocs).toHaveLength(1);
    expect(restBundle.confluenceDocs[0]?.excerpt).toBe('SOC 2 Type II active.');
  });

  it('filters unrelated linked Jira epics and Confluence pages from net-new Legal questions without flagging silent omission', async () => {
    const twg = new TeamworkGraphProvider({
      requestJiraAsUser: async (url: Route) => {
        if (url.value.includes('/myself')) {
          return makeMockApiResponse(200, { accountId: 'viewer-1' });
        }
        return makeMockApiResponse(200, {
          id: '10004',
          fields: {
            summary: 'DEAL-4',
            description:
              '[Deal Desk Sample Context] https://clean-test-dealdesk.atlassian.net/wiki/spaces/SEC/pages/101 | https://clean-test-dealdesk.atlassian.net/wiki/spaces/SEC/pages/102',
            issuelinks: [{ inwardIssue: { id: '10002', key: 'DEAL-2' } }]
          }
        });
      },
      requestTeamworkGraph: async (
        _query: string,
        _variables?: Record<string, unknown>,
        operationName?: string
      ) => {
        if (operationName === OP_OBJECTS_BY_ARIS) {
          return makeMockApiResponse(200, {
            data: {
              objects: [
                {
                  id: 'ari:cloud:jira:cloud-1:issue/10002',
                  data: {
                    __typename: 'JiraWorkItem',
                    id: 'ari:cloud:jira:cloud-1:issue/10002',
                    key: 'DEAL-2',
                    summary: '[Deal Desk Sample] Enterprise SSO v2 — SAML 2.0 & SCIM 2.0 Provisioning',
                    description: 'Scheduled for 2027-04-18.',
                    webUrl: 'https://clean-test-dealdesk.atlassian.net/browse/DEAL-2',
                    dueAt: '2027-04-18T00:00:00Z',
                    status: { name: 'To Do' }
                  }
                },
                {
                  id: 'ari:cloud:confluence:cloud-1:page/101',
                  data: {
                    __typename: 'ConfluencePage',
                    id: 'ari:cloud:confluence:cloud-1:page/101',
                    title: '[Deal Desk Sample] SOC 2, Encryption & Platform Architecture Standards',
                    webUrl: 'https://clean-test-dealdesk.atlassian.net/wiki/spaces/SEC/pages/101',
                    lastUpdatedAt: '2026-12-19T00:00:00Z'
                  }
                },
                {
                  id: 'ari:cloud:confluence:cloud-1:page/102',
                  data: {
                    __typename: 'ConfluencePage',
                    id: 'ari:cloud:confluence:cloud-1:page/102',
                    title: '[Deal Desk Sample] Data Residency, Privacy & AI Governance Policy',
                    webUrl: 'https://clean-test-dealdesk.atlassian.net/wiki/spaces/SEC/pages/102',
                    lastUpdatedAt: '2026-12-19T00:00:00Z'
                  }
                }
              ]
            }
          });
        }
        if (operationName === OP_USER_CONTENT) {
          return makeMockApiResponse(200, {
            data: {
              atlassianUserContent: {
                edges: [
                  {
                    node: {
                      id: 'ari:cloud:confluence:cloud-1:page/103',
                      title: 'Generally Installed Firewall Checklist',
                      webUrl: 'https://clean-test-dealdesk.atlassian.net/wiki/spaces/SEC/pages/103',
                      lastUpdatedAt: '2026-12-19T00:00:00Z'
                    }
                  }
                ]
              }
            }
          });
        }
        return makeMockApiResponse(200, { data: {} });
      }
    });

    // 1. Net-new Legal question must NOT inherit unrelated SSO Epic or Security/Residency pages
    //    and word-boundary filter must NOT match generic "all" inside "Installed" / "Generally".
    const legalBundle = await twg.getContext({
      issueKey: 'DEAL-4',
      cloudId: 'cloud-1',
      questionText:
        'Will the vendor accept all uncapped consequential damages liability and a custom 15-minute P1 SLA financial credit schedule?',
      category: 'Legal & Procurement'
    });
    expect(legalBundle.confluenceDocs).toHaveLength(0);
    expect(legalBundle.roadmapItems).toHaveLength(0);
    expect(legalBundle.loomTranscripts).toHaveLength(0);
    expect(legalBundle.diagnostics.twgSilentOmissionDetected).toBe(false);
    expect(
      evaluateRoadmapConflicts({
        requestedDate: '2027-01-08',
        roadmapItems: legalBundle.roadmapItems
      }).hasConflict
    ).toBe(false);

    // 2. SSO question on the exact same issue MUST still match DEAL-2 and flag +90d conflict.
    const ssoBundle = await twg.getContext({
      issueKey: 'DEAL-4',
      cloudId: 'cloud-1',
      questionText: 'Do you support Enterprise SAML 2.0 SSO with JIT provisioning?',
      category: 'Identity & Access'
    });
    expect(ssoBundle.roadmapItems.map((i) => i.key)).toEqual(['DEAL-2']);
    const ssoConflict = evaluateRoadmapConflicts({
      requestedDate: '2027-01-18',
      roadmapItems: ssoBundle.roadmapItems
    });
    expect(ssoConflict.hasConflict).toBe(true);
    expect(ssoConflict.deltaDays).toBe(90);
  });

  it('decodes HTML entities, trims at word boundaries, and extracts exact matching sections from Confluence v2 storage HTML', async () => {
    expect(decodeHtmlEntities('Security &amp; Audit &quot;v2&quot; &#39;ok&#39; &#x2014;')).toBe(
      'Security & Audit "v2" \'ok\' —'
    );
    expect(cleanConfluenceExcerpt('<p>SOC 2 &amp; @@@hl@@@ISO 27001@@@endhl@@@</p>')).toBe(
      'SOC 2 & ISO 27001'
    );

    const longSentence =
      'Current audit reports and bridge letters are available to enterprise buyers under a mutual NDA and are updated annually.';
    const trimmed = trimAtWordBoundary(longSentence, 78);
    expect(trimmed.length).toBeLessThanOrEqual(78);
    expect(trimmed.endsWith('…')).toBe(true);
    expect(trimmed).not.toMatch(/buyers u/);

    const page1Html = SAMPLE_CONFLUENCE_PAGES[0]!.storageHtml;
    const enc = extractBestConfluencePassage(
      page1Html,
      'Describe encryption standards for customer data at rest (AES-256) and in transit (TLS 1.3), including AWS KMS key rotation.',
      'Encryption'
    );
    expect(enc.excerpt).toContain('AES-256');
    expect(enc.excerpt).toContain('TLS 1.3');
    expect(enc.excerpt).not.toContain('&amp;');

    const apiPassage = extractBestConfluencePassage(
      page1Html,
      'What are your documented REST API rate limits, webhook retry guarantees, and tenant isolation controls?',
      'Architecture & Scale'
    );
    expect(apiPassage.excerpt).toContain('1,000 requests per minute');
    expect(apiPassage.excerpt).toContain('webhook');

    const bcdr = extractBestConfluencePassage(
      page1Html,
      'Confirm whether the Legacy BCDR Policy was audited within the last 12 months and guarantees a sub-15-minute RTO.',
      'Governance & BCDR'
    );
    expect(bcdr.excerpt).toContain('14 months ago');

    const sla = extractBestConfluencePassage(
      page1Html,
      'Does your platform guarantee 99.99% uptime SLA with automated status notifications?',
      'Availability & SLA'
    );
    expect(sla.excerpt).toContain('99.99% uptime SLA');

    // RestFallbackProvider fetches v2 storage body and ranks higher-scoring page first,
    // while gracefully keeping decoded CQL excerpt when v2 returns 403.
    const rest = new RestFallbackProvider({
      requestJiraAsUser: async (url: Route) =>
        url.value.includes('/components')
          ? makeMockApiResponse(200, [])
          : makeMockApiResponse(200, { issues: [] }),
      requestConfluenceAsUser: async (url: Route) => {
        if (url.value.includes('/wiki/rest/api/search')) {
          return makeMockApiResponse(200, {
            _links: { base: 'https://clean-test.atlassian.net/wiki' },
            results: [
              {
                title: 'SOC 2 &amp; Platform Architecture',
                excerpt: 'SOC 2 &amp; ISO 27001 summary',
                url: '/spaces/SEC/pages/101',
                content: { id: '101' }
              },
              {
                title: 'Data Residency &amp; AI Policy',
                excerpt: 'EU Frankfurt &amp; AI training policy',
                url: '/spaces/SEC/pages/102',
                content: { id: '102' }
              }
            ]
          });
        }
        if (url.value.includes('/wiki/api/v2/pages/101?body-format=storage')) {
          return makeMockApiResponse(200, {
            id: '101',
            body: { storage: { value: page1Html } }
          });
        }
        if (url.value.includes('/wiki/api/v2/pages/102?body-format=storage')) {
          return makeMockApiResponse(403, { message: 'Forbidden' });
        }
        return makeMockApiResponse(404, {});
      }
    });

    const bundle = await rest.getContext({
      issueKey: 'DEAL-5',
      questionText:
        'What are your documented REST API rate limits, webhook retry guarantees, and tenant isolation controls?',
      category: 'Architecture & Scale'
    });
    expect(bundle.confluenceDocs[0]?.ari).toContain('page/101');
    expect(bundle.confluenceDocs[0]?.excerpt).toContain('1,000 requests per minute');
    expect(bundle.confluenceDocs[0]?.excerpt).not.toContain('&amp;');
    expect(bundle.confluenceDocs[1]?.excerpt).toBe('EU Frankfurt & AI training policy');
  });
});
