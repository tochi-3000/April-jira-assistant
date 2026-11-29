import { describe, expect, it, beforeEach } from 'vitest';
import { AsyncEvent, InvocationError, InvocationErrorCode } from '@forge/events';
import { formatLogLine, sanitizeLogContext } from '../src/config/logger';
import {
  handleLifecycleMigrationTrigger,
  handleSchemaMigrationConsumer,
  MigrationQueueLike,
  SchemaMigrationEventBody
} from '../src/consumers/schemaMigrationConsumer';
import {
  createSqlMigrationRunner,
  ensureMigrated,
  MigrationRunnerLike,
  resetMigrationGuardForTesting,
  runSchemaMigrations,
  SCHEMA_MIGRATIONS
} from '../src/db/migrations';
import { normalizePagination, RfpRepository } from '../src/db/rfpRepository';
import {
  ApprovalAuditLogRecord,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  RepositoryError,
  Result,
  RfpCitationRecord,
  RfpQuestionRecord,
  RfpRunRecord,
  SqlExecutor,
  SqlPreparedStatement,
  UpdateQueryResponse
} from '../src/db/types';

interface RecordedQuery {
  kind: 'ddl' | 'prepare';
  query: string;
  params: unknown[];
}

function makeUpdateResult(affectedRows: number): Result<UpdateQueryResponse> {
  return {
    rows: {
      affectedRows,
      fieldCount: 0,
      info: '',
      insertId: 0,
      serverStatus: 2,
      warningStatus: 0
    }
  };
}

class InMemoryForgeSqlExecutor implements SqlExecutor {
  readonly recorded: RecordedQuery[] = [];
  readonly migrations: Array<{ id: number; name: string; migratedAt: Date }> = [];
  readonly tables = new Set<string>();
  readonly runs = new Map<string, RfpRunRecord>();
  readonly questions = new Map<string, RfpQuestionRecord>();
  readonly citations = new Map<string, RfpCitationRecord>();
  readonly auditLogs = new Map<string, ApprovalAuditLogRecord>();
  private migrationSeq = 1;
  private nowTick = 1_700_000_000_000;

  private nextIso(): string {
    this.nowTick += 1000;
    return new Date(this.nowTick).toISOString();
  }

  async executeDDL<T>(query: string): Promise<Result<T>> {
    this.recorded.push({ kind: 'ddl', query, params: [] });

    if (/CREATE TABLE IF NOT EXISTS __migrations/i.test(query)) {
      this.tables.add('__migrations');
      return { rows: [] as unknown as Result<T>['rows'] };
    }

    if (/SELECT id, name, migratedAt FROM __migrations/i.test(query)) {
      return {
        rows: [...this.migrations] as unknown as Result<T>['rows']
      };
    }

    const createMatch = /CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/i.exec(query);
    if (createMatch?.[1]) {
      this.tables.add(createMatch[1]);
      return { rows: [] as unknown as Result<T>['rows'] };
    }

    throw new Error(`Unsupported DDL in mock executor: ${query}`);
  }

  prepare<T>(query: string): SqlPreparedStatement<T> {
    let boundParams: unknown[] = [];
    const statement: SqlPreparedStatement<T> = {
      bindParams: (...args: unknown[]) => {
        boundParams = args;
        return statement;
      },
      execute: async (): Promise<Result<T>> => {
        this.recorded.push({ kind: 'prepare', query, params: [...boundParams] });
        return this.executePrepared<T>(query, boundParams);
      }
    };
    return statement;
  }

  private async executePrepared<T>(query: string, params: unknown[]): Promise<Result<T>> {
    const normalized = query.replace(/\s+/g, ' ').trim();

    if (/^INSERT INTO __migrations \(name\) VALUES \(\?\)/i.test(normalized)) {
      const name = String(params[0]);
      this.migrations.push({
        id: this.migrationSeq++,
        name,
        migratedAt: new Date(this.nextIso())
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^INSERT INTO rfp_runs/i.test(normalized)) {
      const [
        id,
        issueKey,
        idempotencyKey,
        attachmentId,
        fileName,
        status,
        twgHealth,
        totalRows,
        errorMessage,
        createdBy
      ] = params as [
        string,
        string,
        string,
        string | null,
        string,
        RfpRunRecord['status'],
        RfpRunRecord['twg_health'],
        number,
        string | null,
        string
      ];

      for (const existing of this.runs.values()) {
        if (existing.idempotency_key === idempotencyKey) {
          const err = new Error(
            `Duplicate entry '${idempotencyKey}' for key 'uq_rfp_runs_idempotency'`
          ) as Error & { code?: string };
          err.code = 'ER_DUP_ENTRY';
          throw err;
        }
      }

      const ts = this.nextIso();
      this.runs.set(id, {
        id,
        issue_key: issueKey,
        idempotency_key: idempotencyKey,
        attachment_id: attachmentId,
        file_name: fileName,
        status,
        twg_health: twgHealth,
        total_rows: totalRows,
        error_message: errorMessage,
        created_by: createdBy,
        created_at: ts,
        updated_at: ts
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^SELECT .+ FROM rfp_runs WHERE id = \?/i.test(normalized)) {
      const id = String(params[0]);
      const found = this.runs.get(id);
      return { rows: (found ? [found] : []) as unknown as Result<T>['rows'] };
    }

    if (/^SELECT .+ FROM rfp_runs WHERE idempotency_key = \?/i.test(normalized)) {
      const key = String(params[0]);
      const found = [...this.runs.values()].find((r) => r.idempotency_key === key);
      return { rows: (found ? [found] : []) as unknown as Result<T>['rows'] };
    }

    if (/^SELECT .+ FROM rfp_runs WHERE issue_key = \?/i.test(normalized)) {
      const [issueKey, limit, offset] = params as [string, number, number];
      const matches = [...this.runs.values()]
        .filter((r) => r.issue_key === issueKey)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^UPDATE rfp_runs SET/i.test(normalized)) {
      const [status, twgHealth, totalRows, hasErrFlag, errorMessage, runId] = params as [
        RfpRunRecord['status'],
        RfpRunRecord['twg_health'] | null,
        number | null,
        number,
        string | null,
        string
      ];
      const existing = this.runs.get(runId);
      if (!existing) {
        return makeUpdateResult(0) as unknown as Result<T>;
      }
      this.runs.set(runId, {
        ...existing,
        status,
        twg_health: twgHealth ?? existing.twg_health,
        total_rows: totalRows ?? existing.total_rows,
        error_message: hasErrFlag === 1 ? errorMessage : existing.error_message,
        updated_at: this.nextIso()
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^INSERT IGNORE INTO rfp_questions/i.test(normalized)) {
      const stride = 6;
      let inserted = 0;
      for (let i = 0; i < params.length; i += stride) {
        const [id, runId, rowIndex, category, questionText, requestedDate] = params.slice(
          i,
          i + stride
        ) as [string, string, number, string | null, string, string | null];

        const duplicateRow = [...this.questions.values()].some(
          (q) => q.run_id === runId && q.row_index === rowIndex
        );
        if (duplicateRow || this.questions.has(id)) {
          continue;
        }

        this.questions.set(id, {
          id,
          run_id: runId,
          row_index: rowIndex,
          category,
          question_text: questionText,
          requested_date: requestedDate,
          draft_answer: null,
          confidence_level: null,
          confidence_score: null,
          conflict_flag: false,
          conflict_detail: null,
          status: 'PENDING',
          escalation_issue_key: null,
          escalation_sme_id: null,
          version: 1,
          updated_at: this.nextIso()
        });
        inserted += 1;
      }
      return makeUpdateResult(inserted) as unknown as Result<T>;
    }

    if (/^SELECT version FROM rfp_questions WHERE id = \?/i.test(normalized)) {
      const q = this.questions.get(String(params[0]));
      return {
        rows: (q ? [{ version: q.version }] : []) as unknown as Result<T>['rows']
      };
    }

    if (/^SELECT .+ FROM rfp_questions WHERE id = \?/i.test(normalized)) {
      const q = this.questions.get(String(params[0]));
      return { rows: (q ? [q] : []) as unknown as Result<T>['rows'] };
    }

    if (/^SELECT .+ FROM rfp_questions WHERE run_id = \? AND status = \?/i.test(normalized)) {
      const [runId, status, limit, offset] = params as [
        string,
        RfpQuestionRecord['status'],
        number,
        number
      ];
      const matches = [...this.questions.values()]
        .filter((q) => q.run_id === runId && q.status === status)
        .sort((a, b) => a.row_index - b.row_index)
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^SELECT .+ FROM rfp_questions WHERE run_id = \?/i.test(normalized)) {
      const [runId, limit, offset] = params as [string, number, number];
      const matches = [...this.questions.values()]
        .filter((q) => q.run_id === runId)
        .sort((a, b) => a.row_index - b.row_index)
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^UPDATE rfp_questions SET draft_answer = \?, confidence_level = \?/i.test(normalized)) {
      const [
        draftAnswer,
        confidenceLevel,
        confidenceScore,
        conflictFlag,
        conflictDetail,
        status,
        questionId,
        expectedVersion
      ] = params as [
        string,
        RfpQuestionRecord['confidence_level'],
        number,
        boolean,
        string | null,
        RfpQuestionRecord['status'],
        string,
        number
      ];

      const existing = this.questions.get(questionId);
      if (!existing || existing.version !== expectedVersion) {
        return makeUpdateResult(0) as unknown as Result<T>;
      }

      this.questions.set(questionId, {
        ...existing,
        draft_answer: draftAnswer,
        confidence_level: confidenceLevel,
        confidence_score: confidenceScore,
        conflict_flag: Boolean(conflictFlag),
        conflict_detail: conflictDetail,
        status,
        version: existing.version + 1,
        updated_at: this.nextIso()
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^UPDATE rfp_questions SET draft_answer = COALESCE\(\?, draft_answer\), status = 'APPROVED'/i.test(normalized)) {
      const [draftAnswer, questionId, expectedVersion] = params as [
        string | null,
        string,
        number
      ];
      const existing = this.questions.get(questionId);
      if (!existing || existing.version !== expectedVersion) {
        return makeUpdateResult(0) as unknown as Result<T>;
      }

      this.questions.set(questionId, {
        ...existing,
        draft_answer: draftAnswer ?? existing.draft_answer,
        status: 'APPROVED',
        version: existing.version + 1,
        updated_at: this.nextIso()
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^UPDATE rfp_questions SET status = 'ESCALATED'/i.test(normalized)) {
      const [escalationIssueKey, escalationSmeId, questionId, expectedVersion] = params as [
        string,
        string | null,
        string,
        number
      ];
      const existing = this.questions.get(questionId);
      if (!existing || existing.version !== expectedVersion) {
        return makeUpdateResult(0) as unknown as Result<T>;
      }

      this.questions.set(questionId, {
        ...existing,
        status: 'ESCALATED',
        escalation_issue_key: escalationIssueKey,
        escalation_sme_id: escalationSmeId,
        version: existing.version + 1,
        updated_at: this.nextIso()
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^DELETE FROM rfp_citations WHERE question_id = \?/i.test(normalized)) {
      const questionId = String(params[0]);
      let deleted = 0;
      for (const [id, citation] of this.citations.entries()) {
        if (citation.question_id === questionId) {
          this.citations.delete(id);
          deleted += 1;
        }
      }
      return makeUpdateResult(deleted) as unknown as Result<T>;
    }

    if (/^INSERT INTO rfp_citations/i.test(normalized)) {
      const stride = 10;
      let inserted = 0;
      for (let i = 0; i < params.length; i += stride) {
        const [
          id,
          questionId,
          runId,
          sourceType,
          sourceAri,
          sourceUrl,
          title,
          excerpt,
          timestampSec,
          sourceUpdatedAt
        ] = params.slice(i, i + stride) as [
          string,
          string,
          string,
          RfpCitationRecord['source_type'],
          string,
          string,
          string,
          string | null,
          number | null,
          string | null
        ];

        this.citations.set(id, {
          id,
          question_id: questionId,
          run_id: runId,
          source_type: sourceType,
          source_ari: sourceAri,
          source_url: sourceUrl,
          title,
          excerpt,
          timestamp_sec: timestampSec,
          source_updated_at: sourceUpdatedAt,
          created_at: this.nextIso()
        });
        inserted += 1;
      }
      return makeUpdateResult(inserted) as unknown as Result<T>;
    }

    if (/^SELECT .+ FROM rfp_citations WHERE question_id = \?/i.test(normalized)) {
      const [questionId, limit, offset] = params as [string, number, number];
      const matches = [...this.citations.values()]
        .filter((c) => c.question_id === questionId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^INSERT INTO approval_audit_log/i.test(normalized)) {
      const [id, runId, questionId, actorAccountId, action, previousStatus, newStatus, note] =
        params as [
          string,
          string,
          string,
          string,
          string,
          string | null,
          string,
          string | null
        ];

      this.auditLogs.set(id, {
        id,
        run_id: runId,
        question_id: questionId,
        actor_account_id: actorAccountId,
        action,
        previous_status: previousStatus,
        new_status: newStatus,
        note,
        created_at: this.nextIso()
      });
      return makeUpdateResult(1) as unknown as Result<T>;
    }

    if (/^SELECT .+ FROM approval_audit_log WHERE run_id = \?/i.test(normalized)) {
      const [runId, limit, offset] = params as [string, number, number];
      const matches = [...this.auditLogs.values()]
        .filter((a) => a.run_id === runId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^DELETE FROM rfp_citations WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      let deleted = 0;
      for (const [id, c] of this.citations.entries()) {
        if (c.run_id === runId) {
          this.citations.delete(id);
          deleted += 1;
        }
      }
      return makeUpdateResult(deleted) as unknown as Result<T>;
    }

    if (/^DELETE FROM approval_audit_log WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      let deleted = 0;
      for (const [id, a] of this.auditLogs.entries()) {
        if (a.run_id === runId) {
          this.auditLogs.delete(id);
          deleted += 1;
        }
      }
      return makeUpdateResult(deleted) as unknown as Result<T>;
    }

    if (/^DELETE FROM rfp_questions WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      let deleted = 0;
      for (const [id, q] of this.questions.entries()) {
        if (q.run_id === runId) {
          this.questions.delete(id);
          deleted += 1;
        }
      }
      return makeUpdateResult(deleted) as unknown as Result<T>;
    }

    if (/^DELETE FROM rfp_runs WHERE id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      const existed = this.runs.delete(runId);
      return makeUpdateResult(existed ? 1 : 0) as unknown as Result<T>;
    }

    throw new Error(`Unsupported prepared query in mock executor: ${normalized}`);
  }
}

describe('Phase 1: Schema DDL & Idempotent Migrations', () => {
  beforeEach(() => {
    resetMigrationGuardForTesting();
  });

  it('defines 4 single-statement CREATE TABLE IF NOT EXISTS migrations without foreign keys', () => {
    expect(SCHEMA_MIGRATIONS).toHaveLength(4);
    for (const migration of SCHEMA_MIGRATIONS) {
      expect(migration.statement).toMatch(/^CREATE TABLE IF NOT EXISTS\s+/i);
      expect(migration.statement).not.toMatch(/FOREIGN KEY/i);
      expect(migration.statement).not.toContain(';');
    }
  });

  it('applies all 4 migrations on fresh install and 0 on upgrade re-run', async () => {
    const db = new InMemoryForgeSqlExecutor();
    const runner = createSqlMigrationRunner(db);

    const first = await runSchemaMigrations(runner);
    expect(first.applied).toEqual([
      'v001_create_rfp_runs',
      'v002_create_rfp_questions',
      'v003_create_rfp_citations',
      'v004_create_approval_audit_log'
    ]);
    expect(db.tables.has('rfp_runs')).toBe(true);
    expect(db.tables.has('rfp_questions')).toBe(true);
    expect(db.tables.has('rfp_citations')).toBe(true);
    expect(db.tables.has('approval_audit_log')).toBe(true);

    const second = await runSchemaMigrations(runner);
    expect(second.applied).toEqual([]);
  });

  it('deduplicates concurrent ensureMigrated calls and recovers after transient failure', async () => {
    let runCount = 0;
    let shouldFail = true;

    const flakyRunner: MigrationRunnerLike = {
      enqueue: () => flakyRunner,
      list: async () => [],
      run: async () => {
        runCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (shouldFail) {
          throw new Error('TiDB connection transient timeout');
        }
        return ['v001_create_rfp_runs'];
      }
    };

    await expect(
      Promise.all([ensureMigrated(flakyRunner), ensureMigrated(flakyRunner)])
    ).rejects.toThrow('TiDB connection transient timeout');
    expect(runCount).toBe(1);

    shouldFail = false;
    const [firstSuccess, secondSuccess] = await Promise.all([
      ensureMigrated(flakyRunner),
      ensureMigrated(flakyRunner)
    ]);
    expect(firstSuccess).toEqual(['v001_create_rfp_runs']);
    expect(secondSuccess).toEqual(['v001_create_rfp_runs']);
    expect(runCount).toBe(2);
  });
});

describe('Phase 1: Lifecycle Trigger & Async Migration Consumer', () => {
  beforeEach(() => {
    resetMigrationGuardForTesting();
  });

  it('enqueues lifecycle migration with concurrency limit 1', async () => {
    const pushedEvents: unknown[] = [];
    const queue: MigrationQueueLike = {
      push: async (events) => {
        pushedEvents.push(events);
        return { jobId: 'job-mig-1' };
      }
    };

    const result = await handleLifecycleMigrationTrigger(
      { eventType: 'avi:forge:installed:app' },
      { queue }
    );

    expect(result).toEqual({ mode: 'queued', jobId: 'job-mig-1' });
    expect(pushedEvents).toHaveLength(1);
    expect(pushedEvents[0]).toMatchObject({
      body: { triggerEvent: 'avi:forge:installed:app' },
      concurrency: { key: 'schema-migration', limit: 1 }
    });
  });

  it('falls back to inline ensureMigrated when queueing fails', async () => {
    const db = new InMemoryForgeSqlExecutor();
    const runner = createSqlMigrationRunner(db);
    const brokenQueue: MigrationQueueLike = {
      push: async () => {
        throw new Error('Queue service unavailable');
      }
    };

    const result = await handleLifecycleMigrationTrigger(
      { eventType: 'avi:forge:upgraded:app' },
      { queue: brokenQueue, runner }
    );

    expect(result.mode).toBe('inline_fallback');
    expect(result.applied).toHaveLength(4);
    expect(db.tables.has('rfp_runs')).toBe(true);
  });

  it('returns InvocationError with FUNCTION_RETRY_REQUEST when consumer fails', async () => {
    const failingRunner: MigrationRunnerLike = {
      enqueue: () => failingRunner,
      list: async () => [],
      run: async () => {
        throw new Error('SQL locked');
      }
    };

    const event: AsyncEvent<SchemaMigrationEventBody> = {
      queueName: 'schema-migration-queue',
      jobId: 'job-1',
      eventId: 'evt-1',
      body: {
        triggerEvent: 'avi:forge:installed:app',
        enqueuedAt: new Date().toISOString()
      }
    };

    const outcome = await handleSchemaMigrationConsumer(event, { runner: failingRunner });
    expect(outcome).toEqual({
      _retry: true,
      retryOptions: {
        retryAfter: 15,
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST
      }
    });
  });
});

describe('Phase 1: Parameterized Binding, Optimistic Locking & Cascade Delete', () => {
  it('binds SQL-injection strings exclusively as parameters and chunks >25 inserts', async () => {
    const db = new InMemoryForgeSqlExecutor();
    const repo = new RfpRepository(db);

    const maliciousText = `'; DROP TABLE rfp_runs; -- " OR 1=1`;
    const run = await repo.createRun({
      id: 'run-1',
      issueKey: 'DEAL-101',
      idempotencyKey: 'DEAL-101:att-1',
      fileName: 'enterprise-rfp.csv',
      createdBy: 'acct-user-1'
    });

    expect(run.status).toBe('PARSING');

    // Duplicate idempotencyKey rejects cleanly with typed DUPLICATE_IDEMPOTENCY_KEY
    await expect(
      repo.createRun({
        issueKey: 'DEAL-101',
        idempotencyKey: 'DEAL-101:att-1',
        fileName: 'enterprise-rfp.csv',
        createdBy: 'acct-user-1'
      })
    ).rejects.toMatchObject({
      name: 'RepositoryError',
      code: 'DUPLICATE_IDEMPOTENCY_KEY'
    } satisfies Partial<RepositoryError>);

    // 30 rows should chunk into 25 + 5
    const rows = Array.from({ length: 30 }, (_, idx) => ({
      rowIndex: idx + 1,
      category: idx === 0 ? 'Security' : null,
      questionText: idx === 0 ? maliciousText : `Question ${idx + 1}`,
      requestedDate: idx === 0 ? '2027-03-31' : null
    }));

    const batchRes = await repo.insertQuestionsBatch(run.id, rows);
    expect(batchRes.insertedCount).toBe(30);

    const insertQueries = db.recorded.filter(
      (q) => q.kind === 'prepare' && q.query.startsWith('INSERT IGNORE INTO rfp_questions')
    );
    expect(insertQueries).toHaveLength(2);
    for (const q of insertQueries) {
      expect(q.query).not.toContain('DROP TABLE');
      expect(q.query).not.toContain('OR 1=1');
    }
    expect(insertQueries[0]?.params).toContain(maliciousText);
  });

  it('enforces optimistic locking across draft, approve, and escalate without side effects on conflict', async () => {
    const db = new InMemoryForgeSqlExecutor();
    const repo = new RfpRepository(db);

    const run = await repo.createRun({
      id: 'run-opt-1',
      issueKey: 'DEAL-202',
      idempotencyKey: 'DEAL-202:att-9',
      fileName: 'sec.csv',
      createdBy: 'acct-sales'
    });

    await repo.insertQuestionsBatch(run.id, [
      { id: 'q-1', rowIndex: 1, category: 'Security', questionText: 'Do you have SOC 2?' },
      { id: 'q-2', rowIndex: 2, category: 'Legal', questionText: 'Custom DPA?' }
    ]);

    // First draft succeeds and increments version 1 -> 2
    const draftOk = await repo.updateQuestionDraftOptimistic({
      questionId: 'q-1',
      expectedVersion: 1,
      draftAnswer: 'Yes, SOC 2 Type II certified.',
      confidenceLevel: 'HIGH',
      confidenceScore: 90,
      conflictFlag: false,
      actorAccountId: 'rovo-agent',
      citations: [
        {
          id: 'cit-1',
          sourceType: 'CONFLUENCE',
          sourceAri: 'ari:cloud:confluence::page/1',
          sourceUrl: 'https://example.atlassian.net/wiki/pages/1',
          title: 'SOC 2 Report'
        }
      ]
    });

    expect(draftOk.ok).toBe(true);
    if (draftOk.ok) {
      expect(draftOk.data.version).toBe(2);
      expect(draftOk.data.status).toBe('DRAFTED');
    }

    const auditCountBeforeConflict = db.auditLogs.size;
    const citationCountBeforeConflict = db.citations.size;

    // Stale draft attempt with version 1 fails without writing citations or audit log
    const staleDraft = await repo.updateQuestionDraftOptimistic({
      questionId: 'q-1',
      expectedVersion: 1,
      draftAnswer: 'Overwrite attempt',
      confidenceLevel: 'LOW',
      confidenceScore: 10,
      conflictFlag: false,
      actorAccountId: 'stale-actor',
      citations: [
        {
          id: 'cit-stale',
          sourceType: 'JIRA',
          sourceAri: 'ari:cloud:jira::issue/1',
          sourceUrl: 'https://example.atlassian.net/browse/DEAL-1',
          title: 'Should not persist'
        }
      ]
    });

    expect(staleDraft).toEqual({
      ok: false,
      code: 'CONFLICT_STALE_VERSION',
      message: expect.stringContaining('expected 1, found 2'),
      expectedVersion: 1,
      currentVersion: 2
    });
    expect(db.auditLogs.size).toBe(auditCountBeforeConflict);
    expect(db.citations.size).toBe(citationCountBeforeConflict);

    // Stale approval fails, current version 2 succeeds (2 -> 3)
    const staleApprove = await repo.approveQuestionOptimistic({
      questionId: 'q-1',
      expectedVersion: 1,
      actorAccountId: 'human-reviewer'
    });
    expect(staleApprove.ok).toBe(false);
    if (!staleApprove.ok && staleApprove.code === 'CONFLICT_STALE_VERSION') {
      expect(staleApprove.currentVersion).toBe(2);
    }

    const approveOk = await repo.approveQuestionOptimistic({
      questionId: 'q-1',
      expectedVersion: 2,
      actorAccountId: 'human-reviewer',
      note: 'Verified SOC 2 link'
    });
    expect(approveOk.ok).toBe(true);
    if (approveOk.ok) {
      expect(approveOk.data.status).toBe('APPROVED');
      expect(approveOk.data.version).toBe(3);
    }

    // Missing question returns NOT_FOUND
    const missingEscalate = await repo.escalateQuestionOptimistic({
      questionId: 'does-not-exist',
      expectedVersion: 1,
      escalationIssueKey: 'DEAL-203',
      actorAccountId: 'rovo-agent'
    });
    expect(missingEscalate).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      message: expect.stringContaining('does-not-exist')
    });

    // Valid escalate increments version 1 -> 2
    const escalateOk = await repo.escalateQuestionOptimistic({
      questionId: 'q-2',
      expectedVersion: 1,
      escalationIssueKey: 'DEAL-203',
      escalationSmeId: 'sme-legal-1',
      actorAccountId: 'rovo-agent'
    });
    expect(escalateOk.ok).toBe(true);
    if (escalateOk.ok) {
      expect(escalateOk.data.status).toBe('ESCALATED');
      expect(escalateOk.data.version).toBe(2);
    }
  });

  it('cascades deletes in strict child-to-parent order', async () => {
    const db = new InMemoryForgeSqlExecutor();
    const repo = new RfpRepository(db);

    await repo.createRun({
      id: 'run-del-1',
      issueKey: 'DEAL-300',
      idempotencyKey: 'DEAL-300:att-1',
      fileName: 'rfp.xlsx',
      createdBy: 'acct-1'
    });
    await repo.insertQuestionsBatch('run-del-1', [
      { id: 'q-del-1', rowIndex: 1, questionText: 'SSO supported?' }
    ]);
    await repo.updateQuestionDraftOptimistic({
      questionId: 'q-del-1',
      expectedVersion: 1,
      draftAnswer: 'Yes.',
      confidenceLevel: 'HIGH',
      confidenceScore: 85,
      conflictFlag: false,
      actorAccountId: 'agent',
      citations: [
        {
          sourceType: 'LOOM',
          sourceAri: 'ari:cloud:loom::video/1',
          sourceUrl: 'https://loom.com/share/1',
          title: 'SSO Demo',
          timestampSec: 42
        }
      ]
    });

    db.recorded.length = 0;
    const deleted = await repo.deleteRunCascade('run-del-1');

    expect(deleted).toEqual({
      runId: 'run-del-1',
      deletedCitations: 1,
      deletedAuditLogs: 1,
      deletedQuestions: 1,
      deletedRuns: 1
    });

    const deleteStatements = db.recorded
      .filter((entry) => entry.kind === 'prepare' && entry.query.startsWith('DELETE FROM'))
      .map((entry) => entry.query);

    expect(deleteStatements).toEqual([
      'DELETE FROM rfp_citations WHERE run_id = ?',
      'DELETE FROM approval_audit_log WHERE run_id = ?',
      'DELETE FROM rfp_questions WHERE run_id = ?',
      'DELETE FROM rfp_runs WHERE id = ?'
    ]);
  });

  it('clamps pagination bounds and computes hasMore via limit + 1', async () => {
    expect(normalizePagination()).toEqual({ limit: DEFAULT_PAGE_LIMIT, offset: 0 });
    expect(normalizePagination({ limit: 999, offset: -12 })).toEqual({
      limit: MAX_PAGE_LIMIT,
      offset: 0
    });
    expect(normalizePagination({ limit: 0, offset: 5 })).toEqual({ limit: 1, offset: 5 });

    const db = new InMemoryForgeSqlExecutor();
    const repo = new RfpRepository(db);
    await repo.createRun({
      id: 'run-page-1',
      issueKey: 'DEAL-400',
      idempotencyKey: 'DEAL-400:att-1',
      fileName: 'page.csv',
      createdBy: 'acct-1'
    });
    await repo.insertQuestionsBatch(
      'run-page-1',
      Array.from({ length: 5 }, (_, i) => ({
        rowIndex: i + 1,
        questionText: `Q${i + 1}`
      }))
    );

    const page1 = await repo.listQuestionsByRun('run-page-1', { limit: 2, offset: 0 });
    expect(page1.items.map((q) => q.row_index)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);

    const page3 = await repo.listQuestionsByRun('run-page-1', { limit: 2, offset: 4 });
    expect(page3.items.map((q) => q.row_index)).toEqual([5]);
    expect(page3.hasMore).toBe(false);
  });
});

describe('Phase 1: Structured Logger PII Redaction & Byte Ceiling', () => {
  it('redacts sensitive keys and inline email addresses', () => {
    const sanitized = sanitizeLogContext({
      issueKey: 'DEAL-9',
      runId: 'run-9',
      durationMs: 42,
      errorCode: null,
      authorization: 'Bearer secret-token',
      userEmail: 'buyer@enterprise.com',
      note: 'Contact security@vendor.io for SOC 2 report'
    });

    expect(sanitized.authorization).toBe('[redacted]');
    expect(sanitized.userEmail).toBe('[redacted]');
    expect(sanitized.note).toBe('Contact [redacted-email] for SOC 2 report');
    expect(sanitized.issueKey).toBe('DEAL-9');
    expect(sanitized.runId).toBe('run-9');
  });

  it('caps single-line JSON output at 4096 bytes while preserving key telemetry fields', () => {
    const context: Record<string, unknown> = {
      issueKey: 'DEAL-500',
      runId: 'run-500',
      durationMs: 123,
      errorCode: 'PAYLOAD_LARGE'
    };
    for (let i = 0; i < 16; i += 1) {
      context[`field_${i}`] = 'a'.repeat(450);
    }

    const line = formatLogLine('warn', 'oversized_event', context);
    expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(4096);

    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.event).toBe('oversized_event');
    expect(parsed.issueKey).toBe('DEAL-500');
    expect(parsed.runId).toBe('run-500');
    expect(parsed.durationMs).toBe(123);
    expect(parsed.errorCode).toBe('PAYLOAD_LARGE');
    expect(parsed.truncated).toBe(true);
  });
});
