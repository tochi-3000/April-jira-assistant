import { APIResponse, RequestInit, Route } from '@forge/api';
import { describe, expect, it } from 'vitest';
import {
  ApprovalAuditLogRecord,
  CreateAuditLogInput,
  CreateRetrievedEvidenceInput,
  EscalateQuestionInput,
  OptimisticUpdateResult,
  PaginatedResult,
  PaginationInput,
  RfpCitationRecord,
  RfpQuestionRecord,
  RfpQuestionStatus,
  RfpRetrievedEvidenceRecord,
  RfpRunRecord,
  UpdateQuestionDraftInput,
  UpdateRfpRunStatusInput
} from '../src/db/types';
import { ContextBundle, ContextProvider } from '../src/providers/types';
import {
  approveRowHuman,
  bulkApproveRowsHuman,
  exportApprovedSpreadsheet,
  getAuditTrail,
  getDealDeskWorkspace,
  resyncLoomAnswer,
  runDeterministicFallbackScan,
  updateDraftRowHuman
} from '../src/services/dealDeskPanelService';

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

class InMemoryPhase5Repo {
  readonly runs = new Map<string, RfpRunRecord>();
  readonly questions = new Map<string, RfpQuestionRecord>();
  readonly citations = new Map<string, RfpCitationRecord>();
  readonly retrievedEvidence = new Map<string, RfpRetrievedEvidenceRecord[]>();
  readonly auditLogs: ApprovalAuditLogRecord[] = [];
  listCitationsByQuestionCalls = 0;
  listCitationsByRunCalls = 0;
  private seq = 1;

  seedRun(run: Partial<RfpRunRecord> & { id: string; issue_key: string }): RfpRunRecord {
    const now = new Date().toISOString();
    const record: RfpRunRecord = {
      id: run.id,
      issue_key: run.issue_key,
      idempotency_key: run.idempotency_key ?? `${run.issue_key}:att-1`,
      attachment_id: run.attachment_id ?? '1001',
      file_name: run.file_name ?? 'enterprise-rfp.csv',
      status: run.status ?? 'DRAFTING',
      twg_health: run.twg_health ?? 'GRAPH_ACTIVE',
      total_rows: run.total_rows ?? 0,
      error_message: run.error_message ?? null,
      created_by: run.created_by ?? 'acct-sales-1',
      created_at: run.created_at ?? now,
      updated_at: run.updated_at ?? now
    };
    this.runs.set(record.id, record);
    return record;
  }

  seedQuestion(
    q: Partial<RfpQuestionRecord> & {
      id: string;
      run_id: string;
      row_index: number;
      question_text: string;
    }
  ): RfpQuestionRecord {
    const record: RfpQuestionRecord = {
      id: q.id,
      run_id: q.run_id,
      row_index: q.row_index,
      category: q.category ?? 'Security',
      question_text: q.question_text,
      requested_date: q.requested_date ?? null,
      draft_answer: q.draft_answer ?? null,
      confidence_level: q.confidence_level ?? null,
      confidence_score: q.confidence_score ?? null,
      conflict_flag: q.conflict_flag ?? false,
      conflict_detail: q.conflict_detail ?? null,
      blocking_item_key: q.blocking_item_key ?? null,
      status: q.status ?? 'PENDING',
      escalation_issue_key: q.escalation_issue_key ?? null,
      escalation_sme_id: q.escalation_sme_id ?? null,
      version: q.version ?? 1,
      updated_at: q.updated_at ?? new Date().toISOString()
    };
    this.questions.set(record.id, record);
    return record;
  }

  seedCitation(
    c: Partial<RfpCitationRecord> & {
      id: string;
      question_id: string;
      run_id: string;
      source_type: RfpCitationRecord['source_type'];
      source_ari: string;
      source_url: string;
      title: string;
    }
  ): RfpCitationRecord {
    const record: RfpCitationRecord = {
      id: c.id,
      question_id: c.question_id,
      run_id: c.run_id,
      source_type: c.source_type,
      source_ari: c.source_ari,
      source_url: c.source_url,
      title: c.title,
      excerpt: c.excerpt ?? null,
      timestamp_sec: c.timestamp_sec ?? null,
      source_updated_at: c.source_updated_at ?? null,
      created_at: c.created_at ?? new Date().toISOString()
    };
    this.citations.set(record.id, record);
    return record;
  }

  async listRunsByIssueKey(
    issueKey: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<RfpRunRecord>> {
    const limit = pagination?.limit ?? 25;
    const offset = pagination?.offset ?? 0;
    const matches = [...this.runs.values()]
      .filter((r) => r.issue_key === issueKey)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return {
      items: matches.slice(offset, offset + limit),
      limit,
      offset,
      hasMore: matches.length > offset + limit
    };
  }

  async getRunById(runId: string): Promise<RfpRunRecord | null> {
    return this.runs.get(runId) ?? null;
  }

  async updateRunStatus(
    runId: string,
    update: UpdateRfpRunStatusInput
  ): Promise<RfpRunRecord> {
    const existing = this.runs.get(runId);
    if (!existing) throw new Error(`Missing run ${runId}`);
    const updated: RfpRunRecord = {
      ...existing,
      status: update.status,
      twg_health: update.twgHealth ?? existing.twg_health,
      total_rows: update.totalRows ?? existing.total_rows,
      updated_at: new Date().toISOString()
    };
    this.runs.set(runId, updated);
    return updated;
  }

  async listQuestionsByRun(
    runId: string,
    options?: PaginationInput & { status?: RfpQuestionStatus }
  ): Promise<PaginatedResult<RfpQuestionRecord>> {
    const limit = options?.limit ?? 25;
    const offset = options?.offset ?? 0;
    const matches = [...this.questions.values()]
      .filter((q) => q.run_id === runId && (!options?.status || q.status === options.status))
      .sort((a, b) => a.row_index - b.row_index);
    return {
      items: matches.slice(offset, offset + limit),
      limit,
      offset,
      hasMore: matches.length > offset + limit
    };
  }

  async countQuestionsByRunAndStatus(
    runId: string,
    status?: RfpQuestionStatus
  ): Promise<number> {
    return [...this.questions.values()].filter(
      (q) => q.run_id === runId && (!status || q.status === status)
    ).length;
  }

  async getQuestionById(questionId: string): Promise<RfpQuestionRecord | null> {
    return this.questions.get(questionId) ?? null;
  }

  async listCitationsByQuestion(
    questionId: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<RfpCitationRecord>> {
    this.listCitationsByQuestionCalls += 1;
    const limit = pagination?.limit ?? 25;
    const offset = pagination?.offset ?? 0;
    const matches = [...this.citations.values()].filter((c) => c.question_id === questionId);
    return {
      items: matches.slice(offset, offset + limit),
      limit,
      offset,
      hasMore: matches.length > offset + limit
    };
  }

  async listCitationsByRun(
    runId: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<RfpCitationRecord>> {
    this.listCitationsByRunCalls += 1;
    const limit = pagination?.limit ?? 25;
    const offset = pagination?.offset ?? 0;
    const matches = [...this.citations.values()].filter((c) => c.run_id === runId);
    return {
      items: matches.slice(offset, offset + limit),
      limit,
      offset,
      hasMore: matches.length > offset + limit
    };
  }

  async replaceRetrievedEvidence(
    runId: string,
    questionId: string,
    evidence: ReadonlyArray<CreateRetrievedEvidenceInput>
  ): Promise<{ storedCount: number }> {
    const now = new Date().toISOString();
    this.retrievedEvidence.set(
      questionId,
      evidence.map((ev) => ({
        id: `ev-${this.seq++}`,
        question_id: questionId,
        run_id: runId,
        source_type: ev.sourceType,
        source_ari: ev.sourceAri,
        source_url: ev.sourceUrl,
        title: ev.title,
        excerpt: ev.excerpt ?? null,
        timestamp_sec: ev.timestampSec ?? null,
        source_updated_at: ev.sourceUpdatedAt ?? null,
        retrieved_at: now
      }))
    );
    return { storedCount: evidence.length };
  }

  async updateQuestionConflictSnapshot(
    questionId: string,
    snapshot: {
      conflictFlag: boolean;
      conflictDetail: string | null;
      blockingItemKey: string | null;
    }
  ): Promise<boolean> {
    const existing = this.questions.get(questionId);
    if (!existing || existing.status === 'APPROVED') return false;
    this.questions.set(questionId, {
      ...existing,
      conflict_flag: snapshot.conflictFlag,
      conflict_detail: snapshot.conflictDetail,
      blocking_item_key: snapshot.blockingItemKey
    });
    return true;
  }

  async updateQuestionDraftOptimistic(
    input: UpdateQuestionDraftInput
  ): Promise<OptimisticUpdateResult<RfpQuestionRecord>> {
    const existing = this.questions.get(input.questionId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'Not found' };
    }
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        code: 'CONFLICT_STALE_VERSION',
        message: `Stale version: expected ${input.expectedVersion}, found ${existing.version}.`,
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version
      };
    }

    const updated: RfpQuestionRecord = {
      ...existing,
      draft_answer: input.draftAnswer,
      confidence_level: input.confidenceLevel,
      confidence_score: input.confidenceScore,
      conflict_flag: input.conflictFlag,
      conflict_detail: input.conflictDetail ?? null,
      blocking_item_key: input.blockingItemKey ?? null,
      status: input.status ?? 'DRAFTED',
      version: existing.version + 1,
      updated_at: new Date().toISOString()
    };
    this.questions.set(existing.id, updated);

    if (input.citations !== undefined) {
      for (const [citId, cit] of this.citations.entries()) {
        if (cit.question_id === existing.id) {
          this.citations.delete(citId);
        }
      }
      for (const c of input.citations) {
        const citId = `cit-${this.seq++}`;
        this.citations.set(citId, {
          id: citId,
          question_id: existing.id,
          run_id: existing.run_id,
          source_type: c.sourceType,
          source_ari: c.sourceAri,
          source_url: c.sourceUrl,
          title: c.title,
          excerpt: c.excerpt ?? null,
          timestamp_sec: c.timestampSec ?? null,
          source_updated_at: c.sourceUpdatedAt ?? null,
          created_at: new Date().toISOString()
        });
      }
    }

    await this.appendAuditLog({
      runId: existing.run_id,
      questionId: existing.id,
      actorAccountId: input.actorAccountId,
      action: input.auditAction ?? 'DRAFT_SAVED',
      previousStatus: existing.status,
      newStatus: updated.status,
      note: input.auditNote ?? null
    });

    return { ok: true, data: updated };
  }

  async approveQuestionOptimistic(input: {
    questionId: string;
    expectedVersion: number;
    draftAnswer?: string | null;
    actorAccountId: string;
    note?: string | null;
  }): Promise<OptimisticUpdateResult<RfpQuestionRecord>> {
    const existing = this.questions.get(input.questionId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'Not found' };
    }
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        code: 'CONFLICT_STALE_VERSION',
        message: `Stale version: expected ${input.expectedVersion}, found ${existing.version}.`,
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version
      };
    }

    const updated: RfpQuestionRecord = {
      ...existing,
      draft_answer: input.draftAnswer ?? existing.draft_answer,
      status: 'APPROVED',
      version: existing.version + 1,
      updated_at: new Date().toISOString()
    };
    this.questions.set(existing.id, updated);

    await this.appendAuditLog({
      runId: existing.run_id,
      questionId: existing.id,
      actorAccountId: input.actorAccountId,
      action: 'APPROVED',
      previousStatus: existing.status,
      newStatus: 'APPROVED',
      note: input.note ?? null
    });

    return { ok: true, data: updated };
  }

  async escalateQuestionOptimistic(
    _input: EscalateQuestionInput
  ): Promise<OptimisticUpdateResult<RfpQuestionRecord>> {
    return { ok: false, code: 'NOT_FOUND', message: 'Unused in test' };
  }

  async listAuditLogByRun(
    runId: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<ApprovalAuditLogRecord>> {
    const limit = pagination?.limit ?? 50;
    const offset = pagination?.offset ?? 0;
    const matches = this.auditLogs.filter((a) => a.run_id === runId);
    return {
      items: matches.slice(offset, offset + limit),
      limit,
      offset,
      hasMore: matches.length > offset + limit
    };
  }

  async appendAuditLog(input: CreateAuditLogInput): Promise<ApprovalAuditLogRecord> {
    const entry: ApprovalAuditLogRecord = {
      id: `aud-${this.seq++}`,
      run_id: input.runId,
      question_id: input.questionId,
      actor_account_id: input.actorAccountId,
      action: input.action,
      previous_status: input.previousStatus ?? null,
      new_status: input.newStatus,
      note: input.note ?? null,
      created_at: new Date().toISOString()
    };
    this.auditLogs.push(entry);
    return entry;
  }
}

describe('Phase 5: Workspace Loader & Optimistic Locking (Two-Tab Conflict Protection)', () => {
  it('loads workspace with run-level citations (no N+1), summary counters, and blocks 403', async () => {
    const repo = new InMemoryPhase5Repo();
    const run = repo.seedRun({ id: 'run-w1', issue_key: 'DEAL-1', total_rows: 2 });
    repo.seedQuestion({
      id: 'qw-1',
      run_id: run.id,
      row_index: 1,
      question_text: 'Support SAML?',
      status: 'DRAFTED',
      draft_answer: 'Planned in ENG-42.',
      confidence_level: 'MEDIUM',
      confidence_score: 59,
      conflict_flag: true,
      conflict_detail: 'ENG-42 +90d',
      blocking_item_key: 'ENG-42'
    });
    repo.seedQuestion({
      id: 'qw-2',
      run_id: run.id,
      row_index: 2,
      question_text: 'SOC 2 certified?',
      status: 'APPROVED',
      draft_answer: 'Yes.',
      confidence_level: 'HIGH',
      confidence_score: 80
    });
    repo.seedCitation({
      id: 'cw-1',
      question_id: 'qw-1',
      run_id: run.id,
      source_type: 'CONFLUENCE',
      source_ari: 'ari:cloud:confluence:c1:page/1',
      source_url: 'https://site.atlassian.net/wiki/pages/1',
      title: 'SSO Spec',
      source_updated_at: new Date().toISOString()
    });

    const denied = await getDealDeskWorkspace(
      { issueKey: 'DEAL-1' },
      {
        repo,
        requestJiraAsUser: async () => makeMockApiResponse(403, {}),
        ensureSchemaReady: async () => []
      }
    );
    expect(denied).toMatchObject({ ok: false, errorCode: 'ACCESS_DENIED' });

    const ws = await getDealDeskWorkspace(
      { issueKey: 'DEAL-1' },
      {
        repo,
        requestJiraAsUser: async (url: Route) => {
          if (url.value.includes('fields=summary,project')) {
            return makeMockApiResponse(200, {
              key: 'DEAL-1',
              fields: { summary: 'Acme Deal', project: { key: 'DEAL' } }
            });
          }
          return makeMockApiResponse(200, {
            fields: { attachment: [{ id: '1001', filename: 'enterprise-rfp.csv', size: 2048 }] }
          });
        },
        ensureSchemaReady: async () => []
      }
    );

    expect(ws.ok).toBe(true);
    if (!ws.ok) return;
    expect(repo.listCitationsByRunCalls).toBe(1);
    expect(repo.listCitationsByQuestionCalls).toBe(0);
    expect(ws.summary).toEqual({
      total: 2,
      pending: 0,
      drafted: 1,
      conflicts: 1,
      lowConfidence: 0,
      escalated: 0,
      approved: 1
    });
    expect(ws.questions[0]?.citations).toHaveLength(1);
  });

  it('blocks silent overwrites on two-tab optimistic lock conflicts and transitions run to APPROVED', async () => {
    const repo = new InMemoryPhase5Repo();
    const run = repo.seedRun({ id: 'run-lock', issue_key: 'DEAL-2', status: 'DRAFTING', total_rows: 2 });
    repo.seedQuestion({
      id: 'ql-1',
      run_id: run.id,
      row_index: 1,
      question_text: 'Encryption at rest?',
      status: 'DRAFTED',
      draft_answer: 'AES-256.',
      confidence_level: 'HIGH',
      confidence_score: 80,
      version: 1
    });
    repo.seedQuestion({
      id: 'ql-2',
      run_id: run.id,
      row_index: 2,
      question_text: 'SSO timeline?',
      status: 'DRAFTED',
      draft_answer: 'Q2 2027.',
      conflict_flag: true,
      version: 1
    });

    const jiraOk = async () =>
      makeMockApiResponse(200, { key: 'DEAL-2', fields: { summary: 'Deal 2', project: { key: 'DEAL' } } });

    // Tab A saves inline edit (v1 -> v2)
    const tabA = await updateDraftRowHuman(
      {
        issueKey: 'DEAL-2',
        questionId: 'ql-1',
        expectedVersion: 1,
        draftAnswer: 'AES-256 with KMS.',
        accountId: 'reviewer-a'
      },
      { repo, requestJiraAsUser: jiraOk, ensureSchemaReady: async () => [] }
    );
    expect(tabA.ok).toBe(true);
    if (tabA.ok) {
      expect(tabA.question.version).toBe(2);
    }

    // Tab B still holds v1 and tries to approve -> blocked cleanly with CONFLICT_STALE_VERSION
    const tabBStale = await approveRowHuman(
      {
        issueKey: 'DEAL-2',
        questionId: 'ql-1',
        expectedVersion: 1,
        draftAnswer: 'Stale overwrite attempt',
        accountId: 'reviewer-b'
      },
      { repo, requestJiraAsUser: jiraOk, ensureSchemaReady: async () => [] }
    );
    expect(tabBStale).toMatchObject({
      ok: false,
      errorCode: 'CONFLICT_STALE_VERSION',
      expectedVersion: 1,
      currentVersion: 2
    });
    expect(repo.questions.get('ql-1')?.draft_answer).toBe('AES-256 with KMS.');

    // Bulk approve skips conflict row (ql-2) and approves ql-1 at v2
    const bulkRes = await bulkApproveRowsHuman(
      {
        issueKey: 'DEAL-2',
        runId: run.id,
        items: [
          { questionId: 'ql-1', expectedVersion: 2 },
          { questionId: 'ql-2', expectedVersion: 1 }
        ],
        accountId: 'reviewer-a'
      },
      { repo, requestJiraAsUser: jiraOk, ensureSchemaReady: async () => [] }
    );
    expect(bulkRes.ok).toBe(true);
    if (bulkRes.ok) {
      expect(bulkRes.approvedIds).toEqual(['ql-1']);
      expect(bulkRes.skippedConflictIds).toEqual(['ql-2']);
    }

    // Approving final conflict row transitions parent run status -> APPROVED
    const finalApprove = await approveRowHuman(
      {
        issueKey: 'DEAL-2',
        questionId: 'ql-2',
        expectedVersion: 1,
        accountId: 'reviewer-a'
      },
      { repo, requestJiraAsUser: jiraOk, ensureSchemaReady: async () => [] }
    );
    expect(finalApprove.ok).toBe(true);
    expect(repo.runs.get(run.id)?.status).toBe('APPROVED');
  });
});

describe('Phase 5: Loom Re-Sync Loop, Deterministic Fallback Scan & Sanitized CSV Export', () => {
  it('re-syncs Loom transcript from escalation subtask comment into draft, citations, and audit log', async () => {
    const repo = new InMemoryPhase5Repo();
    const run = repo.seedRun({ id: 'run-loom', issue_key: 'DEAL-10' });
    repo.seedQuestion({
      id: 'q-esc-1',
      run_id: run.id,
      row_index: 3,
      category: 'Security',
      question_text: 'Do you support BYOK customer-managed KMS keys?',
      status: 'ESCALATED',
      draft_answer: 'Requires SME verification',
      escalation_issue_key: 'DEAL-11',
      escalation_sme_id: 'sme-alex',
      version: 2
    });

    let commentHasLoom = false;
    let transcriptReady = false;

    const requestJiraAsUser = async (url: Route) => {
      if (url.value.includes('/issue/DEAL-10')) {
        return makeMockApiResponse(200, { key: 'DEAL-10', fields: { summary: 'Deal 10', project: { key: 'DEAL' } } });
      }
      if (url.value.includes('/issue/DEAL-11')) {
        return makeMockApiResponse(200, {
          key: 'DEAL-11',
          fields: {
            summary: '[Deal Desk SME] DEAL-10 Row 3',
            description: 'Record a 60-second Loom...',
            comment: {
              comments: commentHasLoom
                ? [{ body: 'Here is my explanation: https://www.loom.com/share/byokvideo1234567890' }]
                : []
            }
          }
        });
      }
      return makeMockApiResponse(404, {});
    };

    const mockProvider: ContextProvider = {
      getContext: async (): Promise<ContextBundle> => ({
        issueKey: 'DEAL-10',
        keywords: ['BYOK', 'KMS'],
        confluenceDocs: [],
        loomTranscripts: transcriptReady
          ? [
              {
                videoAri: 'ari:cloud:loom::video/byokvideo1234567890',
                url: 'https://www.loom.com/share/byokvideo1234567890',
                timestampedUrl: 'https://www.loom.com/share/byokvideo1234567890?t=47',
                title: 'BYOK KMS Architecture Answer',
                speakerName: 'Alex Chen',
                timestampSec: 47,
                phraseValue: 'Customer-managed AWS KMS keys are supported for Enterprise tier.',
                recordedAt: new Date().toISOString()
              }
            ]
          : [],
        roadmapItems: [],
        candidateSmes: [],
        providerHealth: 'GRAPH_ACTIVE',
        diagnostics: {
          twgAttempted: true,
          twgSilentOmissionDetected: false,
          fallbackUsed: false,
          latencyMs: 12,
          warnings: []
        }
      })
    };

    // 1. Before engineer pastes Loom link
    const noLink = await resyncLoomAnswer(
      { issueKey: 'DEAL-10', questionId: 'q-esc-1', accountId: 'acct-sales' },
      { repo, contextProvider: mockProvider, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(noLink).toMatchObject({ ok: false, errorCode: 'NO_LOOM_LINK_FOUND' });

    // 2. Link pasted, transcript not yet indexed
    commentHasLoom = true;
    const noTranscript = await resyncLoomAnswer(
      { issueKey: 'DEAL-10', questionId: 'q-esc-1', accountId: 'acct-sales' },
      { repo, contextProvider: mockProvider, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(noTranscript).toMatchObject({ ok: false, errorCode: 'LOOM_TRANSCRIPT_UNAVAILABLE' });

    // 3. Transcript indexed -> refreshes draft, citation, confidence, and audit log
    transcriptReady = true;
    const synced = await resyncLoomAnswer(
      { issueKey: 'DEAL-10', questionId: 'q-esc-1', accountId: 'acct-sales', cloudId: 'c1' },
      { repo, contextProvider: mockProvider, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(synced.ok).toBe(true);
    if (!synced.ok) return;
    expect(synced.syncedLoomCount).toBe(1);
    expect(synced.question.status).toBe('DRAFTED');
    expect(synced.question.version).toBe(3);
    expect(synced.question.draft_answer).toContain('00:47');
    expect(synced.question.draft_answer).toContain('Customer-managed AWS KMS keys');
    expect(synced.question.citations[0]?.source_type).toBe('LOOM');
    expect(synced.question.citations[0]?.timestamp_sec).toBe(47);
    expect(synced.question.citations[0]?.source_url).toBe(
      'https://www.loom.com/share/byokvideo1234567890?t=47'
    );

    const audit = await getAuditTrail(
      { issueKey: 'DEAL-10', runId: run.id, limit: 20, offset: 0 },
      { repo, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(audit.ok).toBe(true);
    if (audit.ok) {
      expect(audit.items.some((a) => a.action === 'LOOM_RESYNC_DRAFTED')).toBe(true);
    }
  });

  it('runs deterministic fallback scan when Rovo is unavailable and exports formula-sanitized CSV to Jira', async () => {
    const repo = new InMemoryPhase5Repo();
    const run = repo.seedRun({ id: 'run-exp', issue_key: 'DEAL-20', status: 'READY', total_rows: 1 });
    repo.seedQuestion({
      id: 'q-exp-1',
      run_id: run.id,
      row_index: 1,
      category: '=CMD|calc',
      question_text: '+1+1 Do you support Enterprise SSO?',
      requested_date: '2027-03-31',
      status: 'PENDING'
    });

    const uploadedBodies: string[] = [];
    const requestJiraAsUser = async (url: Route, init?: RequestInit) => {
      if (url.value.includes('/issue/DEAL-20/attachments') && init?.method === 'POST') {
        const buf = Buffer.from(init.body as ArrayBuffer);
        uploadedBodies.push(buf.toString('utf8'));
        return makeMockApiResponse(200, [{ id: '55501', filename: 'DEAL-20_enterprise-rfp_verified.csv' }]);
      }
      return makeMockApiResponse(200, { key: 'DEAL-20', fields: { summary: 'Deal 20', project: { key: 'DEAL' } } });
    };

    const fallbackProvider: ContextProvider = {
      getContext: async () => ({
        issueKey: 'DEAL-20',
        keywords: ['Enterprise', 'SSO'],
        confluenceDocs: [
          {
            ari: 'ari:cloud:confluence:c1:page/88',
            url: 'https://tochi-3000.atlassian.net/wiki/pages/88',
            title: 'SSO Architecture',
            excerpt: 'SAML 2.0 lands in June 2027.',
            lastUpdatedAt: new Date().toISOString(),
            owner: 'Alex Chen'
          }
        ],
        loomTranscripts: [],
        roadmapItems: [
          {
            ari: 'ari:cloud:jira:c1:issue/42',
            key: 'ENG-42',
            url: 'https://tochi-3000.atlassian.net/browse/ENG-42',
            summary: 'Enterprise SSO v2',
            status: 'In Progress',
            dueDate: '2027-06-29',
            sprintEndDate: null,
            goalTargetDate: null,
            assigneeAccountId: 'sme-alex',
            assigneeDisplayName: 'Alex Chen'
          }
        ],
        candidateSmes: [],
        providerHealth: 'FALLBACK_MODE',
        diagnostics: {
          twgAttempted: true,
          twgSilentOmissionDetected: true,
          fallbackUsed: true,
          latencyMs: 15,
          warnings: []
        }
      })
    };

    const scanRes = await runDeterministicFallbackScan(
      {
        issueKey: 'DEAL-20',
        runId: run.id,
        maxRows: 10,
        accountId: 'acct-sales'
      },
      { repo, contextProvider: fallbackProvider, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(scanRes.ok).toBe(true);
    if (!scanRes.ok) return;
    expect(scanRes.processedCount).toBe(1);
    expect(scanRes.conflictsFound).toBe(1);
    expect(scanRes.providerHealth).toBe('FALLBACK_MODE');

    // Export blocks before human approval
    const blockedExport = await exportApprovedSpreadsheet(
      { issueKey: 'DEAL-20', runId: run.id, forceIncludeUnapproved: false, accountId: 'acct-sales' },
      { repo, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(blockedExport).toMatchObject({
      ok: false,
      errorCode: 'UNAPPROVED_ROWS_REMAIN',
      unapprovedCount: 1,
      unresolvedConflictCount: 1
    });

    // Human edits with formula payload and approves
    await approveRowHuman(
      {
        issueKey: 'DEAL-20',
        questionId: 'q-exp-1',
        expectedVersion: 2,
        draftAnswer: '@SUM(A1:A5) Approved with ENG-42 caveat.',
        accountId: 'acct-sales'
      },
      { repo, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );

    const exported = await exportApprovedSpreadsheet(
      { issueKey: 'DEAL-20', runId: run.id, forceIncludeUnapproved: false, accountId: 'acct-sales' },
      { repo, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.attachmentId).toBe('55501');

    const decodedCsv = Buffer.from(exported.csvContentBase64, 'base64').toString('utf8');
    expect(decodedCsv.startsWith('\uFEFF')).toBe(true);
    expect(decodedCsv).toContain("'=CMD|calc");
    expect(decodedCsv).toContain("'+1+1 Do you support Enterprise SSO?");
    expect(decodedCsv).toContain("'@SUM(A1:A5) Approved with ENG-42 caveat.");
    expect(uploadedBodies[0]).toContain("'@SUM(A1:A5)");
  });

  it('cites blocking roadmap epic even when Confluence docs exist and deduplicates Confluence citations', async () => {
    const repo = new InMemoryPhase5Repo();
    const run = repo.seedRun({ id: 'run-block', issue_key: 'DEAL-30', status: 'READY', total_rows: 1 });
    repo.seedQuestion({
      id: 'q-block-1',
      run_id: run.id,
      row_index: 1,
      category: 'Identity & Access',
      question_text: 'Do you support Enterprise SAML 2.0 SSO?',
      requested_date: '2026-12-31',
      status: 'PENDING'
    });

    const requestJiraAsUser = async () =>
      makeMockApiResponse(200, { key: 'DEAL-30', fields: { summary: 'Deal 30', project: { key: 'DEAL' } } });

    const provider: ContextProvider = {
      getContext: async () => ({
        issueKey: 'DEAL-30',
        keywords: ['Enterprise', 'SAML', 'SSO'],
        confluenceDocs: [
          {
            ari: 'ari:cloud:confluence::page/555',
            url: 'https://tochi-3000.atlassian.net/wiki/spaces/SEC/pages/555',
            title: 'Security & Architecture FAQ',
            excerpt: '',
            lastUpdatedAt: null,
            owner: null
          },
          {
            ari: 'ari:cloud:confluence:c1:page/555',
            url: 'https://tochi-3000.atlassian.net/wiki/spaces/SEC/pages/555',
            title: 'Security & Architecture FAQ',
            excerpt: 'SSO roadmap tracked in TO-1.',
            lastUpdatedAt: new Date().toISOString(),
            owner: 'Morgan Security'
          }
        ],
        loomTranscripts: [],
        roadmapItems: [
          {
            ari: 'ari:cloud:jira:c1:issue/2001',
            key: 'TO-1',
            url: 'https://tochi-3000.atlassian.net/browse/TO-1',
            summary: 'Enterprise SSO v2',
            status: 'To Do',
            dueDate: '2027-03-31',
            sprintEndDate: null,
            goalTargetDate: null,
            assigneeAccountId: null,
            assigneeDisplayName: null
          }
        ],
        candidateSmes: [],
        providerHealth: 'FALLBACK_MODE',
        diagnostics: {
          twgAttempted: true,
          twgSilentOmissionDetected: true,
          fallbackUsed: true,
          latencyMs: 12,
          warnings: []
        }
      })
    };

    const res = await runDeterministicFallbackScan(
      { issueKey: 'DEAL-30', runId: run.id, maxRows: 10, accountId: 'acct-sales' },
      { repo, contextProvider: provider, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.conflictsFound).toBe(1);

    const citations = [...repo.citations.values()].filter((c) => c.question_id === 'q-block-1');
    const confluenceCitations = citations.filter((c) => c.source_type === 'CONFLUENCE');
    const jiraCitations = citations.filter((c) => c.source_type === 'JIRA');
    expect(confluenceCitations).toHaveLength(1);
    expect(confluenceCitations[0]?.excerpt).toBe('SSO roadmap tracked in TO-1.');
    expect(jiraCitations).toHaveLength(1);
    expect(jiraCitations[0]?.title).toContain('TO-1');
    expect(jiraCitations[0]?.source_url).toBe('https://tochi-3000.atlassian.net/browse/TO-1');
  });
});
