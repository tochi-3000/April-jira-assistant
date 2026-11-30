import type { Result, UpdateQueryResponse } from '@forge/sql';

export type { Result, UpdateQueryResponse };

export interface SqlPreparedStatement<T> {
  bindParams(...args: unknown[]): this;
  execute(): Promise<Result<T>>;
}

export interface SqlExecutor {
  prepare<T>(query: string): SqlPreparedStatement<T>;
  executeDDL<T>(query: string): Promise<Result<T>>;
}

export type RfpRunStatus = 'PARSING' | 'READY' | 'DRAFTING' | 'APPROVED' | 'FAILED';
export type TwgHealthStatus = 'GRAPH_ACTIVE' | 'GRAPH_PARTIAL' | 'FALLBACK_MODE';
export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';
export type RfpQuestionStatus = 'PENDING' | 'DRAFTED' | 'ESCALATED' | 'APPROVED';
export type CitationSourceType = 'CONFLUENCE' | 'LOOM' | 'JIRA' | 'GOAL';

export const DEFAULT_PAGE_LIMIT = 25;
export const MAX_PAGE_LIMIT = 100;
export const MAX_BATCH_INSERT_ROWS = 25;

export interface PaginationInput {
  limit?: number;
  offset?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface RfpRunRecord {
  id: string;
  issue_key: string;
  idempotency_key: string;
  attachment_id: string | null;
  file_name: string;
  status: RfpRunStatus;
  twg_health: TwgHealthStatus;
  total_rows: number;
  error_message: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RfpQuestionRecord {
  id: string;
  run_id: string;
  row_index: number;
  category: string | null;
  question_text: string;
  requested_date: string | null;
  draft_answer: string | null;
  confidence_level: ConfidenceLevel | null;
  confidence_score: number | null;
  conflict_flag: boolean;
  conflict_detail: string | null;
  blocking_item_key: string | null;
  status: RfpQuestionStatus;
  escalation_issue_key: string | null;
  escalation_sme_id: string | null;
  version: number;
  updated_at: string;
}

export interface RfpCitationRecord {
  id: string;
  question_id: string;
  run_id: string;
  source_type: CitationSourceType;
  source_ari: string;
  source_url: string;
  title: string;
  excerpt: string | null;
  timestamp_sec: number | null;
  source_updated_at: string | null;
  created_at: string;
}

export interface RfpRetrievedEvidenceRecord {
  id: string;
  question_id: string;
  run_id: string;
  source_type: CitationSourceType;
  source_ari: string;
  source_url: string;
  title: string;
  excerpt: string | null;
  timestamp_sec: number | null;
  source_updated_at: string | null;
  retrieved_at: string;
}

export interface DealCommitmentRecord {
  run_id: string;
  issue_key: string;
  question_id: string;
  row_index: number;
  category: string | null;
  question_text: string;
  requested_date: string | null;
  status: RfpQuestionStatus;
  conflict_flag: boolean;
  conflict_detail: string | null;
  blocking_item_key: string | null;
  confidence_level: ConfidenceLevel | null;
  confidence_score: number | null;
}

export interface ApprovalAuditLogRecord {
  id: string;
  run_id: string;
  question_id: string;
  actor_account_id: string;
  action: string;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
}

export interface CreateRfpRunInput {
  id?: string;
  issueKey: string;
  idempotencyKey: string;
  attachmentId?: string | null;
  fileName: string;
  status?: RfpRunStatus;
  twgHealth?: TwgHealthStatus;
  totalRows?: number;
  errorMessage?: string | null;
  createdBy: string;
}

export interface UpdateRfpRunStatusInput {
  status: RfpRunStatus;
  twgHealth?: TwgHealthStatus;
  totalRows?: number;
  errorMessage?: string | null;
}

export interface InsertRfpQuestionInput {
  id?: string;
  rowIndex: number;
  category?: string | null;
  questionText: string;
  requestedDate?: string | null;
}

export interface CreateCitationInput {
  id?: string;
  sourceType: CitationSourceType;
  sourceAri: string;
  sourceUrl: string;
  title: string;
  excerpt?: string | null;
  timestampSec?: number | null;
  sourceUpdatedAt?: string | null;
}

export type CreateRetrievedEvidenceInput = CreateCitationInput;

export interface UpdateQuestionDraftInput {
  questionId: string;
  expectedVersion: number;
  draftAnswer: string;
  confidenceLevel: ConfidenceLevel;
  confidenceScore: number;
  conflictFlag: boolean;
  conflictDetail?: string | null;
  blockingItemKey?: string | null;
  status?: Extract<RfpQuestionStatus, 'DRAFTED' | 'ESCALATED'>;
  actorAccountId: string;
  auditAction?: string;
  auditNote?: string | null;
  citations?: CreateCitationInput[];
}

export interface UpdateQuestionApprovalInput {
  questionId: string;
  expectedVersion: number;
  draftAnswer?: string | null;
  actorAccountId: string;
  note?: string | null;
}

export interface EscalateQuestionInput {
  questionId: string;
  expectedVersion: number;
  escalationIssueKey: string;
  escalationSmeId?: string | null;
  actorAccountId: string;
  note?: string | null;
}

export interface CreateAuditLogInput {
  id?: string;
  runId: string;
  questionId: string;
  actorAccountId: string;
  action: string;
  previousStatus?: string | null;
  newStatus: string;
  note?: string | null;
}

export type RepositoryErrorCode =
  | 'CONFLICT_STALE_VERSION'
  | 'NOT_FOUND'
  | 'DUPLICATE_IDEMPOTENCY_KEY'
  | 'INVALID_INPUT'
  | 'DB_ERROR';

export class RepositoryError extends Error {
  readonly code: RepositoryErrorCode;
  readonly cause?: unknown;

  constructor(code: RepositoryErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'RepositoryError';
    this.code = code;
    this.cause = cause;
  }
}

export type OptimisticUpdateResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: 'CONFLICT_STALE_VERSION';
      message: string;
      expectedVersion: number;
      currentVersion: number;
    }
  | {
      ok: false;
      code: 'NOT_FOUND';
      message: string;
    };

export interface CascadeDeleteResult {
  runId: string;
  deletedRetrievedEvidence: number;
  deletedCitations: number;
  deletedAuditLogs: number;
  deletedQuestions: number;
  deletedRuns: number;
}
