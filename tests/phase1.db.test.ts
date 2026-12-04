import { describe, expect, it, beforeEach, vi } from 'vitest';
import { AsyncEvent, InvocationError, InvocationErrorCode } from '@forge/events';
import { formatLogLine, logger, sanitizeLogContext } from '../src/config/logger';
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
import {
  formatLimitOffsetClause,
  normalizePagination,
  RfpRepository,
  toMySqlUtcTimestamp
} from '../src/db/rfpRepository';
import {
  ApprovalAuditLogRecord,
  DealCommitmentRecord,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  RepositoryError,
  Result,
  RfpCitationRecord,
  RfpQuestionRecord,
  RfpRetrievedEvidenceRecord,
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

const MYSQL_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function assertMySqlTimestampOrNull(value: string | null, context: string): void {
  if (value !== null && !MYSQL_TIMESTAMP_RE.test(value)) {
    throw new Error(`Error 1292: Incorrect datetime value '${value}' for ${context}`);
  }
}

class InMemoryForgeSqlExecutor implements SqlExecutor {
  readonly recorded: RecordedQuery[] = [];
  readonly migrations: Array<{ id: number; name: string; migratedAt: Date }> = [];
  readonly tables = new Set<string>();
  readonly columns = new Map<string, Set<string>>();
  readonly indexes = new Set<string>();
  readonly runs = new Map<string, RfpRunRecord>();
  readonly questions = new Map<string, RfpQuestionRecord>();
  readonly citations = new Map<string, RfpCitationRecord>();
  readonly retrievedEvidence = new Map<string, RfpRetrievedEvidenceRecord>();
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

    const alterMatch = /ALTER TABLE\s+([a-zA-Z0-9_]+)\s+ADD COLUMN\s+([a-zA-Z0-9_]+)/i.exec(
      query
    );
    if (alterMatch?.[1] && alterMatch[2]) {
      const cols = this.columns.get(alterMatch[1]) ?? new Set<string>();
      cols.add(alterMatch[2]);
      this.columns.set(alterMatch[1], cols);
      return { rows: [] as unknown as Result<T>['rows'] };
    }

    const indexMatch = /CREATE INDEX\s+([a-zA-Z0-9_]+)\s+ON/i.exec(query);
    if (indexMatch?.[1]) {
      this.indexes.add(indexMatch[1]);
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

  private parseLimitOffset(normalized: string): { limit: number; offset: number } {
    const match = /\bLIMIT\s+(\d+)\s+OFFSET\s+(\d+)\s*$/i.exec(normalized);
    if (!match?.[1] || !match?.[2]) {
      throw new Error(`Missing literal LIMIT/OFFSET clause in paginated query: ${normalized}`);
    }
    return {
      limit: Number.parseInt(match[1], 10),
      offset: Number.parseInt(match[2], 10)
    };
  }

  private async executePrepared<T>(query: string, params: unknown[]): Promise<Result<T>> {
    const normalized = query.replace(/\s+/g, ' ').trim();

    if (/\b(LIMIT|OFFSET)\s+\?/i.test(normalized)) {
      const err = new Error('Unknown SQL execution error') as Error & {
        code?: string;
        context?: { debug?: Record<string, unknown>; queryType?: string };
      };
      err.code = 'SQL_EXECUTION_ERROR';
      err.context = {
        queryType: 'select',
        debug: {
          code: 'ER_PARSE_ERROR',
          errno: 1064,
          sqlMessage: 'Forge SQL does not support parameter placeholders in LIMIT or OFFSET'
        }
      };
      throw err;
    }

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
      const issueKey = String(params[0]);
      const { limit, offset } = this.parseLimitOffset(normalized);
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
          blocking_item_key: null,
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

    if (/^SELECT COUNT\(\*\) AS total FROM rfp_questions WHERE run_id = \? AND status = \?/i.test(normalized)) {
      const [runId, status] = params as [string, RfpQuestionRecord['status']];
      const total = [...this.questions.values()].filter(
        (q) => q.run_id === runId && q.status === status
      ).length;
      return { rows: [{ total }] as unknown as Result<T>['rows'] };
    }

    if (/^SELECT COUNT\(\*\) AS total FROM rfp_questions WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      const total = [...this.questions.values()].filter((q) => q.run_id === runId).length;
      return { rows: [{ total }] as unknown as Result<T>['rows'] };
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
      const [runId, status] = params as [string, RfpQuestionRecord['status']];
      const { limit, offset } = this.parseLimitOffset(normalized);
      const matches = [...this.questions.values()]
        .filter((q) => q.run_id === runId && q.status === status)
        .sort((a, b) => a.row_index - b.row_index)
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^SELECT .+ FROM rfp_questions WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      const { limit, offset } = this.parseLimitOffset(normalized);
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
        blockingItemKey,
        status,
        questionId,
        expectedVersion
      ] = params as [
        string,
        RfpQuestionRecord['confidence_level'],
        number,
        number | boolean,
        string | null,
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
        blocking_item_key: blockingItemKey,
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

    if (/^UPDATE rfp_questions SET conflict_flag = \?, conflict_detail = \?, blocking_item_key = \?/i.test(normalized)) {
      const [conflictFlag, conflictDetail, blockingItemKey, questionId] = params as [
        number | boolean,
        string | null,
        string | null,
        string
      ];
      const existing = this.questions.get(questionId);
      if (!existing || existing.status === 'APPROVED') {
        return makeUpdateResult(0) as unknown as Result<T>;
      }

      this.questions.set(questionId, {
        ...existing,
        conflict_flag: Boolean(conflictFlag),
        conflict_detail: conflictDetail,
        blocking_item_key: blockingItemKey,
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

        assertMySqlTimestampOrNull(sourceUpdatedAt, 'rfp_citations.source_updated_at');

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

    if (/^SELECT .+ FROM rfp_citations WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      const { limit, offset } = this.parseLimitOffset(normalized);
      const matches = [...this.citations.values()]
        .filter((c) => c.run_id === runId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(offset, offset + limit);
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^DELETE FROM rfp_retrieved_evidence WHERE question_id = \?/i.test(normalized)) {
      const questionId = String(params[0]);
      let deleted = 0;
      for (const [id, ev] of this.retrievedEvidence.entries()) {
        if (ev.question_id === questionId) {
          this.retrievedEvidence.delete(id);
          deleted += 1;
        }
      }
      return makeUpdateResult(deleted) as unknown as Result<T>;
    }

    if (/^INSERT INTO rfp_retrieved_evidence/i.test(normalized)) {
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
          RfpRetrievedEvidenceRecord['source_type'],
          string,
          string,
          string,
          string | null,
          number | null,
          string | null
        ];

        assertMySqlTimestampOrNull(
          sourceUpdatedAt,
          'rfp_retrieved_evidence.source_updated_at'
        );

        this.retrievedEvidence.set(id, {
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
          retrieved_at: this.nextIso()
        });
        inserted += 1;
      }
      return makeUpdateResult(inserted) as unknown as Result<T>;
    }

    if (/^SELECT .+ FROM rfp_retrieved_evidence WHERE question_id = \? AND source_ari IN/i.test(normalized)) {
      const questionId = String(params[0]);
      const aris = new Set(params.slice(1).map((p) => String(p)));
      const matches = [...this.retrievedEvidence.values()].filter(
        (ev) => ev.question_id === questionId && aris.has(ev.source_ari)
      );
      return { rows: matches as unknown as Result<T>['rows'] };
    }

    if (/^SELECT r\.id AS run_id, r\.issue_key, q\.id AS question_id/i.test(normalized)) {
      const activeStatuses = new Set(['READY', 'DRAFTING', 'APPROVED']);
      const isEpicQuery = /q\.blocking_item_key = \?/i.test(normalized);
      const { limit, offset } = this.parseLimitOffset(normalized);
      const matches: DealCommitmentRecord[] = [];

      if (isEpicQuery) {
        const [epicKey] = params as [string, string, string];
        for (const q of this.questions.values()) {
          const run = this.runs.get(q.run_id);
          if (!run || !activeStatuses.has(run.status)) continue;
          const matchesBlocking = q.blocking_item_key === epicKey;
          const matchesCitation = [...this.citations.values()].some(
            (c) =>
              c.question_id === q.id &&
              (c.source_ari.includes(epicKey) || c.source_url.includes(`/browse/${epicKey}`))
          );
          if (matchesBlocking || matchesCitation) {
            matches.push({
              run_id: run.id,
              issue_key: run.issue_key,
              question_id: q.id,
              row_index: q.row_index,
              category: q.category,
              question_text: q.question_text,
              requested_date: q.requested_date,
              status: q.status,
              conflict_flag: q.conflict_flag,
              conflict_detail: q.conflict_detail,
              blocking_item_key: q.blocking_item_key,
              confidence_level: q.confidence_level,
              confidence_score: q.confidence_score
            });
          }
        }
        matches.sort(
          (a, b) =>
            Number(b.conflict_flag) - Number(a.conflict_flag) ||
            a.issue_key.localeCompare(b.issue_key) ||
            a.row_index - b.row_index
        );
        return { rows: matches.slice(offset, offset + limit) as unknown as Result<T>['rows'] };
      }

      const [blockingPattern] = params as [string, string];
      const projectPrefix = blockingPattern.replace(/\\([%_\\])/g, '$1').replace(/%$/, '');
      for (const q of this.questions.values()) {
        const run = this.runs.get(q.run_id);
        if (!run || !activeStatuses.has(run.status)) continue;
        const matchesBlocking = (q.blocking_item_key ?? '').startsWith(projectPrefix);
        const matchesCitation = [...this.citations.values()].some(
          (c) => c.question_id === q.id && c.source_url.includes(`/browse/${projectPrefix}`)
        );
        if (matchesBlocking || matchesCitation) {
          matches.push({
            run_id: run.id,
            issue_key: run.issue_key,
            question_id: q.id,
            row_index: q.row_index,
            category: q.category,
            question_text: q.question_text,
            requested_date: q.requested_date,
            status: q.status,
            conflict_flag: q.conflict_flag,
            conflict_detail: q.conflict_detail,
            blocking_item_key: q.blocking_item_key,
            confidence_level: q.confidence_level,
            confidence_score: q.confidence_score
          });
        }
      }
      matches.sort(
        (a, b) =>
          Number(b.conflict_flag) - Number(a.conflict_flag) ||
          a.issue_key.localeCompare(b.issue_key) ||
          a.row_index - b.row_index
      );
      return { rows: matches.slice(offset, offset + limit) as unknown as Result<T>['rows'] };
    }

    if (/^DELETE FROM rfp_retrieved_evidence WHERE run_id = \?/i.test(normalized)) {
      const runId = String(params[0]);
      let deleted = 0;
      for (const [id, ev] of this.retrievedEvidence.entries()) {
        if (ev.run_id === runId) {
          this.retrievedEvidence.delete(id);
          deleted += 1;
        }
      }
      return makeUpdateResult(deleted) as unknown as Result<T>;
    }

    if (/^SELECT .+ FROM rfp_citations WHERE question_id = \?/i.test(normalized)) {
      const questionId = String(params[0]);
      const { limit, offset } = this.parseLimitOffset(normalized);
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
      const runId = String(params[0]);
      const { limit, offset } = this.parseLimitOffset(normalized);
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

  it('defines 8 single-statement DDL migrations without foreign keys', () => {
    expect(SCHEMA_MIGRATIONS).toHaveLength(8);
    for (const migration of SCHEMA_MIGRATIONS) {
      expect(migration.statement).toMatch(
        /^(CREATE TABLE IF NOT EXISTS|ALTER TABLE|CREATE INDEX)\s+/i
      );
      expect(migration.statement).not.toMatch(/FOREIGN KEY/i);
      expect(migration.statement).not.toContain(';');
    }
  });

  it('applies all 8 migrations on fresh install and 0 on upgrade re-run', async () => {
    const db = new InMemoryForgeSqlExecutor();
    const runner = createSqlMigrationRunner(db);

    const first = await runSchemaMigrations(runner);
    expect(first.applied).toEqual([
      'v001_create_rfp_runs',
      'v002_create_rfp_questions',
      'v003_create_rfp_citations',
      'v004_create_approval_audit_log',
      'v005_add_blocking_item_key_to_questions',
      'v006_add_blocking_item_key_index',
      'v007_add_citations_source_ari_index',
      'v008_create_rfp_retrieved_evidence'
    ]);
    expect(db.tables.has('rfp_runs')).toBe(true);
    expect(db.tables.has('rfp_questions')).toBe(true);
    expect(db.tables.has('rfp_citations')).toBe(true);
    expect(db.tables.has('approval_audit_log')).toBe(true);
    expect(db.tables.has('rfp_retrieved_evidence')).toBe(true);
    expect(db.columns.get('rfp_questions')?.has('blocking_item_key')).toBe(true);
    expect(db.indexes.has('idx_rfp_questions_blocking_item')).toBe(true);
    expect(db.indexes.has('idx_rfp_citations_source_ari')).toBe(true);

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
    expect(result.applied).toHaveLength(8);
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
    await repo.replaceRetrievedEvidence('run-del-1', 'q-del-1', [
      {
        sourceType: 'LOOM',
        sourceAri: 'ari:cloud:loom::video/1',
        sourceUrl: 'https://loom.com/share/1',
        title: 'SSO Demo',
        timestampSec: 42,
        sourceUpdatedAt: '2026-11-10T12:34:56.000Z'
      }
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
          timestampSec: 42,
          sourceUpdatedAt: '2026-11-10T12:34:56.000Z'
        }
      ]
    });

    db.recorded.length = 0;
    const deleted = await repo.deleteRunCascade('run-del-1');

    expect(deleted).toEqual({
      runId: 'run-del-1',
      deletedRetrievedEvidence: 1,
      deletedCitations: 1,
      deletedAuditLogs: 1,
      deletedQuestions: 1,
      deletedRuns: 1
    });

    const deleteStatements = db.recorded
      .filter((entry) => entry.kind === 'prepare' && entry.query.startsWith('DELETE FROM'))
      .map((entry) => entry.query);

    expect(deleteStatements).toEqual([
      'DELETE FROM rfp_retrieved_evidence WHERE run_id = ?',
      'DELETE FROM rfp_citations WHERE run_id = ?',
      'DELETE FROM approval_audit_log WHERE run_id = ?',
      'DELETE FROM rfp_questions WHERE run_id = ?',
      'DELETE FROM rfp_runs WHERE id = ?'
    ]);
  });

  it('normalizes timestamps for TiDB/MySQL and supports evidence verification, status counts, and deal commitments', async () => {
    expect(toMySqlUtcTimestamp('2026-11-10T15:30:45.123Z')).toBe('2026-11-10 15:30:45');
    expect(toMySqlUtcTimestamp('2026-11-10 15:30:45')).toBe('2026-11-10 15:30:45');
    expect(toMySqlUtcTimestamp(new Date('2027-01-02T03:04:05Z'))).toBe('2027-01-02 03:04:05');
    expect(toMySqlUtcTimestamp('1969-12-31T00:00:00Z')).toBeNull();
    expect(toMySqlUtcTimestamp('2039-01-01T00:00:00Z')).toBeNull();
    expect(toMySqlUtcTimestamp('not-a-date')).toBeNull();
    expect(toMySqlUtcTimestamp(null)).toBeNull();

    const db = new InMemoryForgeSqlExecutor();
    const repo = new RfpRepository(db);

    await repo.createRun({
      id: 'run-p4-1',
      issueKey: 'DEAL-501',
      idempotencyKey: 'DEAL-501:att-1',
      fileName: 'acme-rfp.csv',
      status: 'READY',
      createdBy: 'acct-sales'
    });
    await repo.createRun({
      id: 'run-p4-failed',
      issueKey: 'DEAL-502',
      idempotencyKey: 'DEAL-502:att-1',
      fileName: 'broken.csv',
      status: 'FAILED',
      createdBy: 'acct-sales'
    });

    await repo.insertQuestionsBatch('run-p4-1', [
      { id: 'qp4-1', rowIndex: 1, category: 'Security', questionText: 'SAML SSO?', requestedDate: '2027-03-31' },
      { id: 'qp4-2', rowIndex: 2, category: 'Security', questionText: 'SOC 2?' }
    ]);
    await repo.insertQuestionsBatch('run-p4-failed', [
      { id: 'qp4-dead', rowIndex: 1, questionText: 'Should be excluded and deletable' }
    ]);

    expect(await repo.countQuestionsByRunAndStatus('run-p4-1')).toBe(2);
    expect(await repo.countQuestionsByRunAndStatus('run-p4-1', 'PENDING')).toBe(2);

    // Store 28 evidence rows (>25 chunking) and verify anti-hallucination lookup
    const evidenceBatch = Array.from({ length: 28 }, (_, idx) => ({
      sourceType: 'CONFLUENCE' as const,
      sourceAri: `ari:cloud:confluence:c1:page/${idx + 1}`,
      sourceUrl: `https://tochi-3000.atlassian.net/wiki/pages/${idx + 1}`,
      title: `Doc ${idx + 1}`,
      sourceUpdatedAt: '2026-11-15T10:20:30Z'
    }));
    const stored = await repo.replaceRetrievedEvidence('run-p4-1', 'qp4-1', evidenceBatch);
    expect(stored.storedCount).toBe(28);

    const verified = await repo.findRetrievedEvidenceByAris('qp4-1', [
      'ari:cloud:confluence:c1:page/1',
      'ari:cloud:confluence:c1:page/1',
      'ari:cloud:confluence:c1:page/999-hallucinated'
    ]);
    expect(verified).toHaveLength(1);
    expect(verified[0]?.source_ari).toBe('ari:cloud:confluence:c1:page/1');
    expect(verified[0]?.source_updated_at).toBe('2026-11-15 10:20:30');
    expect(await repo.findRetrievedEvidenceByAris('qp4-1', [])).toEqual([]);

    const drafted = await repo.updateQuestionDraftOptimistic({
      questionId: 'qp4-1',
      expectedVersion: 1,
      draftAnswer: 'SAML 2.0 lands 2027-06-29 via ENG-42.',
      confidenceLevel: 'MEDIUM',
      confidenceScore: 59,
      conflictFlag: true,
      conflictDetail: 'ENG-42 slips 90 days.',
      blockingItemKey: 'ENG-42',
      actorAccountId: 'rovo-agent',
      citations: [
        {
          sourceType: 'JIRA',
          sourceAri: 'ari:cloud:jira:c1:issue/10042',
          sourceUrl: 'https://tochi-3000.atlassian.net/browse/ENG-42',
          title: 'ENG-42: Enterprise SSO v2',
          sourceUpdatedAt: '2026-11-15T10:20:30Z'
        }
      ]
    });
    expect(drafted.ok).toBe(true);
    if (drafted.ok) {
      expect(drafted.data.blocking_item_key).toBe('ENG-42');
    }

    expect(await repo.countQuestionsByRunAndStatus('run-p4-1', 'PENDING')).toBe(1);
    expect(await repo.countQuestionsByRunAndStatus('run-p4-1', 'DRAFTED')).toBe(1);

    const byEpic = await repo.findActiveDealCommitments({ epicKey: 'ENG-42' });
    expect(byEpic.items).toHaveLength(1);
    expect(byEpic.items[0]?.issue_key).toBe('DEAL-501');
    expect(byEpic.items[0]?.blocking_item_key).toBe('ENG-42');

    const byProject = await repo.findActiveDealCommitments({ projectKey: 'ENG' });
    expect(byProject.items).toHaveLength(1);

    await expect(repo.findActiveDealCommitments({})).rejects.toMatchObject({
      code: 'INVALID_INPUT'
    });

    const deletedOld = await repo.deleteQuestionsByRun('run-p4-failed');
    expect(deletedOld).toBe(1);
    expect(await repo.countQuestionsByRunAndStatus('run-p4-failed')).toBe(0);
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

  it('validates literal LIMIT/OFFSET clauses and rejects parameterized LIMIT ? OFFSET ?', async () => {
    expect(formatLimitOffsetClause(1, 0)).toBe('LIMIT 1 OFFSET 0');
    expect(formatLimitOffsetClause(MAX_PAGE_LIMIT + 1, 25)).toBe(
      `LIMIT ${MAX_PAGE_LIMIT + 1} OFFSET 25`
    );

    const invalidPairs: Array<[number, number]> = [
      [0, 0],
      [-1, 0],
      [1.5, 0],
      [Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0],
      [MAX_PAGE_LIMIT + 2, 0],
      [10, -1],
      [10, 2.5],
      [10, Number.NaN]
    ];
    for (const [lim, off] of invalidPairs) {
      expect(() => formatLimitOffsetClause(lim, off)).toThrow(RepositoryError);
    }

    const probeDb = new InMemoryForgeSqlExecutor();
    await expect(
      probeDb.prepare('SELECT id FROM rfp_runs WHERE issue_key = ? LIMIT ? OFFSET ?').bindParams('DEAL-1', 10, 0).execute()
    ).rejects.toMatchObject({ code: 'SQL_EXECUTION_ERROR' });

    const db = new InMemoryForgeSqlExecutor();
    const repo = new RfpRepository(db);
    await repo.listRunsByIssueKey('DEAL-401', { limit: 10, offset: 0 });
    expect(
      db.recorded.some((q) => /\b(LIMIT|OFFSET)\s+\?/i.test(q.query))
    ).toBe(false);
    expect(
      db.recorded.some((q) => /\bLIMIT\s+11\s+OFFSET\s+0\b/i.test(q.query))
    ).toBe(true);
  });

  it('maps ForgeSQLAPIError nested duplicate-entry context.debug errors to DUPLICATE_IDEMPOTENCY_KEY', async () => {
    const fakeExecutor: SqlExecutor = {
      executeDDL: async () => ({ rows: [] as never }),
      prepare: () => ({
        bindParams() {
          return this;
        },
        execute: async () => {
          const err = new Error('Unknown SQL execution error') as Error & {
            code: string;
            context: { debug: Record<string, unknown>; queryType: string };
          };
          err.code = 'SQL_EXECUTION_ERROR';
          err.context = {
            queryType: 'insert',
            debug: {
              code: 'ER_DUP_ENTRY',
              errno: 1062,
              sqlState: '23000',
              sqlMessage: "Duplicate entry 'DEAL-9:att-1' for key 'uq_rfp_runs_idempotency'"
            }
          };
          throw err;
        }
      })
    };

    const repo = new RfpRepository(fakeExecutor);
    await expect(
      repo.createRun({
        issueKey: 'DEAL-9',
        idempotencyKey: 'DEAL-9:att-1',
        fileName: 'rfp.csv',
        createdBy: 'acct-1'
      })
    ).rejects.toMatchObject({
      code: 'DUPLICATE_IDEMPOTENCY_KEY'
    });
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

  it('extracts ForgeSQLAPIError code, responseDetails, sqlDebug, and nested cause safely', () => {
    const sqlCause = new Error('Unknown SQL execution error') as Error & {
      code: string;
      responseDetails: { status: number; statusText: string; traceId: string | null };
      context: { queryType: string; debug: Record<string, unknown> };
    };
    sqlCause.name = 'ForgeSQLAPIError';
    sqlCause.code = 'SQL_EXECUTION_ERROR';
    sqlCause.responseDetails = { status: 400, statusText: 'Bad Request', traceId: null };
    sqlCause.context = {
      queryType: 'select',
      debug: {
        code: 'ER_PARSE_ERROR',
        errno: 1064,
        sqlState: '42000',
        sqlMessage: 'Syntax error near buyer@acme.com'
      }
    };

    const wrapped = new RepositoryError('DB_ERROR', 'Unknown SQL execution error', sqlCause);
    const sanitized = sanitizeLogContext({ error: wrapped, plain: new Error('Query failed') });

    expect(sanitized.plain).toEqual({
      name: 'Error',
      message: 'Query failed'
    });

    expect(sanitized.error).toEqual({
      name: 'RepositoryError',
      message: 'Unknown SQL execution error',
      code: 'DB_ERROR',
      cause: {
        name: 'ForgeSQLAPIError',
        message: 'Unknown SQL execution error',
        code: 'SQL_EXECUTION_ERROR',
        responseDetails: {
          status: 400,
          statusText: 'Bad Request',
          traceId: null
        },
        sqlDebug: {
          queryType: 'select',
          code: 'ER_PARSE_ERROR',
          errno: 1064,
          sqlState: '42000',
          sqlMessage: 'Syntax error near [redacted-email]'
        }
      }
    });
  });

  it('routes structured JSON logs via console methods for Forge log capture', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      logger.info('probe_info', { issueKey: 'DEAL-1' });
      logger.warn('probe_warn', { issueKey: 'DEAL-1' });
      logger.error('probe_error', { issueKey: 'DEAL-1', errorCode: 'DB_ERROR' });

      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const parsedError = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(parsedError.level).toBe('error');
      expect(parsedError.event).toBe('probe_error');
      expect(parsedError.errorCode).toBe('DB_ERROR');
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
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
