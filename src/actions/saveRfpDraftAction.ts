import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import {
  ConfidenceLevel,
  CreateCitationInput,
  RfpRetrievedEvidenceRecord
} from '../db/types';
import { computeConfidenceScore } from '../domain/confidenceScorer';
import { SaveRfpDraftInputSchema } from '../domain/schemas';
import {
  ActionJiraUserRequestFn,
  defaultActionJiraRequest,
  extractActionContext,
  resolveActingUserAccountId,
  verifyUserIssueAccess
} from './actionUtils';

export interface SaveRfpDraftDependencies {
  repo?: Pick<
    RfpRepository,
    | 'getQuestionById'
    | 'getRunById'
    | 'findRetrievedEvidenceByAris'
    | 'updateQuestionDraftOptimistic'
  >;
  requestJiraAsUser?: ActionJiraUserRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

export type SaveRfpDraftResult =
  | {
      ok: true;
      questionId: string;
      version: number;
      status: 'DRAFTED';
      confidenceScore: number;
      confidenceLevel: ConfidenceLevel;
      confidenceExplanation: string;
      conflictFlag: boolean;
      conflictDetail: string | null;
      blockingItemKey: string | null;
      verifiedCitationCount: number;
      rejectedAris: string[];
      escalationRecommended: boolean;
    }
  | {
      ok: false;
      errorCode: string;
      error: string;
    };

/**
 * Forge Action (`UPDATE`): Persists a grounded draft answer for a question after
 * verifying every `citedSourceAri` against `rfp_retrieved_evidence` and computing
 * objective confidence scores deterministically server-side.
 * Never mutates `APPROVED` rows.
 */
export async function handleSaveRfpDraft(
  payload: unknown,
  context?: unknown,
  deps?: SaveRfpDraftDependencies
): Promise<SaveRfpDraftResult> {
  const startedAt = Date.now();
  const parsed = SaveRfpDraftInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }

  const { questionId, draftAnswer, citedSourceAris, reasoningNote } = parsed.data;
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;
  const { accountId: ctxAccountId } = extractActionContext(payload, context);

  await ensureReady();

  const question = await repo.getQuestionById(questionId);
  if (!question) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `Question ${questionId} was not found.`
    };
  }

  const run = await repo.getRunById(question.run_id);
  if (!run) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `Parent RFP run ${question.run_id} was not found.`
    };
  }

  const access = await verifyUserIssueAccess(run.issue_key, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: access.status === 403 || access.status === 404 ? 'ACCESS_DENIED' : 'JIRA_API_ERROR',
      error: `Cannot access Jira issue ${run.issue_key} under current user permissions (HTTP ${access.status}).`
    };
  }

  // Hard privilege boundary: AI actions can never overwrite human-approved rows
  if (question.status === 'APPROVED') {
    logger.warn('action_save_draft_blocked_approved_row', {
      issueKey: run.issue_key,
      runId: run.id,
      questionId: question.id,
      errorCode: 'ROW_ALREADY_APPROVED'
    });
    return {
      ok: false,
      errorCode: 'ROW_ALREADY_APPROVED',
      error: `Question ${question.id} has already been approved by a human reviewer and cannot be modified by Rovo.`
    };
  }

  const actorAccountId = await resolveActingUserAccountId(ctxAccountId, requestJira);
  if (!actorAccountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED',
      error: 'Unable to determine authenticated Atlassian user accountId.'
    };
  }

  const retrievedRows = await repo.findRetrievedEvidenceByAris(
    question.id,
    citedSourceAris
  );
  const evidenceByAri = new Map<string, RfpRetrievedEvidenceRecord>();
  for (const row of retrievedRows) {
    if (!evidenceByAri.has(row.source_ari)) {
      evidenceByAri.set(row.source_ari, row);
    }
  }

  const verifiedCitations: CreateCitationInput[] = [];
  const rejectedAris: string[] = [];

  for (const ari of citedSourceAris) {
    const match = evidenceByAri.get(ari);
    if (!match) {
      rejectedAris.push(ari);
      continue;
    }
    verifiedCitations.push({
      sourceType: match.source_type,
      sourceAri: match.source_ari,
      sourceUrl: match.source_url,
      title: match.title,
      excerpt: match.excerpt,
      timestampSec: match.timestamp_sec,
      sourceUpdatedAt: match.source_updated_at
    });
  }

  if (rejectedAris.length > 0) {
    logger.warn('save_rfp_draft_rejected_hallucinated_aris', {
      issueKey: run.issue_key,
      runId: run.id,
      questionId: question.id,
      rejectedCount: rejectedAris.length,
      rejectedAris: rejectedAris.slice(0, 5)
    });
  }

  const scoreBreakdown = computeConfidenceScore({
    citations: verifiedCitations.map((c) => ({
      sourceType: c.sourceType,
      sourceAri: c.sourceAri,
      sourceUpdatedAt: c.sourceUpdatedAt
    })),
    conflictFlag: question.conflict_flag
  });

  const updateRes = await repo.updateQuestionDraftOptimistic({
    questionId: question.id,
    expectedVersion: question.version,
    draftAnswer,
    confidenceLevel: scoreBreakdown.level,
    confidenceScore: scoreBreakdown.score,
    conflictFlag: question.conflict_flag,
    conflictDetail: question.conflict_detail,
    blockingItemKey: question.blocking_item_key,
    status: 'DRAFTED',
    actorAccountId,
    auditAction: 'ROVO_DRAFT_SAVED',
    auditNote: reasoningNote ?? null,
    citations: verifiedCitations
  });

  if (!updateRes.ok) {
    return {
      ok: false,
      errorCode: updateRes.code,
      error: updateRes.message
    };
  }

  const escalationRecommended =
    scoreBreakdown.level === 'LOW' || verifiedCitations.length === 0;

  logger.info('action_save_rfp_draft_succeeded', {
    issueKey: run.issue_key,
    runId: run.id,
    questionId: question.id,
    confidenceScore: scoreBreakdown.score,
    confidenceLevel: scoreBreakdown.level,
    verifiedCitationCount: verifiedCitations.length,
    rejectedCount: rejectedAris.length,
    escalationRecommended,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    questionId: updateRes.data.id,
    version: updateRes.data.version,
    status: 'DRAFTED',
    confidenceScore: scoreBreakdown.score,
    confidenceLevel: scoreBreakdown.level,
    confidenceExplanation: scoreBreakdown.explanation,
    conflictFlag: updateRes.data.conflict_flag,
    conflictDetail: updateRes.data.conflict_detail,
    blockingItemKey: updateRes.data.blocking_item_key,
    verifiedCitationCount: verifiedCitations.length,
    rejectedAris,
    escalationRecommended
  };
}
