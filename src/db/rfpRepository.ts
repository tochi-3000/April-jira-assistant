import { randomUUID } from 'node:crypto';
import sql from '@forge/sql';
import { logger } from '../config/logger';
import {
  ApprovalAuditLogRecord,
  CascadeDeleteResult,
  CreateAuditLogInput,
  CreateRfpRunInput,
  DEFAULT_PAGE_LIMIT,
  EscalateQuestionInput,
  InsertRfpQuestionInput,
  MAX_BATCH_INSERT_ROWS,
  MAX_PAGE_LIMIT,
  OptimisticUpdateResult,
  PaginatedResult,
  PaginationInput,
  RepositoryError,
  RfpCitationRecord,
  RfpQuestionRecord,
  RfpQuestionStatus,
  RfpRunRecord,
  SqlExecutor,
  UpdateQuestionApprovalInput,
  UpdateQuestionDraftInput,
  UpdateRfpRunStatusInput,
  UpdateQueryResponse
} from './types';

function assertNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new RepositoryError('INVALID_INPUT', `${fieldName} must be a non-empty string.`);
  }
  return trimmed;
}

function assertPositiveVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1) {
    throw new RepositoryError(
      'INVALID_INPUT',
      `expectedVersion must be a positive integer (received ${String(version)}).`
    );
  }
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return new Date().toISOString();
}

function toNullableIsoString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function toBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function getAffectedRows(rows: UpdateQueryResponse | undefined): number {
  return Number(rows?.affectedRows ?? 0);
}

function isDuplicateEntryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errObj = error as { code?: unknown; message?: unknown };
  const message = typeof errObj.message === 'string' ? errObj.message : '';
  const code = typeof errObj.code === 'string' ? errObj.code : '';
  return (
    code === 'ER_DUP_ENTRY' ||
    /duplicate entry/i.test(message) ||
    /1062/.test(message) ||
    /uq_rfp_runs_idempotency/i.test(message)
  );
}

export function normalizePagination(input?: PaginationInput): {
  limit: number;
  offset: number;
} {
  const rawLimit = input?.limit;
  const rawOffset = input?.offset;

  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : DEFAULT_PAGE_LIMIT;

  const offset =
    typeof rawOffset === 'number' && Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;

  return { limit, offset };
}

function mapRunRow(row: RfpRunRecord): RfpRunRecord {
  return {
    id: row.id,
    issue_key: row.issue_key,
    idempotency_key: row.idempotency_key,
    attachment_id: row.attachment_id ?? null,
    file_name: row.file_name,
    status: row.status,
    twg_health: row.twg_health,
    total_rows: Number(row.total_rows ?? 0),
    error_message: row.error_message ?? null,
    created_by: row.created_by,
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at)
  };
}

function mapQuestionRow(row: RfpQuestionRecord): RfpQuestionRecord {
  return {
    id: row.id,
    run_id: row.run_id,
    row_index: Number(row.row_index),
    category: row.category ?? null,
    question_text: row.question_text,
    requested_date: toNullableIsoString(row.requested_date),
    draft_answer: row.draft_answer ?? null,
    confidence_level: row.confidence_level ?? null,
    confidence_score:
      row.confidence_score === null || row.confidence_score === undefined
        ? null
        : Number(row.confidence_score),
    conflict_flag: toBoolean(row.conflict_flag),
    conflict_detail: row.conflict_detail ?? null,
    status: row.status,
    escalation_issue_key: row.escalation_issue_key ?? null,
    escalation_sme_id: row.escalation_sme_id ?? null,
    version: Number(row.version),
    updated_at: toIsoString(row.updated_at)
  };
}

function mapCitationRow(row: RfpCitationRecord): RfpCitationRecord {
  return {
    id: row.id,
    question_id: row.question_id,
    run_id: row.run_id,
    source_type: row.source_type,
    source_ari: row.source_ari,
    source_url: row.source_url,
    title: row.title,
    excerpt: row.excerpt ?? null,
    timestamp_sec:
      row.timestamp_sec === null || row.timestamp_sec === undefined
        ? null
        : Number(row.timestamp_sec),
    source_updated_at: toNullableIsoString(row.source_updated_at),
    created_at: toIsoString(row.created_at)
  };
}

function mapAuditLogRow(row: ApprovalAuditLogRecord): ApprovalAuditLogRecord {
  return {
    id: row.id,
    run_id: row.run_id,
    question_id: row.question_id,
    actor_account_id: row.actor_account_id,
    action: row.action,
    previous_status: row.previous_status ?? null,
    new_status: row.new_status,
    note: row.note ?? null,
    created_at: toIsoString(row.created_at)
  };
}

function paginateSlice<T>(
  rows: T[],
  limit: number,
  offset: number
): PaginatedResult<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return {
    items,
    limit,
    offset,
    hasMore
  };
}

/**
 * Concurrency-safe, strictly parameterized Forge SQL repository.
 * Every query uses `prepare(...).bindParams(...)` and paginated SELECT bounds.
 */
export class RfpRepository {
  constructor(private readonly db: SqlExecutor = sql) {}

  private rethrowDbError(
    event: string,
    error: unknown,
    startedAt: number,
    context: Record<string, unknown>
  ): never {
    if (error instanceof RepositoryError) {
      throw error;
    }
    const durationMs = Date.now() - startedAt;
    logger.error(event, {
      ...context,
      errorCode: 'DB_ERROR',
      durationMs,
      error
    });
    const message = error instanceof Error ? error.message : 'Unexpected database error.';
    throw new RepositoryError('DB_ERROR', message, error);
  }

  async createRun(input: CreateRfpRunInput): Promise<RfpRunRecord> {
    const startedAt = Date.now();
    const id = input.id ? assertNonEmptyString(input.id, 'id') : randomUUID();
    const issueKey = assertNonEmptyString(input.issueKey, 'issueKey');
    const idempotencyKey = assertNonEmptyString(input.idempotencyKey, 'idempotencyKey');
    const fileName = assertNonEmptyString(input.fileName, 'fileName');
    const createdBy = assertNonEmptyString(input.createdBy, 'createdBy');

    try {
      await this.db
        .prepare<UpdateQueryResponse>(
          `INSERT INTO rfp_runs (
            id, issue_key, idempotency_key, attachment_id, file_name,
            status, twg_health, total_rows, error_message, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bindParams(
          id,
          issueKey,
          idempotencyKey,
          input.attachmentId ?? null,
          fileName,
          input.status ?? 'PARSING',
          input.twgHealth ?? 'FALLBACK_MODE',
          input.totalRows ?? 0,
          input.errorMessage ?? null,
          createdBy
        )
        .execute();

      const created = await this.getRunById(id);
      if (!created) {
        throw new RepositoryError(
          'DB_ERROR',
          `Inserted run ${id} could not be read back from Forge SQL.`
        );
      }

      logger.info('rfp_run_created', {
        issueKey,
        runId: id,
        durationMs: Date.now() - startedAt
      });

      return created;
    } catch (error) {
      if (isDuplicateEntryError(error)) {
        throw new RepositoryError(
          'DUPLICATE_IDEMPOTENCY_KEY',
          `An RFP run already exists for idempotencyKey "${idempotencyKey}".`,
          error
        );
      }
      return this.rethrowDbError('rfp_run_create_failed', error, startedAt, {
        issueKey,
        runId: id
      });
    }
  }

  async getRunById(runId: string): Promise<RfpRunRecord | null> {
    const startedAt = Date.now();
    const normalizedId = assertNonEmptyString(runId, 'runId');
    try {
      const result = await this.db
        .prepare<RfpRunRecord>(
          `SELECT id, issue_key, idempotency_key, attachment_id, file_name,
                  status, twg_health, total_rows, error_message, created_by,
                  created_at, updated_at
           FROM rfp_runs
           WHERE id = ?
           LIMIT 1`
        )
        .bindParams(normalizedId)
        .execute();

      const first = result.rows[0];
      return first ? mapRunRow(first) : null;
    } catch (error) {
      return this.rethrowDbError('rfp_run_get_failed', error, startedAt, {
        runId: normalizedId
      });
    }
  }

  async getRunByIdempotencyKey(idempotencyKey: string): Promise<RfpRunRecord | null> {
    const startedAt = Date.now();
    const normalizedKey = assertNonEmptyString(idempotencyKey, 'idempotencyKey');
    try {
      const result = await this.db
        .prepare<RfpRunRecord>(
          `SELECT id, issue_key, idempotency_key, attachment_id, file_name,
                  status, twg_health, total_rows, error_message, created_by,
                  created_at, updated_at
           FROM rfp_runs
           WHERE idempotency_key = ?
           LIMIT 1`
        )
        .bindParams(normalizedKey)
        .execute();

      const first = result.rows[0];
      return first ? mapRunRow(first) : null;
    } catch (error) {
      return this.rethrowDbError('rfp_run_get_by_idempotency_failed', error, startedAt, {
        idempotencyKey: normalizedKey
      });
    }
  }

  async listRunsByIssueKey(
    issueKey: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<RfpRunRecord>> {
    const startedAt = Date.now();
    const normalizedIssueKey = assertNonEmptyString(issueKey, 'issueKey');
    const { limit, offset } = normalizePagination(pagination);

    try {
      const result = await this.db
        .prepare<RfpRunRecord>(
          `SELECT id, issue_key, idempotency_key, attachment_id, file_name,
                  status, twg_health, total_rows, error_message, created_by,
                  created_at, updated_at
           FROM rfp_runs
           WHERE issue_key = ?
           ORDER BY created_at DESC
           LIMIT ? OFFSET ?`
        )
        .bindParams(normalizedIssueKey, limit + 1, offset)
        .execute();

      return paginateSlice(result.rows.map(mapRunRow), limit, offset);
    } catch (error) {
      return this.rethrowDbError('rfp_runs_list_failed', error, startedAt, {
        issueKey: normalizedIssueKey
      });
    }
  }

  async updateRunStatus(
    runId: string,
    update: UpdateRfpRunStatusInput
  ): Promise<RfpRunRecord> {
    const startedAt = Date.now();
    const normalizedId = assertNonEmptyString(runId, 'runId');
    const hasErrorMessageUpdate = update.errorMessage !== undefined ? 1 : 0;

    try {
      const result = await this.db
        .prepare<UpdateQueryResponse>(
          `UPDATE rfp_runs
           SET status = ?,
               twg_health = COALESCE(?, twg_health),
               total_rows = COALESCE(?, total_rows),
               error_message = CASE WHEN ? = 1 THEN ? ELSE error_message END
           WHERE id = ?`
        )
        .bindParams(
          update.status,
          update.twgHealth ?? null,
          update.totalRows ?? null,
          hasErrorMessageUpdate,
          update.errorMessage ?? null,
          normalizedId
        )
        .execute();

      if (getAffectedRows(result.rows) === 0) {
        const exists = await this.getRunById(normalizedId);
        if (!exists) {
          throw new RepositoryError('NOT_FOUND', `RFP run ${normalizedId} was not found.`);
        }
      }

      const updated = await this.getRunById(normalizedId);
      if (!updated) {
        throw new RepositoryError('NOT_FOUND', `RFP run ${normalizedId} was not found.`);
      }

      logger.info('rfp_run_status_updated', {
        issueKey: updated.issue_key,
        runId: normalizedId,
        status: updated.status,
        durationMs: Date.now() - startedAt
      });

      return updated;
    } catch (error) {
      return this.rethrowDbError('rfp_run_update_failed', error, startedAt, {
        runId: normalizedId
      });
    }
  }

  async insertQuestionsBatch(
    runId: string,
    questions: ReadonlyArray<InsertRfpQuestionInput>
  ): Promise<{ insertedCount: number }> {
    const startedAt = Date.now();
    const normalizedRunId = assertNonEmptyString(runId, 'runId');

    if (questions.length === 0) {
      return { insertedCount: 0 };
    }

    let insertedCount = 0;

    try {
      for (let i = 0; i < questions.length; i += MAX_BATCH_INSERT_ROWS) {
        const chunk = questions.slice(i, i + MAX_BATCH_INSERT_ROWS);
        const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
        const params: unknown[] = [];

        for (const item of chunk) {
          const questionId = item.id ? assertNonEmptyString(item.id, 'question.id') : randomUUID();
          const questionText = assertNonEmptyString(item.questionText, 'questionText');
          params.push(
            questionId,
            normalizedRunId,
            item.rowIndex,
            item.category ?? null,
            questionText,
            item.requestedDate ?? null
          );
        }

        const result = await this.db
          .prepare<UpdateQueryResponse>(
            `INSERT IGNORE INTO rfp_questions (
              id, run_id, row_index, category, question_text, requested_date
            ) VALUES ${placeholders}`
          )
          .bindParams(...params)
          .execute();

        insertedCount += getAffectedRows(result.rows);
      }

      logger.info('rfp_questions_batch_inserted', {
        runId: normalizedRunId,
        requestedCount: questions.length,
        insertedCount,
        durationMs: Date.now() - startedAt
      });

      return { insertedCount };
    } catch (error) {
      return this.rethrowDbError('rfp_questions_batch_insert_failed', error, startedAt, {
        runId: normalizedRunId
      });
    }
  }

  async getQuestionById(questionId: string): Promise<RfpQuestionRecord | null> {
    const startedAt = Date.now();
    const normalizedId = assertNonEmptyString(questionId, 'questionId');

    try {
      const result = await this.db
        .prepare<RfpQuestionRecord>(
          `SELECT id, run_id, row_index, category, question_text, requested_date,
                  draft_answer, confidence_level, confidence_score, conflict_flag,
                  conflict_detail, status, escalation_issue_key, escalation_sme_id,
                  version, updated_at
           FROM rfp_questions
           WHERE id = ?
           LIMIT 1`
        )
        .bindParams(normalizedId)
        .execute();

      const first = result.rows[0];
      return first ? mapQuestionRow(first) : null;
    } catch (error) {
      return this.rethrowDbError('rfp_question_get_failed', error, startedAt, {
        questionId: normalizedId
      });
    }
  }

  async listQuestionsByRun(
    runId: string,
    options?: PaginationInput & { status?: RfpQuestionStatus }
  ): Promise<PaginatedResult<RfpQuestionRecord>> {
    const startedAt = Date.now();
    const normalizedRunId = assertNonEmptyString(runId, 'runId');
    const { limit, offset } = normalizePagination(options);

    try {
      const result = options?.status
        ? await this.db
            .prepare<RfpQuestionRecord>(
              `SELECT id, run_id, row_index, category, question_text, requested_date,
                      draft_answer, confidence_level, confidence_score, conflict_flag,
                      conflict_detail, status, escalation_issue_key, escalation_sme_id,
                      version, updated_at
               FROM rfp_questions
               WHERE run_id = ? AND status = ?
               ORDER BY row_index ASC
               LIMIT ? OFFSET ?`
            )
            .bindParams(normalizedRunId, options.status, limit + 1, offset)
            .execute()
        : await this.db
            .prepare<RfpQuestionRecord>(
              `SELECT id, run_id, row_index, category, question_text, requested_date,
                      draft_answer, confidence_level, confidence_score, conflict_flag,
                      conflict_detail, status, escalation_issue_key, escalation_sme_id,
                      version, updated_at
               FROM rfp_questions
               WHERE run_id = ?
               ORDER BY row_index ASC
               LIMIT ? OFFSET ?`
            )
            .bindParams(normalizedRunId, limit + 1, offset)
            .execute();

      return paginateSlice(result.rows.map(mapQuestionRow), limit, offset);
    } catch (error) {
      return this.rethrowDbError('rfp_questions_list_failed', error, startedAt, {
        runId: normalizedRunId
      });
    }
  }

  private async resolveOptimisticFailure<T>(
    questionId: string,
    expectedVersion: number
  ): Promise<OptimisticUpdateResult<T>> {
    const result = await this.db
      .prepare<{ version: number }>(
        'SELECT version FROM rfp_questions WHERE id = ? LIMIT 1'
      )
      .bindParams(questionId)
      .execute();

    const current = result.rows[0];
    if (!current) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `Question ${questionId} was not found.`
      };
    }

    const currentVersion = Number(current.version);
    return {
      ok: false,
      code: 'CONFLICT_STALE_VERSION',
      message: `Stale version for question ${questionId}: expected ${expectedVersion}, found ${currentVersion}.`,
      expectedVersion,
      currentVersion
    };
  }

  async updateQuestionDraftOptimistic(
    input: UpdateQuestionDraftInput
  ): Promise<OptimisticUpdateResult<RfpQuestionRecord>> {
    const startedAt = Date.now();
    const questionId = assertNonEmptyString(input.questionId, 'questionId');
    const actorAccountId = assertNonEmptyString(input.actorAccountId, 'actorAccountId');
    assertPositiveVersion(input.expectedVersion);

    const nextStatus = input.status ?? 'DRAFTED';

    try {
      const existing = await this.getQuestionById(questionId);
      if (!existing) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Question ${questionId} was not found.`
        };
      }

      if (existing.version !== input.expectedVersion) {
        logger.warn('rfp_question_optimistic_conflict', {
          runId: existing.run_id,
          questionId,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version,
          errorCode: 'CONFLICT_STALE_VERSION'
        });
        return {
          ok: false,
          code: 'CONFLICT_STALE_VERSION',
          message: `Stale version for question ${questionId}: expected ${input.expectedVersion}, found ${existing.version}.`,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version
        };
      }

      const updateResult = await this.db
        .prepare<UpdateQueryResponse>(
          `UPDATE rfp_questions
           SET draft_answer = ?,
               confidence_level = ?,
               confidence_score = ?,
               conflict_flag = ?,
               conflict_detail = ?,
               status = ?,
               version = version + 1
           WHERE id = ? AND version = ?`
        )
        .bindParams(
          input.draftAnswer,
          input.confidenceLevel,
          input.confidenceScore,
          input.conflictFlag,
          input.conflictDetail ?? null,
          nextStatus,
          questionId,
          input.expectedVersion
        )
        .execute();

      if (getAffectedRows(updateResult.rows) === 0) {
        return this.resolveOptimisticFailure<RfpQuestionRecord>(
          questionId,
          input.expectedVersion
        );
      }

      if (input.citations !== undefined) {
        await this.db
          .prepare<UpdateQueryResponse>('DELETE FROM rfp_citations WHERE question_id = ?')
          .bindParams(questionId)
          .execute();

        if (input.citations.length > 0) {
          for (let i = 0; i < input.citations.length; i += MAX_BATCH_INSERT_ROWS) {
            const chunk = input.citations.slice(i, i + MAX_BATCH_INSERT_ROWS);
            const placeholders = chunk
              .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .join(', ');
            const params: unknown[] = [];

            for (const citation of chunk) {
              params.push(
                citation.id ? assertNonEmptyString(citation.id, 'citation.id') : randomUUID(),
                questionId,
                existing.run_id,
                citation.sourceType,
                citation.sourceAri,
                citation.sourceUrl,
                citation.title,
                citation.excerpt ?? null,
                citation.timestampSec ?? null,
                citation.sourceUpdatedAt ?? null
              );
            }

            await this.db
              .prepare<UpdateQueryResponse>(
                `INSERT INTO rfp_citations (
                  id, question_id, run_id, source_type, source_ari,
                  source_url, title, excerpt, timestamp_sec, source_updated_at
                ) VALUES ${placeholders}`
              )
              .bindParams(...params)
              .execute();
          }
        }
      }

      await this.appendAuditLog({
        runId: existing.run_id,
        questionId,
        actorAccountId,
        action: input.auditAction ?? 'DRAFT_SAVED',
        previousStatus: existing.status,
        newStatus: nextStatus,
        note: input.auditNote ?? null
      });

      const updated = await this.getQuestionById(questionId);
      if (!updated) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Question ${questionId} disappeared after update.`
        };
      }

      logger.info('rfp_question_draft_updated', {
        runId: updated.run_id,
        questionId,
        version: updated.version,
        durationMs: Date.now() - startedAt
      });

      return { ok: true, data: updated };
    } catch (error) {
      return this.rethrowDbError('rfp_question_draft_update_failed', error, startedAt, {
        questionId
      });
    }
  }

  async approveQuestionOptimistic(
    input: UpdateQuestionApprovalInput
  ): Promise<OptimisticUpdateResult<RfpQuestionRecord>> {
    const startedAt = Date.now();
    const questionId = assertNonEmptyString(input.questionId, 'questionId');
    const actorAccountId = assertNonEmptyString(input.actorAccountId, 'actorAccountId');
    assertPositiveVersion(input.expectedVersion);

    try {
      const existing = await this.getQuestionById(questionId);
      if (!existing) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Question ${questionId} was not found.`
        };
      }

      if (existing.version !== input.expectedVersion) {
        logger.warn('rfp_question_approval_conflict', {
          runId: existing.run_id,
          questionId,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version,
          errorCode: 'CONFLICT_STALE_VERSION'
        });
        return {
          ok: false,
          code: 'CONFLICT_STALE_VERSION',
          message: `Stale version for question ${questionId}: expected ${input.expectedVersion}, found ${existing.version}.`,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version
        };
      }

      const updateResult = await this.db
        .prepare<UpdateQueryResponse>(
          `UPDATE rfp_questions
           SET draft_answer = COALESCE(?, draft_answer),
               status = 'APPROVED',
               version = version + 1
           WHERE id = ? AND version = ?`
        )
        .bindParams(input.draftAnswer ?? null, questionId, input.expectedVersion)
        .execute();

      if (getAffectedRows(updateResult.rows) === 0) {
        return this.resolveOptimisticFailure<RfpQuestionRecord>(
          questionId,
          input.expectedVersion
        );
      }

      await this.appendAuditLog({
        runId: existing.run_id,
        questionId,
        actorAccountId,
        action: 'APPROVED',
        previousStatus: existing.status,
        newStatus: 'APPROVED',
        note: input.note ?? null
      });

      const updated = await this.getQuestionById(questionId);
      if (!updated) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Question ${questionId} disappeared after approval.`
        };
      }

      logger.info('rfp_question_approved', {
        runId: updated.run_id,
        questionId,
        version: updated.version,
        durationMs: Date.now() - startedAt
      });

      return { ok: true, data: updated };
    } catch (error) {
      return this.rethrowDbError('rfp_question_approve_failed', error, startedAt, {
        questionId
      });
    }
  }

  async escalateQuestionOptimistic(
    input: EscalateQuestionInput
  ): Promise<OptimisticUpdateResult<RfpQuestionRecord>> {
    const startedAt = Date.now();
    const questionId = assertNonEmptyString(input.questionId, 'questionId');
    const escalationIssueKey = assertNonEmptyString(
      input.escalationIssueKey,
      'escalationIssueKey'
    );
    const actorAccountId = assertNonEmptyString(input.actorAccountId, 'actorAccountId');
    assertPositiveVersion(input.expectedVersion);

    try {
      const existing = await this.getQuestionById(questionId);
      if (!existing) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Question ${questionId} was not found.`
        };
      }

      if (existing.version !== input.expectedVersion) {
        logger.warn('rfp_question_escalation_conflict', {
          runId: existing.run_id,
          questionId,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version,
          errorCode: 'CONFLICT_STALE_VERSION'
        });
        return {
          ok: false,
          code: 'CONFLICT_STALE_VERSION',
          message: `Stale version for question ${questionId}: expected ${input.expectedVersion}, found ${existing.version}.`,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version
        };
      }

      const updateResult = await this.db
        .prepare<UpdateQueryResponse>(
          `UPDATE rfp_questions
           SET status = 'ESCALATED',
               escalation_issue_key = ?,
               escalation_sme_id = ?,
               version = version + 1
           WHERE id = ? AND version = ?`
        )
        .bindParams(
          escalationIssueKey,
          input.escalationSmeId ?? null,
          questionId,
          input.expectedVersion
        )
        .execute();

      if (getAffectedRows(updateResult.rows) === 0) {
        return this.resolveOptimisticFailure<RfpQuestionRecord>(
          questionId,
          input.expectedVersion
        );
      }

      await this.appendAuditLog({
        runId: existing.run_id,
        questionId,
        actorAccountId,
        action: 'ESCALATED',
        previousStatus: existing.status,
        newStatus: 'ESCALATED',
        note: input.note ?? null
      });

      const updated = await this.getQuestionById(questionId);
      if (!updated) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Question ${questionId} disappeared after escalation.`
        };
      }

      logger.info('rfp_question_escalated', {
        runId: updated.run_id,
        questionId,
        escalationIssueKey,
        version: updated.version,
        durationMs: Date.now() - startedAt
      });

      return { ok: true, data: updated };
    } catch (error) {
      return this.rethrowDbError('rfp_question_escalate_failed', error, startedAt, {
        questionId
      });
    }
  }

  async listCitationsByQuestion(
    questionId: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<RfpCitationRecord>> {
    const startedAt = Date.now();
    const normalizedQuestionId = assertNonEmptyString(questionId, 'questionId');
    const { limit, offset } = normalizePagination(pagination);

    try {
      const result = await this.db
        .prepare<RfpCitationRecord>(
          `SELECT id, question_id, run_id, source_type, source_ari, source_url,
                  title, excerpt, timestamp_sec, source_updated_at, created_at
           FROM rfp_citations
           WHERE question_id = ?
           ORDER BY created_at ASC
           LIMIT ? OFFSET ?`
        )
        .bindParams(normalizedQuestionId, limit + 1, offset)
        .execute();

      return paginateSlice(result.rows.map(mapCitationRow), limit, offset);
    } catch (error) {
      return this.rethrowDbError('rfp_citations_list_failed', error, startedAt, {
        questionId: normalizedQuestionId
      });
    }
  }

  async listAuditLogByRun(
    runId: string,
    pagination?: PaginationInput
  ): Promise<PaginatedResult<ApprovalAuditLogRecord>> {
    const startedAt = Date.now();
    const normalizedRunId = assertNonEmptyString(runId, 'runId');
    const { limit, offset } = normalizePagination(pagination);

    try {
      const result = await this.db
        .prepare<ApprovalAuditLogRecord>(
          `SELECT id, run_id, question_id, actor_account_id, action,
                  previous_status, new_status, note, created_at
           FROM approval_audit_log
           WHERE run_id = ?
           ORDER BY created_at ASC
           LIMIT ? OFFSET ?`
        )
        .bindParams(normalizedRunId, limit + 1, offset)
        .execute();

      return paginateSlice(result.rows.map(mapAuditLogRow), limit, offset);
    } catch (error) {
      return this.rethrowDbError('approval_audit_log_list_failed', error, startedAt, {
        runId: normalizedRunId
      });
    }
  }

  async appendAuditLog(input: CreateAuditLogInput): Promise<ApprovalAuditLogRecord> {
    const startedAt = Date.now();
    const id = input.id ? assertNonEmptyString(input.id, 'id') : randomUUID();
    const runId = assertNonEmptyString(input.runId, 'runId');
    const questionId = assertNonEmptyString(input.questionId, 'questionId');
    const actorAccountId = assertNonEmptyString(input.actorAccountId, 'actorAccountId');
    const action = assertNonEmptyString(input.action, 'action');
    const newStatus = assertNonEmptyString(input.newStatus, 'newStatus');

    try {
      await this.db
        .prepare<UpdateQueryResponse>(
          `INSERT INTO approval_audit_log (
            id, run_id, question_id, actor_account_id, action,
            previous_status, new_status, note
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bindParams(
          id,
          runId,
          questionId,
          actorAccountId,
          action,
          input.previousStatus ?? null,
          newStatus,
          input.note ?? null
        )
        .execute();

      return {
        id,
        run_id: runId,
        question_id: questionId,
        actor_account_id: actorAccountId,
        action,
        previous_status: input.previousStatus ?? null,
        new_status: newStatus,
        note: input.note ?? null,
        created_at: new Date().toISOString()
      };
    } catch (error) {
      return this.rethrowDbError('approval_audit_log_insert_failed', error, startedAt, {
        runId,
        questionId
      });
    }
  }

  /**
   * Application-layer cascade deletion in strict child-to-parent order
   * because Forge SQL (TiDB/MySQL) does not support native foreign keys.
   */
  async deleteRunCascade(runId: string): Promise<CascadeDeleteResult> {
    const startedAt = Date.now();
    const normalizedRunId = assertNonEmptyString(runId, 'runId');

    try {
      const citationsRes = await this.db
        .prepare<UpdateQueryResponse>('DELETE FROM rfp_citations WHERE run_id = ?')
        .bindParams(normalizedRunId)
        .execute();

      const auditRes = await this.db
        .prepare<UpdateQueryResponse>('DELETE FROM approval_audit_log WHERE run_id = ?')
        .bindParams(normalizedRunId)
        .execute();

      const questionsRes = await this.db
        .prepare<UpdateQueryResponse>('DELETE FROM rfp_questions WHERE run_id = ?')
        .bindParams(normalizedRunId)
        .execute();

      const runsRes = await this.db
        .prepare<UpdateQueryResponse>('DELETE FROM rfp_runs WHERE id = ?')
        .bindParams(normalizedRunId)
        .execute();

      const result: CascadeDeleteResult = {
        runId: normalizedRunId,
        deletedCitations: getAffectedRows(citationsRes.rows),
        deletedAuditLogs: getAffectedRows(auditRes.rows),
        deletedQuestions: getAffectedRows(questionsRes.rows),
        deletedRuns: getAffectedRows(runsRes.rows)
      };

      logger.info('rfp_run_cascade_deleted', {
        ...result,
        durationMs: Date.now() - startedAt
      });

      return result;
    } catch (error) {
      return this.rethrowDbError('rfp_run_cascade_delete_failed', error, startedAt, {
        runId: normalizedRunId
      });
    }
  }
}

export const rfpRepository = new RfpRepository();
