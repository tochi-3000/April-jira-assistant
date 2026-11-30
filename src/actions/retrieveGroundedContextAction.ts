import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import { CreateRetrievedEvidenceInput, TwgHealthStatus } from '../db/types';
import {
  evaluateRoadmapConflicts,
  RoadmapConflictEvaluation
} from '../domain/conflictEngine';
import { RetrieveGroundedContextInputSchema } from '../domain/schemas';
import { resilientContextProvider } from '../providers/resilientContextProvider';
import { CandidateSme, ContextProvider, RoadmapContextItem } from '../providers/types';
import {
  ActionJiraUserRequestFn,
  defaultActionJiraRequest,
  extractActionContext,
  formatUntrustedRfpRowXml,
  verifyUserIssueAccess
} from './actionUtils';

export interface RetrieveGroundedContextDependencies {
  repo?: Pick<
    RfpRepository,
    | 'getQuestionById'
    | 'getRunById'
    | 'replaceRetrievedEvidence'
    | 'updateQuestionConflictSnapshot'
    | 'updateRunStatus'
  >;
  contextProvider?: ContextProvider;
  requestJiraAsUser?: ActionJiraUserRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

export interface RankedConfluenceEvidence {
  sourceAri: string;
  url: string;
  title: string;
  excerpt: string;
  lastUpdatedAt: string | null;
  owner: string | null;
}

export interface RankedLoomEvidence {
  sourceAri: string;
  timestampedUrl: string;
  title: string;
  speakerName: string | null;
  timestampSec: number;
  transcriptSnippet: string;
  recordedAt: string | null;
}

export type RetrieveGroundedContextResult =
  | {
      ok: true;
      questionId: string;
      runId: string;
      issueKey: string;
      providerHealth: TwgHealthStatus;
      requestedDate: string | null;
      untrustedQuestionXml: string;
      confluenceEvidence: RankedConfluenceEvidence[];
      loomEvidence: RankedLoomEvidence[];
      roadmapItems: RoadmapContextItem[];
      roadmapConflict: RoadmapConflictEvaluation;
      candidateSmes: CandidateSme[];
      hasSufficientEvidence: boolean;
    }
  | {
      ok: false;
      errorCode: string;
      error: string;
    };

/**
 * Forge Action (`GET`): Retrieves grounded Confluence, Loom transcript, and
 * Jira roadmap context via `ContextProvider` + deterministic `conflictEngine`,
 * persisting the authoritative evidence snapshot for `save_rfp_draft`.
 */
export async function handleRetrieveGroundedContext(
  payload: unknown,
  context?: unknown,
  deps?: RetrieveGroundedContextDependencies
): Promise<RetrieveGroundedContextResult> {
  const startedAt = Date.now();
  const parsed = RetrieveGroundedContextInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }

  const { questionId, projectKey } = parsed.data;
  const repo = deps?.repo ?? rfpRepository;
  const contextProvider = deps?.contextProvider ?? resilientContextProvider;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;
  const { cloudId } = extractActionContext(payload, context);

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

  const bundle = await contextProvider.getContext({
    issueKey: run.issue_key,
    questionText: question.question_text,
    category: question.category,
    projectKey: projectKey ?? null,
    cloudId
  });

  const roadmapConflict = evaluateRoadmapConflicts({
    requestedDate: question.requested_date,
    roadmapItems: bundle.roadmapItems
  });

  const evidenceItems: CreateRetrievedEvidenceInput[] = [
    ...bundle.confluenceDocs.map((doc) => ({
      sourceType: 'CONFLUENCE' as const,
      sourceAri: doc.ari,
      sourceUrl: doc.url,
      title: doc.title.slice(0, 255),
      excerpt: doc.excerpt ? doc.excerpt.slice(0, 500) : null,
      timestampSec: null,
      sourceUpdatedAt: doc.lastUpdatedAt
    })),
    ...bundle.loomTranscripts.map((loom) => ({
      sourceType: 'LOOM' as const,
      sourceAri: loom.videoAri,
      sourceUrl: loom.timestampedUrl || loom.url,
      title: loom.title.slice(0, 255),
      excerpt: loom.phraseValue ? loom.phraseValue.slice(0, 500) : null,
      timestampSec: loom.timestampSec,
      sourceUpdatedAt: loom.recordedAt
    })),
    ...bundle.roadmapItems.map((item) => ({
      sourceType: 'JIRA' as const,
      sourceAri: item.ari,
      sourceUrl: item.url,
      title: `${item.key}: ${item.summary}`.slice(0, 255),
      excerpt: `Status: ${item.status}${item.dueDate ? ` | Due: ${item.dueDate}` : ''}`,
      timestampSec: null,
      sourceUpdatedAt: null
    }))
  ];

  await repo.replaceRetrievedEvidence(run.id, question.id, evidenceItems);
  await repo.updateQuestionConflictSnapshot(question.id, {
    conflictFlag: roadmapConflict.hasConflict,
    conflictDetail: roadmapConflict.detail,
    blockingItemKey: roadmapConflict.blockingItemKey
  });

  if (run.twg_health !== bundle.providerHealth) {
    await repo.updateRunStatus(run.id, {
      status: run.status,
      twgHealth: bundle.providerHealth
    });
  }

  const hasSufficientEvidence =
    bundle.confluenceDocs.length > 0 || bundle.loomTranscripts.length > 0;

  logger.info('action_retrieve_grounded_context_succeeded', {
    issueKey: run.issue_key,
    runId: run.id,
    questionId: question.id,
    providerHealth: bundle.providerHealth,
    confluenceCount: bundle.confluenceDocs.length,
    loomCount: bundle.loomTranscripts.length,
    roadmapCount: bundle.roadmapItems.length,
    hasConflict: roadmapConflict.hasConflict,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    questionId: question.id,
    runId: run.id,
    issueKey: run.issue_key,
    providerHealth: bundle.providerHealth,
    requestedDate: question.requested_date,
    untrustedQuestionXml: formatUntrustedRfpRowXml(question),
    confluenceEvidence: bundle.confluenceDocs.map((doc) => ({
      sourceAri: doc.ari,
      url: doc.url,
      title: doc.title,
      excerpt: doc.excerpt.slice(0, 400),
      lastUpdatedAt: doc.lastUpdatedAt,
      owner: doc.owner
    })),
    loomEvidence: bundle.loomTranscripts.map((loom) => ({
      sourceAri: loom.videoAri,
      timestampedUrl: loom.timestampedUrl || loom.url,
      title: loom.title,
      speakerName: loom.speakerName,
      timestampSec: loom.timestampSec,
      transcriptSnippet: loom.phraseValue.slice(0, 400),
      recordedAt: loom.recordedAt
    })),
    roadmapItems: bundle.roadmapItems,
    roadmapConflict,
    candidateSmes: bundle.candidateSmes.slice(0, 3),
    hasSufficientEvidence
  };
}
