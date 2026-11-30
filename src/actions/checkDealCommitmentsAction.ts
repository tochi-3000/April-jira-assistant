import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import { ConfidenceLevel, RfpQuestionStatus } from '../db/types';
import { CheckDealCommitmentsInputSchema } from '../domain/schemas';
import {
  ActionJiraUserRequestFn,
  defaultActionJiraRequest,
  filterAccessibleIssueKeys
} from './actionUtils';

export interface CheckDealCommitmentsDependencies {
  repo?: Pick<RfpRepository, 'findActiveDealCommitments'>;
  requestJiraAsUser?: ActionJiraUserRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

export interface DealCommitmentView {
  issueKey: string;
  issueSummary: string;
  runId: string;
  questionId: string;
  rowIndex: number;
  category: string | null;
  questionExcerpt: string;
  requestedDate: string | null;
  status: RfpQuestionStatus;
  conflictFlag: boolean;
  conflictDetail: string | null;
  blockingItemKey: string | null;
  confidenceLevel: ConfidenceLevel | null;
  confidenceScore: number | null;
}

export type CheckDealCommitmentsResult =
  | {
      ok: true;
      filter: {
        projectKey: string | null;
        epicKey: string | null;
      };
      totalMatches: number;
      conflictCount: number;
      hasMore: boolean;
      commitments: DealCommitmentView[];
    }
  | {
      ok: false;
      errorCode: string;
      error: string;
    };

/**
 * Forge Action (`GET`, exposed via `rovo:agent` and read-only `rovo:mcp`):
 * Returns active Deal Desk RFP questions referencing a Jira project or epic,
 * strictly filtered through `api.asUser()` Jira issue permissions.
 */
export async function handleCheckDealCommitments(
  payload: unknown,
  _context?: unknown,
  deps?: CheckDealCommitmentsDependencies
): Promise<CheckDealCommitmentsResult> {
  const startedAt = Date.now();
  const parsed = CheckDealCommitmentsInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }

  const { projectKey, epicKey, limit } = parsed.data;
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  await ensureReady();

  const page = await repo.findActiveDealCommitments({
    projectKey,
    epicKey,
    limit,
    offset: 0
  });

  const accessibleIssues = await filterAccessibleIssueKeys(
    page.items.map((item) => item.issue_key),
    requestJira
  );

  const commitments: DealCommitmentView[] = page.items
    .filter((item) => accessibleIssues.has(item.issue_key))
    .map((item) => ({
      issueKey: item.issue_key,
      issueSummary: accessibleIssues.get(item.issue_key) ?? '',
      runId: item.run_id,
      questionId: item.question_id,
      rowIndex: item.row_index,
      category: item.category,
      questionExcerpt: item.question_text.slice(0, 280),
      requestedDate: item.requested_date,
      status: item.status,
      conflictFlag: item.conflict_flag,
      conflictDetail: item.conflict_detail,
      blockingItemKey: item.blocking_item_key,
      confidenceLevel: item.confidence_level,
      confidenceScore: item.confidence_score
    }));

  const conflictCount = commitments.filter((c) => c.conflictFlag).length;

  logger.info('action_check_deal_commitments_succeeded', {
    projectKey: projectKey ?? null,
    epicKey: epicKey ?? null,
    rawCount: page.items.length,
    accessibleCount: commitments.length,
    conflictCount,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    filter: {
      projectKey: projectKey ?? null,
      epicKey: epicKey ?? null
    },
    totalMatches: commitments.length,
    conflictCount,
    hasMore: page.hasMore,
    commitments
  };
}
