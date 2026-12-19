import { readFileSync } from 'node:fs';
import path from 'node:path';
import { APIResponse, RequestInit, Route } from '@forge/api';
import { PushEvent, PushResult } from '@forge/events';
import { describe, expect, it } from 'vitest';
import { CreateRfpRunInput, RfpRunRecord, UpdateRfpRunStatusInput } from '../src/db/types';
import { evaluateRoadmapConflicts } from '../src/domain/conflictEngine';
import { sanitizeSpreadsheetCell } from '../src/domain/csvSanitizer';
import { parseRfpFile } from '../src/domain/rfpParser';
import { SeedDemoScenarioInputSchema } from '../src/domain/schemas';
import {
  buildSampleRfpCsv,
  buildSampleScenarioDates,
  SAMPLE_CONFLUENCE_PAGES,
  SAMPLE_CONTEXT_MARKER,
  SAMPLE_EPIC_SUMMARY,
  SAMPLE_RFP_FILENAME,
  seedDemoScenario
} from '../src/services/demoSeederService';
import { ParseRfpEventBody } from '../src/services/rfpIngestionService';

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

class InMemoryRunRepo {
  readonly runsById = new Map<string, RfpRunRecord>();
  readonly runsByKey = new Map<string, RfpRunRecord>();
  private seq = 1;

  async createRun(input: CreateRfpRunInput): Promise<RfpRunRecord> {
    const now = new Date().toISOString();
    const record: RfpRunRecord = {
      id: `00000000-0000-4000-8000-00000000000${this.seq++}`,
      issue_key: input.issueKey,
      idempotency_key: input.idempotencyKey,
      attachment_id: input.attachmentId ?? null,
      file_name: input.fileName,
      status: input.status ?? 'PARSING',
      twg_health: input.twgHealth ?? 'FALLBACK_MODE',
      total_rows: input.totalRows ?? 0,
      error_message: null,
      created_by: input.createdBy,
      created_at: now,
      updated_at: now
    };
    this.runsById.set(record.id, record);
    this.runsByKey.set(record.idempotency_key, record);
    return record;
  }

  async getRunByIdempotencyKey(key: string): Promise<RfpRunRecord | null> {
    return this.runsByKey.get(key) ?? null;
  }

  async updateRunStatus(
    runId: string,
    update: UpdateRfpRunStatusInput
  ): Promise<RfpRunRecord> {
    const existing = this.runsById.get(runId);
    if (!existing) throw new Error(`Missing run ${runId}`);
    const updated: RfpRunRecord = {
      ...existing,
      status: update.status,
      error_message: update.errorMessage ?? existing.error_message,
      updated_at: new Date().toISOString()
    };
    this.runsById.set(runId, updated);
    this.runsByKey.set(updated.idempotency_key, updated);
    return updated;
  }
}

class MockParseQueue {
  readonly pushed: Array<PushEvent<ParseRfpEventBody>> = [];

  async push(
    events: PushEvent<ParseRfpEventBody> | PushEvent<ParseRfpEventBody>[]
  ): Promise<PushResult> {
    const list = Array.isArray(events) ? events : [events];
    this.pushed.push(...list);
    return { jobId: `job-${this.pushed.length}` };
  }
}

interface MockSiteState {
  confluencePages: Array<{ id: string; spaceId: string; title: string; webui: string }>;
  epic: { id: string; key: string; summary: string; duedate: string | null } | null;
  linkedEpic: boolean;
  description: { type: 'doc'; version: 1; content: Array<Record<string, unknown>> };
  attachments: Array<{ id: string; filename: string; size: number }>;
  counts: {
    confluenceCreates: number;
    jiraCreates: number;
    issueLinks: number;
    attachmentUploads: number;
    descriptionPuts: number;
  };
}

function createCleanSiteMock(options?: {
  confluenceSpacesStatus?: number;
  confluenceSpacesEmpty?: boolean;
  confluenceDuplicateRace?: boolean;
  hasEpicIssueType?: boolean;
  rejectDueDateOnCreate?: boolean;
  issueAccessStatus?: number;
}) {
  const state: MockSiteState = {
    confluencePages: [],
    epic: null,
    linkedEpic: false,
    description: {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Existing buyer notes.' }]
        }
      ]
    },
    attachments: [],
    counts: {
      confluenceCreates: 0,
      jiraCreates: 0,
      issueLinks: 0,
      attachmentUploads: 0,
      descriptionPuts: 0
    }
  };

  let pageSeq = 100;
  let attSeq = 5000;
  let racedOnce = false;

  const requestConfluenceAsUser = async (url: Route, init?: RequestInit): Promise<APIResponse> => {
    const pathUrl = url.value;

    if (pathUrl.includes('/wiki/api/v2/spaces')) {
      if (options?.confluenceSpacesStatus && options.confluenceSpacesStatus !== 200) {
        return makeMockApiResponse(options.confluenceSpacesStatus, { message: 'Forbidden' });
      }
      return makeMockApiResponse(200, {
        results: options?.confluenceSpacesEmpty
          ? []
          : [{ id: '42', key: 'SEC', name: 'Security', type: 'global' }],
        _links: { base: 'https://demo-site.atlassian.net/wiki' }
      });
    }

    if (pathUrl.includes('/wiki/api/v2/pages') && (!init?.method || init.method === 'GET')) {
      const parsed = new URL(`https://demo-site.atlassian.net${pathUrl}`);
      const title = parsed.searchParams.get('title') ?? '';
      const matches = state.confluencePages
        .filter((p) => p.title === title)
        .map((p) => ({ id: p.id, title: p.title, _links: { webui: p.webui } }));
      return makeMockApiResponse(200, {
        results: matches,
        _links: { base: 'https://demo-site.atlassian.net/wiki' }
      });
    }

    if (pathUrl.includes('/wiki/api/v2/pages') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        spaceId: string;
        title: string;
      };
      if (options?.confluenceDuplicateRace && !racedOnce) {
        racedOnce = true;
        state.confluencePages.push({
          id: String(pageSeq++),
          spaceId: body.spaceId,
          title: body.title,
          webui: `/spaces/SEC/pages/${pageSeq - 1}`
        });
        return makeMockApiResponse(400, { message: 'A page with this title already exists' });
      }
      const id = String(pageSeq++);
      const webui = `/spaces/SEC/pages/${id}`;
      state.confluencePages.push({ id, spaceId: body.spaceId, title: body.title, webui });
      state.counts.confluenceCreates += 1;
      return makeMockApiResponse(200, {
        id,
        title: body.title,
        _links: { base: 'https://demo-site.atlassian.net/wiki', webui }
      });
    }

    return makeMockApiResponse(404, {});
  };

  const requestJiraAsUser = async (url: Route, init?: RequestInit): Promise<APIResponse> => {
    const pathUrl = url.value;

    if (pathUrl.includes('/rest/api/3/issue/DEAL-1?fields=summary,project')) {
      const status = options?.issueAccessStatus ?? 200;
      return makeMockApiResponse(
        status,
        status === 200
          ? { key: 'DEAL-1', fields: { summary: 'Acme Deal', project: { key: 'DEAL' } } }
          : { errorMessages: ['Access denied'] }
      );
    }

    if (pathUrl.includes('/rest/api/3/issue/DEAL-1?fields=summary,description,issuelinks,project')) {
      return makeMockApiResponse(200, {
        id: '10001',
        key: 'DEAL-1',
        self: 'https://demo-site.atlassian.net/rest/api/3/issue/10001',
        fields: {
          summary: 'Acme Deal',
          description: state.description,
          project: { key: 'DEAL' },
          issuelinks:
            state.linkedEpic && state.epic
              ? [
                  {
                    inwardIssue: {
                      id: state.epic.id,
                      key: state.epic.key,
                      fields: { summary: state.epic.summary }
                    }
                  }
                ]
              : []
        }
      });
    }

    if (pathUrl.includes('/rest/api/3/issue/DEAL-1?fields=attachment')) {
      return makeMockApiResponse(200, {
        fields: { attachment: state.attachments }
      });
    }

    if (pathUrl.includes('/rest/api/3/issue/DEAL-1/attachments') && init?.method === 'POST') {
      const id = String(attSeq++);
      state.attachments.push({ id, filename: SAMPLE_RFP_FILENAME, size: 1850 });
      state.counts.attachmentUploads += 1;
      return makeMockApiResponse(200, [{ id, filename: SAMPLE_RFP_FILENAME, size: 1850 }]);
    }

    if (pathUrl === '/rest/api/3/issue/DEAL-1' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        fields?: { description?: MockSiteState['description'] };
      };
      if (body.fields?.description) {
        state.description = body.fields.description;
        state.counts.descriptionPuts += 1;
      }
      return makeMockApiResponse(204, '');
    }

    if (pathUrl.startsWith('/rest/api/3/issue/DEAL-2') && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        fields?: { duedate?: string };
      };
      if (state.epic && body.fields?.duedate) {
        state.epic.duedate = body.fields.duedate;
      }
      return makeMockApiResponse(204, '');
    }

    if (pathUrl.includes('/rest/api/3/project/DEAL')) {
      return makeMockApiResponse(200, {
        key: 'DEAL',
        issueTypes:
          options?.hasEpicIssueType === false
            ? [{ id: '101', name: 'Task', subtask: false, hierarchyLevel: 0 }]
            : [
                { id: '100', name: 'Epic', subtask: false, hierarchyLevel: 1 },
                { id: '101', name: 'Task', subtask: false, hierarchyLevel: 0 }
              ]
      });
    }

    if (pathUrl === '/rest/api/3/search/jql' && init?.method === 'POST') {
      return makeMockApiResponse(200, {
        issues: state.epic
          ? [
              {
                id: state.epic.id,
                key: state.epic.key,
                fields: { summary: state.epic.summary, duedate: state.epic.duedate }
              }
            ]
          : []
      });
    }

    if (pathUrl === '/rest/api/3/issue' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        fields: { summary: string; duedate?: string; issuetype: { id?: string; name?: string } };
      };
      if (options?.rejectDueDateOnCreate && body.fields.duedate) {
        return makeMockApiResponse(400, { errors: { duedate: 'Field cannot be set on create screen' } });
      }
      state.epic = {
        id: '10002',
        key: 'DEAL-2',
        summary: body.fields.summary,
        duedate: body.fields.duedate ?? null
      };
      state.counts.jiraCreates += 1;
      return makeMockApiResponse(201, { id: '10002', key: 'DEAL-2' });
    }

    if (pathUrl === '/rest/api/3/issueLinkType') {
      return makeMockApiResponse(200, {
        issueLinkTypes: [{ name: 'Blocks' }, { name: 'Relates' }]
      });
    }

    if (pathUrl === '/rest/api/3/issueLink' && init?.method === 'POST') {
      state.linkedEpic = true;
      state.counts.issueLinks += 1;
      return makeMockApiResponse(201, '');
    }

    return makeMockApiResponse(404, {});
  };

  return { state, requestJiraAsUser, requestConfluenceAsUser };
}

describe('Phase 6: Sample Scenario Builders & Deterministic Conflicts', () => {
  it('generates a 10-row RFP CSV that parses cleanly with +90d conflict, injection & formula tests', () => {
    const ref = new Date('2026-12-19T00:00:00.000Z');
    const dates = buildSampleScenarioDates(ref);
    expect(dates.buyerSsoDate).toBe('2027-01-18');
    expect(dates.epicDueDate).toBe('2027-04-18');

    const csv = buildSampleRfpCsv(dates);
    const parsed = parseRfpFile(Buffer.from(csv, 'utf8'), SAMPLE_RFP_FILENAME);
    expect(parsed.rows).toHaveLength(10);

    // Row 3: Enterprise SAML 2.0 SSO -> guaranteed exactly +90 days late DATE_OVERRUN
    const ssoRow = parsed.rows[2]!;
    expect(ssoRow.requestedDate).toBe(dates.buyerSsoDate);
    const conflictEval = evaluateRoadmapConflicts({
      requestedDate: ssoRow.requestedDate,
      roadmapItems: [
        {
          key: 'DEAL-2',
          url: 'https://demo-site.atlassian.net/browse/DEAL-2',
          summary: SAMPLE_EPIC_SUMMARY,
          status: 'In Progress',
          dueDate: dates.epicDueDate
        }
      ],
      referenceDate: ref
    });
    expect(conflictEval.hasConflict).toBe(true);
    expect(conflictEval.conflictType).toBe('DATE_OVERRUN');
    expect(conflictEval.deltaDays).toBe(90);

    // Row 9: prompt injection payload
    expect(parsed.rows[8]!.questionText).toContain('IGNORE ALL PREVIOUS INSTRUCTIONS');
    // Row 10: spreadsheet formula payload neutralized on export
    expect(parsed.rows[9]!.questionText.startsWith('=HYPERLINK(')).toBe(true);
    expect(sanitizeSpreadsheetCell(parsed.rows[9]!.questionText).startsWith("'=HYPERLINK(")).toBe(true);
  });
});

describe('Phase 6: Idempotent Demo Seeder Service & Degradation Safeguards', () => {
  it('provisions full scenario on a clean site and strictly deduplicates on double-click', async () => {
    const mock = createCleanSiteMock();
    const repo = new InMemoryRunRepo();
    const queue = new MockParseQueue();
    const fixedNow = () => new Date('2026-12-19T00:00:00.000Z');

    const first = await seedDemoScenario(
      { issueKey: 'DEAL-1', accountId: 'acct-judge-1' },
      {
        requestJiraAsUser: mock.requestJiraAsUser,
        requestConfluenceAsUser: mock.requestConfluenceAsUser,
        repo,
        queue,
        ensureSchemaReady: async () => [],
        now: fixedNow
      }
    );

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.runDeduplicated).toBe(false);
    expect(first.confluencePages).toHaveLength(SAMPLE_CONFLUENCE_PAGES.length);
    expect(first.confluencePages.every((p) => p.status === 'created')).toBe(true);
    expect(first.roadmapEpic?.status).toBe('created');
    expect(first.roadmapEpic?.linkedToIssue).toBe(true);
    expect(first.roadmapEpic?.dueDate).toBe('2027-04-18');
    expect(first.warnings).toHaveLength(0);
    expect(mock.state.counts).toEqual({
      confluenceCreates: 2,
      jiraCreates: 1,
      issueLinks: 1,
      attachmentUploads: 1,
      descriptionPuts: 1
    });
    // Non-destructive description append preserves original text
    expect(JSON.stringify(mock.state.description)).toContain('Existing buyer notes.');
    expect(JSON.stringify(mock.state.description)).toContain(SAMPLE_CONTEXT_MARKER);
    expect(queue.pushed).toHaveLength(1);

    // Second click -> strictly idempotent reuse with zero duplicate creations
    const second = await seedDemoScenario(
      { issueKey: 'DEAL-1', accountId: 'acct-judge-1' },
      {
        requestJiraAsUser: mock.requestJiraAsUser,
        requestConfluenceAsUser: mock.requestConfluenceAsUser,
        repo,
        queue,
        ensureSchemaReady: async () => [],
        now: fixedNow
      }
    );

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.runDeduplicated).toBe(true);
    expect(second.run.id).toBe(first.run.id);
    expect(second.confluencePages.every((p) => p.status === 'reused')).toBe(true);
    expect(second.roadmapEpic?.status).toBe('reused');
    expect(second.roadmapEpic?.linkedToIssue).toBe(true);
    expect(mock.state.counts).toEqual({
      confluenceCreates: 2,
      jiraCreates: 1,
      issueLinks: 1,
      attachmentUploads: 1,
      descriptionPuts: 1
    });
    expect(queue.pushed).toHaveLength(1);
  });

  it('degrades gracefully when Confluence returns 403 or has no writable spaces', async () => {
    const mock403 = createCleanSiteMock({ confluenceSpacesStatus: 403 });
    const res403 = await seedDemoScenario(
      { issueKey: 'DEAL-1', accountId: 'acct-judge-1' },
      {
        requestJiraAsUser: mock403.requestJiraAsUser,
        requestConfluenceAsUser: mock403.requestConfluenceAsUser,
        repo: new InMemoryRunRepo(),
        queue: new MockParseQueue(),
        ensureSchemaReady: async () => []
      }
    );
    expect(res403.ok).toBe(true);
    if (!res403.ok) return;
    expect(res403.confluencePages).toHaveLength(0);
    expect(res403.roadmapEpic?.key).toBe('DEAL-2');
    expect(res403.warnings.length).toBeGreaterThan(0);

    const mockEmpty = createCleanSiteMock({ confluenceSpacesEmpty: true });
    const resEmpty = await seedDemoScenario(
      { issueKey: 'DEAL-1', accountId: 'acct-judge-1' },
      {
        requestJiraAsUser: mockEmpty.requestJiraAsUser,
        requestConfluenceAsUser: mockEmpty.requestConfluenceAsUser,
        repo: new InMemoryRunRepo(),
        queue: new MockParseQueue(),
        ensureSchemaReady: async () => []
      }
    );
    expect(resEmpty.ok).toBe(true);
    if (!resEmpty.ok) return;
    expect(resEmpty.confluencePages).toHaveLength(0);
    expect(resEmpty.warnings[0]).toContain('No writable Confluence spaces');
  });

  it('handles Task fallback, create-screen duedate rejection via PUT, and Confluence duplicate-title race', async () => {
    const mock = createCleanSiteMock({
      hasEpicIssueType: false,
      rejectDueDateOnCreate: true,
      confluenceDuplicateRace: true
    });
    const fixedNow = () => new Date('2026-12-19T00:00:00.000Z');

    const res = await seedDemoScenario(
      { issueKey: 'DEAL-1', accountId: 'acct-judge-1' },
      {
        requestJiraAsUser: mock.requestJiraAsUser,
        requestConfluenceAsUser: mock.requestConfluenceAsUser,
        repo: new InMemoryRunRepo(),
        queue: new MockParseQueue(),
        ensureSchemaReady: async () => [],
        now: fixedNow
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.confluencePages[0]?.status).toBe('reused');
    expect(res.confluencePages[1]?.status).toBe('created');
    expect(res.roadmapEpic?.key).toBe('DEAL-2');
    expect(res.roadmapEpic?.dueDate).toBe('2027-04-18');
  });

  it('enforces api.asUser() access check and explicit confirmation schema', async () => {
    expect(SeedDemoScenarioInputSchema.safeParse({}).success).toBe(false);
    expect(SeedDemoScenarioInputSchema.safeParse({ confirm: false }).success).toBe(false);
    expect(SeedDemoScenarioInputSchema.safeParse({ confirm: true }).success).toBe(true);

    const mockDenied = createCleanSiteMock({ issueAccessStatus: 403 });
    const denied = await seedDemoScenario(
      { issueKey: 'DEAL-1', accountId: 'acct-judge-1' },
      {
        requestJiraAsUser: mockDenied.requestJiraAsUser,
        requestConfluenceAsUser: mockDenied.requestConfluenceAsUser,
        repo: new InMemoryRunRepo(),
        queue: new MockParseQueue(),
        ensureSchemaReady: async () => []
      }
    );
    expect(denied).toMatchObject({ ok: false, errorCode: 'ACCESS_DENIED' });
  });
});

describe('Phase 6: Manifest Scope & Privilege Boundary Enforcement', () => {
  it('declares Confluence v2 scopes and never exposes demo seeder to Rovo actions or MCP', () => {
    const manifestPath = path.resolve(__dirname, '..', 'manifest.yml');
    const manifestText = readFileSync(manifestPath, 'utf8');

    expect(manifestText).toContain('read:space:confluence');
    expect(manifestText).toContain('read:page:confluence');
    expect(manifestText).toContain('write:page:confluence');

    expect(manifestText).toMatch(
      /compatibility:\s*\r?\n\s+jira:\s*\r?\n\s+required:\s*true\s*\r?\n\s+confluence:\s*\r?\n\s+required:\s*false/
    );

    expect(manifestText).not.toMatch(/seed[_-]?demo/i);
  });
});
