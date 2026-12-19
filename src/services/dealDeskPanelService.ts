import { route } from '@forge/api';
import {
  ActionJiraUserRequestFn,
  defaultActionJiraRequest,
  verifyUserIssueAccess
} from '../actions/actionUtils';
import {
  EscalateQuestionToSmeResult,
  handleEscalateQuestionToSme
} from '../actions/escalateQuestionToSmeAction';
import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import {
  ApprovalAuditLogRecord,
  CreateCitationInput,
  CreateRetrievedEvidenceInput,
  RfpCitationRecord,
  RfpQuestionRecord,
  RfpRunRecord,
  TwgHealthStatus
} from '../db/types';
import { computeConfidenceScore } from '../domain/confidenceScorer';
import { evaluateRoadmapConflicts } from '../domain/conflictEngine';
import { serializeSanitizedCsv } from '../domain/csvSanitizer';
import { trimAtWordBoundary } from '../providers/confluenceExcerpt';
import { resilientContextProvider } from '../providers/resilientContextProvider';
import {
  ContextBundle,
  ContextProvider,
  mergeConfluenceDocs
} from '../providers/types';
import {
  buildMultipartFileBody,
  JiraAttachmentSummary,
  listIssueRfpAttachments
} from './rfpIngestionService';

export interface DealDeskPanelServiceDeps {
  repo?: Pick<
    RfpRepository,
    | 'listRunsByIssueKey'
    | 'getRunById'
    | 'updateRunStatus'
    | 'listQuestionsByRun'
    | 'countQuestionsByRunAndStatus'
    | 'getQuestionById'
    | 'listCitationsByQuestion'
    | 'listCitationsByRun'
    | 'updateQuestionDraftOptimistic'
    | 'approveQuestionOptimistic'
    | 'escalateQuestionOptimistic'
    | 'replaceRetrievedEvidence'
    | 'updateQuestionConflictSnapshot'
    | 'listAuditLogByRun'
    | 'appendAuditLog'
  >;
  contextProvider?: ContextProvider;
  requestJiraAsUser?: ActionJiraUserRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

export interface WorkspaceSummaryCounters {
  total: number;
  pending: number;
  drafted: number;
  conflicts: number;
  lowConfidence: number;
  escalated: number;
  approved: number;
}

export interface WorkspaceQuestionRow extends RfpQuestionRecord {
  citations: RfpCitationRecord[];
  confidenceExplanation: string;
}

export type PanelServiceResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      errorCode: string;
      error: string;
      expectedVersion?: number;
      currentVersion?: number;
      unapprovedCount?: number;
      unresolvedConflictCount?: number;
    };

const LOOM_URL_ID_RE = /loom\.com\/share\/([a-zA-Z0-9]{16,64})/gi;

function extractLoomIdsFromIssuePayload(raw: unknown): string[] {
  const serialized = JSON.stringify(raw ?? '');
  const ids = new Set<string>();
  const regex = new RegExp(LOOM_URL_ID_RE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(serialized)) !== null) {
    if (match[1]) {
      ids.add(match[1]);
    }
  }
  return [...ids];
}

function buildConfidenceExplanationFromRow(
  question: RfpQuestionRecord,
  citations: ReadonlyArray<RfpCitationRecord>
): string {
  if (question.confidence_score === null) {
    return 'Not yet scored — awaiting Rovo or deterministic scan.';
  }
  const breakdown = computeConfidenceScore({
    citations: citations.map((c) => ({
      sourceType: c.source_type,
      sourceAri: c.source_ari,
      sourceUpdatedAt: c.source_updated_at
    })),
    conflictFlag: question.conflict_flag
  });
  return breakdown.explanation;
}

async function loadAllQuestionsForRun(
  repo: Pick<RfpRepository, 'listQuestionsByRun'>,
  runId: string
): Promise<RfpQuestionRecord[]> {
  const all: RfpQuestionRecord[] = [];
  let offset = 0;
  for (let page = 0; page < 3; page += 1) {
    const res = await repo.listQuestionsByRun(runId, { limit: 100, offset });
    all.push(...res.items);
    if (!res.hasMore) {
      break;
    }
    offset += 100;
  }
  return all;
}

async function loadAllCitationsForRun(
  repo: Pick<RfpRepository, 'listCitationsByRun'>,
  runId: string
): Promise<Map<string, RfpCitationRecord[]>> {
  const map = new Map<string, RfpCitationRecord[]>();
  let offset = 0;
  for (let page = 0; page < 10; page += 1) {
    const res = await repo.listCitationsByRun(runId, { limit: 100, offset });
    for (const cit of res.items) {
      const list = map.get(cit.question_id) ?? [];
      list.push(cit);
      map.set(cit.question_id, list);
    }
    if (!res.hasMore) {
      break;
    }
    offset += 100;
  }
  return map;
}

function computeWorkspaceSummary(
  questions: ReadonlyArray<RfpQuestionRecord>
): WorkspaceSummaryCounters {
  let pending = 0;
  let drafted = 0;
  let conflicts = 0;
  let lowConfidence = 0;
  let escalated = 0;
  let approved = 0;

  for (const q of questions) {
    if (q.status === 'PENDING') pending += 1;
    else if (q.status === 'DRAFTED') drafted += 1;
    else if (q.status === 'ESCALATED') escalated += 1;
    else if (q.status === 'APPROVED') approved += 1;

    if (q.conflict_flag) conflicts += 1;
    if (q.confidence_level === 'LOW') lowConfidence += 1;
  }

  return {
    total: questions.length,
    pending,
    drafted,
    conflicts,
    lowConfidence,
    escalated,
    approved
  };
}

function formatSecLabel(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function buildDeterministicDraftFromBundle(
  bundle: ContextBundle,
  conflictDetail: string | null,
  blockingItemKey?: string | null
): string {
  const parts: string[] = [];

  if (bundle.confluenceDocs[0]) {
    const doc = bundle.confluenceDocs[0];
    const snippet = doc.excerpt.trim()
      ? trimAtWordBoundary(doc.excerpt.trim(), 320)
      : `See authoritative documentation "${doc.title}".`;
    parts.push(`Per Confluence (${doc.title}): ${snippet}`);
  }

  if (bundle.loomTranscripts[0]) {
    const loom = bundle.loomTranscripts[0];
    const who = loom.speakerName ? `${loom.speakerName} ` : '';
    parts.push(
      `Per Loom (${loom.title} @ ${formatSecLabel(loom.timestampSec)}): ${who}noted "${loom.phraseValue.slice(0, 220)}"`
    );
  }

  if (parts.length === 0) {
    const preferredRoadmap = blockingItemKey
      ? bundle.roadmapItems.find(
          (i) => i.key.toUpperCase() === blockingItemKey.toUpperCase()
        ) ?? bundle.roadmapItems[0]
      : bundle.roadmapItems[0];
    if (preferredRoadmap) {
      parts.push(
        `Tracked on Jira roadmap ${preferredRoadmap.key} (${preferredRoadmap.summary}, status: ${preferredRoadmap.status}${preferredRoadmap.dueDate ? `, due: ${preferredRoadmap.dueDate}` : ''}). Requires SME verification for final buyer wording.`
      );
    } else {
      parts.push(
        'Requires SME verification — no grounded Confluence, Loom, or Jira roadmap source found.'
      );
    }
  }

  if (conflictDetail) {
    parts.push(`Roadmap Conflict Warning: ${conflictDetail}`);
  }

  return parts.join('\n\n');
}

async function syncRunApprovedStatusIfComplete(
  repo: Pick<RfpRepository, 'countQuestionsByRunAndStatus' | 'updateRunStatus'>,
  runId: string
): Promise<void> {
  const [total, approved] = await Promise.all([
    repo.countQuestionsByRunAndStatus(runId),
    repo.countQuestionsByRunAndStatus(runId, 'APPROVED')
  ]);
  if (total > 0 && total === approved) {
    await repo.updateRunStatus(runId, { status: 'APPROVED' });
  }
}

export async function getDealDeskWorkspace(
  params: { issueKey: string; runId?: string },
  deps?: DealDeskPanelServiceDeps
): Promise<
  PanelServiceResult<{
    issueKey: string;
    issueSummary: string | null;
    attachments: JiraAttachmentSummary[];
    runs: RfpRunRecord[];
    activeRun: RfpRunRecord | null;
    questions: WorkspaceQuestionRow[];
    summary: WorkspaceSummaryCounters;
  }>
> {
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: access.status === 403 || access.status === 404 ? 'ACCESS_DENIED' : 'JIRA_API_ERROR',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const [attachments, runsPage] = await Promise.all([
    listIssueRfpAttachments(params.issueKey, { requestJiraAsUser: requestJira }),
    repo.listRunsByIssueKey(params.issueKey, { limit: 10, offset: 0 })
  ]);

  let activeRun: RfpRunRecord | null = null;
  if (params.runId) {
    const requested = await repo.getRunById(params.runId);
    if (!requested || requested.issue_key !== params.issueKey) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        error: `RFP run ${params.runId} was not found on ${params.issueKey}.`
      };
    }
    activeRun = requested;
  } else {
    activeRun = runsPage.items[0] ?? null;
  }

  if (!activeRun) {
    return {
      ok: true,
      issueKey: params.issueKey,
      issueSummary: access.summary,
      attachments,
      runs: runsPage.items,
      activeRun: null,
      questions: [],
      summary: {
        total: 0,
        pending: 0,
        drafted: 0,
        conflicts: 0,
        lowConfidence: 0,
        escalated: 0,
        approved: 0
      }
    };
  }

  const [rawQuestions, citationsByQuestion] = await Promise.all([
    loadAllQuestionsForRun(repo, activeRun.id),
    loadAllCitationsForRun(repo, activeRun.id)
  ]);

  const questions: WorkspaceQuestionRow[] = rawQuestions.map((q) => {
    const citations = citationsByQuestion.get(q.id) ?? [];
    return {
      ...q,
      citations,
      confidenceExplanation: buildConfidenceExplanationFromRow(q, citations)
    };
  });

  return {
    ok: true,
    issueKey: params.issueKey,
    issueSummary: access.summary,
    attachments,
    runs: runsPage.items,
    activeRun,
    questions,
    summary: computeWorkspaceSummary(rawQuestions)
  };
}

export async function updateDraftRowHuman(
  params: {
    issueKey: string;
    questionId: string;
    expectedVersion: number;
    draftAnswer: string;
    accountId: string;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<PanelServiceResult<{ question: WorkspaceQuestionRow }>> {
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const existing = await repo.getQuestionById(params.questionId);
  if (!existing) {
    return { ok: false, errorCode: 'NOT_FOUND', error: `Question ${params.questionId} was not found.` };
  }

  const run = await repo.getRunById(existing.run_id);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `Question ${params.questionId} does not belong to ${params.issueKey}.`
    };
  }

  const citationsPage = await repo.listCitationsByQuestion(existing.id, { limit: 50, offset: 0 });
  const score = computeConfidenceScore({
    citations: citationsPage.items.map((c) => ({
      sourceType: c.source_type,
      sourceAri: c.source_ari,
      sourceUpdatedAt: c.source_updated_at
    })),
    conflictFlag: existing.conflict_flag
  });

  const nextStatus = existing.status === 'ESCALATED' ? 'ESCALATED' : 'DRAFTED';
  const updateRes = await repo.updateQuestionDraftOptimistic({
    questionId: existing.id,
    expectedVersion: params.expectedVersion,
    draftAnswer: params.draftAnswer,
    confidenceLevel: score.level,
    confidenceScore: score.score,
    conflictFlag: existing.conflict_flag,
    conflictDetail: existing.conflict_detail,
    blockingItemKey: existing.blocking_item_key,
    status: nextStatus,
    actorAccountId: params.accountId,
    auditAction: 'HUMAN_EDIT_SAVED',
    auditNote: 'Inline draft edit saved in Jira Issue Panel'
  });

  if (!updateRes.ok) {
    return {
      ok: false,
      errorCode: updateRes.code,
      error: updateRes.message,
      ...(updateRes.code === 'CONFLICT_STALE_VERSION'
        ? {
            expectedVersion: updateRes.expectedVersion,
            currentVersion: updateRes.currentVersion
          }
        : {})
    };
  }

  return {
    ok: true,
    question: {
      ...updateRes.data,
      citations: citationsPage.items,
      confidenceExplanation: score.explanation
    }
  };
}

export async function approveRowHuman(
  params: {
    issueKey: string;
    questionId: string;
    expectedVersion: number;
    draftAnswer?: string;
    note?: string;
    accountId: string;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<PanelServiceResult<{ question: WorkspaceQuestionRow }>> {
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const existing = await repo.getQuestionById(params.questionId);
  if (!existing) {
    return { ok: false, errorCode: 'NOT_FOUND', error: `Question ${params.questionId} was not found.` };
  }

  const run = await repo.getRunById(existing.run_id);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `Question ${params.questionId} does not belong to ${params.issueKey}.`
    };
  }

  const finalAnswer = (params.draftAnswer ?? existing.draft_answer ?? '').trim();
  if (!finalAnswer) {
    return {
      ok: false,
      errorCode: 'EMPTY_DRAFT',
      error: 'Cannot approve a question with an empty draft answer.'
    };
  }

  const approveRes = await repo.approveQuestionOptimistic({
    questionId: existing.id,
    expectedVersion: params.expectedVersion,
    draftAnswer: params.draftAnswer ?? null,
    actorAccountId: params.accountId,
    note: params.note ?? 'Approved in Deal Desk Jira Panel'
  });

  if (!approveRes.ok) {
    return {
      ok: false,
      errorCode: approveRes.code,
      error: approveRes.message,
      ...(approveRes.code === 'CONFLICT_STALE_VERSION'
        ? {
            expectedVersion: approveRes.expectedVersion,
            currentVersion: approveRes.currentVersion
          }
        : {})
    };
  }

  await syncRunApprovedStatusIfComplete(repo, run.id);

  const citationsPage = await repo.listCitationsByQuestion(existing.id, { limit: 50, offset: 0 });
  return {
    ok: true,
    question: {
      ...approveRes.data,
      citations: citationsPage.items,
      confidenceExplanation: buildConfidenceExplanationFromRow(
        approveRes.data,
        citationsPage.items
      )
    }
  };
}

export async function bulkApproveRowsHuman(
  params: {
    issueKey: string;
    runId: string;
    items: ReadonlyArray<{ questionId: string; expectedVersion: number }>;
    note?: string;
    accountId: string;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<
  PanelServiceResult<{
    approvedIds: string[];
    skippedConflictIds: string[];
    skippedEmptyIds: string[];
    staleVersionIds: string[];
  }>
> {
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const run = await repo.getRunById(params.runId);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `RFP run ${params.runId} was not found on ${params.issueKey}.`
    };
  }

  const approvedIds: string[] = [];
  const skippedConflictIds: string[] = [];
  const skippedEmptyIds: string[] = [];
  const staleVersionIds: string[] = [];

  for (const item of params.items) {
    const q = await repo.getQuestionById(item.questionId);
    if (!q || q.run_id !== run.id) {
      continue;
    }
    if (q.conflict_flag) {
      skippedConflictIds.push(q.id);
      continue;
    }
    if (!q.draft_answer || !q.draft_answer.trim()) {
      skippedEmptyIds.push(q.id);
      continue;
    }
    const res = await repo.approveQuestionOptimistic({
      questionId: q.id,
      expectedVersion: item.expectedVersion,
      actorAccountId: params.accountId,
      note: params.note ?? 'Bulk approved in Deal Desk Jira Panel'
    });
    if (res.ok) {
      approvedIds.push(q.id);
    } else if (res.code === 'CONFLICT_STALE_VERSION') {
      staleVersionIds.push(q.id);
    }
  }

  if (approvedIds.length > 0) {
    await syncRunApprovedStatusIfComplete(repo, run.id);
  }

  return {
    ok: true,
    approvedIds,
    skippedConflictIds,
    skippedEmptyIds,
    staleVersionIds
  };
}

export async function escalateRowManualHuman(
  params: {
    issueKey: string;
    questionId: string;
    reason: string;
    accountId: string;
    cloudId?: string | null;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<EscalateQuestionToSmeResult> {
  const repo = deps?.repo ?? rfpRepository;
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;
  await ensureReady();

  const q = await repo.getQuestionById(params.questionId);
  if (!q) {
    return { ok: false, errorCode: 'NOT_FOUND', error: `Question ${params.questionId} was not found.` };
  }
  const run = await repo.getRunById(q.run_id);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `Question ${params.questionId} does not belong to ${params.issueKey}.`
    };
  }

  return handleEscalateQuestionToSme(
    { questionId: params.questionId, reason: params.reason },
    { accountId: params.accountId, cloudId: params.cloudId ?? null },
    {
      repo,
      contextProvider: deps?.contextProvider,
      requestJiraAsUser: deps?.requestJiraAsUser,
      ensureSchemaReady: deps?.ensureSchemaReady
    }
  );
}

interface RawEscalationIssueResponse {
  key?: string;
  fields?: {
    summary?: string;
    description?: unknown;
    comment?: {
      comments?: Array<{
        body?: unknown;
      }>;
    };
  };
}

/**
 * Loom Re-Sync Loop: inspects the SME escalation Jira Subtask for newly pasted
 * Loom video links, queries Teamwork Graph LoomTranscript phrases, refreshes the
 * draft answer + LOOM citations, and recomputes objective confidence score.
 */
export async function resyncLoomAnswer(
  params: {
    issueKey: string;
    questionId: string;
    accountId: string;
    cloudId?: string | null;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<
  PanelServiceResult<{
    syncedLoomCount: number;
    question: WorkspaceQuestionRow;
  }>
> {
  const startedAt = Date.now();
  const repo = deps?.repo ?? rfpRepository;
  const contextProvider = deps?.contextProvider ?? resilientContextProvider;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const existing = await repo.getQuestionById(params.questionId);
  if (!existing) {
    return { ok: false, errorCode: 'NOT_FOUND', error: `Question ${params.questionId} was not found.` };
  }

  const run = await repo.getRunById(existing.run_id);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `Question ${params.questionId} does not belong to ${params.issueKey}.`
    };
  }

  if (!existing.escalation_issue_key) {
    return {
      ok: false,
      errorCode: 'NOT_ESCALATED',
      error: 'This row has not been escalated to a Jira SME subtask yet.'
    };
  }

  const escRes = await requestJira(
    route`/rest/api/3/issue/${existing.escalation_issue_key}?fields=summary,description,comment`,
    { headers: { Accept: 'application/json' } }
  );

  if (!escRes.ok) {
    return {
      ok: false,
      errorCode: `JIRA_HTTP_${escRes.status}`,
      error: `Failed to inspect escalation subtask ${existing.escalation_issue_key} (HTTP ${escRes.status}).`
    };
  }

  const escData = (await escRes.json()) as RawEscalationIssueResponse;
  const loomVideoIds = extractLoomIdsFromIssuePayload({
    description: escData.fields?.description,
    comments: escData.fields?.comment?.comments ?? []
  });

  if (loomVideoIds.length === 0) {
    return {
      ok: false,
      errorCode: 'NO_LOOM_LINK_FOUND',
      error: `No Loom video link (loom.com/share/...) was found in ${existing.escalation_issue_key} comments or description yet.`
    };
  }

  const bundle = await contextProvider.getContext({
    issueKey: params.issueKey,
    questionText: existing.question_text,
    category: existing.category,
    loomVideoIds,
    cloudId: params.cloudId ?? null
  });

  if (bundle.loomTranscripts.length === 0) {
    return {
      ok: false,
      errorCode: 'LOOM_TRANSCRIPT_UNAVAILABLE',
      error: `Found Loom video (${loomVideoIds[0]}), but Teamwork Graph has not indexed its transcript yet or read:graph:video:loom is restricted.`
    };
  }

  const existingCitationsPage = await repo.listCitationsByQuestion(existing.id, {
    limit: 50,
    offset: 0
  });

  const mergedCitationsMap = new Map<string, CreateCitationInput>();
  for (const cit of existingCitationsPage.items) {
    mergedCitationsMap.set(cit.source_ari, {
      sourceType: cit.source_type,
      sourceAri: cit.source_ari,
      sourceUrl: cit.source_url,
      title: cit.title,
      excerpt: cit.excerpt,
      timestampSec: cit.timestamp_sec,
      sourceUpdatedAt: cit.source_updated_at
    });
  }

  for (const loom of bundle.loomTranscripts) {
    mergedCitationsMap.set(loom.videoAri, {
      sourceType: 'LOOM',
      sourceAri: loom.videoAri,
      sourceUrl: loom.timestampedUrl || loom.url,
      title: loom.title.slice(0, 255),
      excerpt: loom.phraseValue.slice(0, 500),
      timestampSec: loom.timestampSec,
      sourceUpdatedAt: loom.recordedAt
    });
  }

  const mergedCitations = [...mergedCitationsMap.values()];
  const topLoom = bundle.loomTranscripts[0]!;
  const speaker = topLoom.speakerName ? `${topLoom.speakerName} ` : '';
  const synthesizedDraft =
    `${speaker}confirmed via Loom (${topLoom.title} @ ${formatSecLabel(topLoom.timestampSec)}): "${topLoom.phraseValue}"` +
    (existing.conflict_detail ? `\n\nRoadmap Conflict Note: ${existing.conflict_detail}` : '');

  const score = computeConfidenceScore({
    citations: mergedCitations.map((c) => ({
      sourceType: c.sourceType,
      sourceAri: c.sourceAri,
      sourceUpdatedAt: c.sourceUpdatedAt
    })),
    conflictFlag: existing.conflict_flag
  });

  const updateRes = await repo.updateQuestionDraftOptimistic({
    questionId: existing.id,
    expectedVersion: existing.version,
    draftAnswer: synthesizedDraft,
    confidenceLevel: score.level,
    confidenceScore: score.score,
    conflictFlag: existing.conflict_flag,
    conflictDetail: existing.conflict_detail,
    blockingItemKey: existing.blocking_item_key,
    status: 'DRAFTED',
    actorAccountId: params.accountId,
    auditAction: 'LOOM_RESYNC_DRAFTED',
    auditNote: `Synced Loom transcript from ${existing.escalation_issue_key} (${loomVideoIds.join(', ')})`,
    citations: mergedCitations
  });

  if (!updateRes.ok) {
    return {
      ok: false,
      errorCode: updateRes.code,
      error: updateRes.message,
      ...(updateRes.code === 'CONFLICT_STALE_VERSION'
        ? {
            expectedVersion: updateRes.expectedVersion,
            currentVersion: updateRes.currentVersion
          }
        : {})
    };
  }

  const updatedCitationsPage = await repo.listCitationsByQuestion(existing.id, {
    limit: 50,
    offset: 0
  });

  logger.info('loom_resync_completed', {
    issueKey: params.issueKey,
    runId: run.id,
    questionId: existing.id,
    escalationIssueKey: existing.escalation_issue_key,
    syncedLoomCount: bundle.loomTranscripts.length,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    syncedLoomCount: bundle.loomTranscripts.length,
    question: {
      ...updateRes.data,
      citations: updatedCitationsPage.items,
      confidenceExplanation: score.explanation
    }
  };
}

/**
 * Graceful Rovo-Unavailable Fallback: scans pending rows directly in the
 * backend using `ContextProvider` + deterministic `conflictEngine` + `confidenceScorer`.
 */
export async function runDeterministicFallbackScan(
  params: {
    issueKey: string;
    runId: string;
    projectKey?: string;
    maxRows: number;
    accountId: string;
    cloudId?: string | null;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<
  PanelServiceResult<{
    processedCount: number;
    remainingPendingCount: number;
    conflictsFound: number;
    providerHealth: TwgHealthStatus;
  }>
> {
  const startedAt = Date.now();
  const repo = deps?.repo ?? rfpRepository;
  const contextProvider = deps?.contextProvider ?? resilientContextProvider;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const run = await repo.getRunById(params.runId);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `RFP run ${params.runId} was not found on ${params.issueKey}.`
    };
  }

  const pendingPage = await repo.listQuestionsByRun(run.id, {
    status: 'PENDING',
    limit: params.maxRows,
    offset: 0
  });

  let processedCount = 0;
  let conflictsFound = 0;
  let lastHealth: TwgHealthStatus = run.twg_health;

  for (const question of pendingPage.items) {
    const bundle = await contextProvider.getContext({
      issueKey: params.issueKey,
      questionText: question.question_text,
      category: question.category,
      projectKey: params.projectKey ?? null,
      cloudId: params.cloudId ?? null
    });
    lastHealth = bundle.providerHealth;

    const conflict = evaluateRoadmapConflicts({
      requestedDate: question.requested_date,
      roadmapItems: bundle.roadmapItems
    });
    if (conflict.hasConflict) {
      conflictsFound += 1;
    }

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
      conflictFlag: conflict.hasConflict,
      conflictDetail: conflict.detail,
      blockingItemKey: conflict.blockingItemKey
    });

    const dedupedConfluence = mergeConfluenceDocs(bundle.confluenceDocs);
    const citationsForDraft: CreateCitationInput[] = [
      ...dedupedConfluence.slice(0, 2).map((doc) => ({
        sourceType: 'CONFLUENCE' as const,
        sourceAri: doc.ari,
        sourceUrl: doc.url,
        title: doc.title.slice(0, 255),
        excerpt: doc.excerpt ? doc.excerpt.slice(0, 500) : null,
        timestampSec: null,
        sourceUpdatedAt: doc.lastUpdatedAt
      })),
      ...bundle.loomTranscripts.slice(0, 2).map((loom) => ({
        sourceType: 'LOOM' as const,
        sourceAri: loom.videoAri,
        sourceUrl: loom.timestampedUrl || loom.url,
        title: loom.title.slice(0, 255),
        excerpt: loom.phraseValue ? loom.phraseValue.slice(0, 500) : null,
        timestampSec: loom.timestampSec,
        sourceUpdatedAt: loom.recordedAt
      }))
    ];

    if (conflict.hasConflict && conflict.blockingItemKey) {
      const blockingItem = bundle.roadmapItems.find(
        (item) => item.key.toUpperCase() === conflict.blockingItemKey!.toUpperCase()
      );
      if (
        blockingItem &&
        !citationsForDraft.some(
          (c) =>
            c.sourceType === 'JIRA' &&
            (c.sourceAri === blockingItem.ari || c.sourceUrl === blockingItem.url)
        )
      ) {
        citationsForDraft.push({
          sourceType: 'JIRA',
          sourceAri: blockingItem.ari,
          sourceUrl: blockingItem.url,
          title: `${blockingItem.key}: ${blockingItem.summary}`.slice(0, 255),
          excerpt: `Status: ${blockingItem.status}${blockingItem.dueDate ? ` | Due: ${blockingItem.dueDate}` : ''}`,
          timestampSec: null,
          sourceUpdatedAt: null
        });
      }
    }

    if (citationsForDraft.length === 0 && bundle.roadmapItems[0]) {
      const item = bundle.roadmapItems[0];
      citationsForDraft.push({
        sourceType: 'JIRA',
        sourceAri: item.ari,
        sourceUrl: item.url,
        title: `${item.key}: ${item.summary}`.slice(0, 255),
        excerpt: `Status: ${item.status}`,
        timestampSec: null,
        sourceUpdatedAt: null
      });
    }

    const score = computeConfidenceScore({
      citations: citationsForDraft.map((c) => ({
        sourceType: c.sourceType,
        sourceAri: c.sourceAri,
        sourceUpdatedAt: c.sourceUpdatedAt
      })),
      conflictFlag: conflict.hasConflict
    });

    const draftAnswer = buildDeterministicDraftFromBundle(
      { ...bundle, confluenceDocs: dedupedConfluence },
      conflict.detail,
      conflict.blockingItemKey
    );
    const saved = await repo.updateQuestionDraftOptimistic({
      questionId: question.id,
      expectedVersion: question.version,
      draftAnswer,
      confidenceLevel: score.level,
      confidenceScore: score.score,
      conflictFlag: conflict.hasConflict,
      conflictDetail: conflict.detail,
      blockingItemKey: conflict.blockingItemKey,
      status: 'DRAFTED',
      actorAccountId: params.accountId,
      auditAction: 'DETERMINISTIC_SCAN_SAVED',
      auditNote: `Deterministic fallback scan (${bundle.providerHealth})`,
      citations: citationsForDraft
    });

    if (saved.ok) {
      processedCount += 1;
    }
  }

  const nextStatus = run.status === 'READY' && processedCount > 0 ? 'DRAFTING' : run.status;
  await repo.updateRunStatus(run.id, {
    status: nextStatus,
    twgHealth: lastHealth
  });

  const remainingPendingCount = await repo.countQuestionsByRunAndStatus(run.id, 'PENDING');

  logger.info('deterministic_fallback_scan_completed', {
    issueKey: params.issueKey,
    runId: run.id,
    processedCount,
    remainingPendingCount,
    conflictsFound,
    providerHealth: lastHealth,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    processedCount,
    remainingPendingCount,
    conflictsFound,
    providerHealth: lastHealth
  };
}

interface RawJiraAttachmentUploadItem {
  id?: string | number;
  filename?: string;
}

export async function exportApprovedSpreadsheet(
  params: {
    issueKey: string;
    runId: string;
    forceIncludeUnapproved: boolean;
    accountId: string;
  },
  deps?: DealDeskPanelServiceDeps
): Promise<
  PanelServiceResult<{
    fileName: string;
    attachmentId: string | null;
    rowCount: number;
    csvContentBase64: string;
    mimeType: string;
  }>
> {
  const startedAt = Date.now();
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const run = await repo.getRunById(params.runId);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `RFP run ${params.runId} was not found on ${params.issueKey}.`
    };
  }

  const [questions, citationsByQuestion] = await Promise.all([
    loadAllQuestionsForRun(repo, run.id),
    loadAllCitationsForRun(repo, run.id)
  ]);

  const unapprovedCount = questions.filter((q) => q.status !== 'APPROVED').length;
  const unresolvedConflictCount = questions.filter(
    (q) => q.conflict_flag && q.status !== 'APPROVED'
  ).length;

  if (!params.forceIncludeUnapproved && unapprovedCount > 0) {
    return {
      ok: false,
      errorCode: 'UNAPPROVED_ROWS_REMAIN',
      unapprovedCount,
      unresolvedConflictCount,
      error: `${unapprovedCount} row(s) are not yet approved (${unresolvedConflictCount} with unresolved roadmap conflicts). Approve all rows or confirm partial export.`
    };
  }

  const headers = [
    'Row',
    'Category',
    'Question',
    'Requested Date',
    'Status',
    'Confidence',
    'Roadmap Conflict',
    'Blocking Epic',
    'Approved Answer',
    'Citations'
  ];

  const rows = questions.map((q) => {
    const cits = citationsByQuestion.get(q.id) ?? [];
    const citationText = cits.map((c) => `${c.title} (${c.source_url})`).join(' | ');
    const confidenceText =
      q.confidence_score !== null && q.confidence_level
        ? `${q.confidence_level} (${q.confidence_score}/100)`
        : 'N/A';
    return [
      q.row_index,
      q.category ?? '',
      q.question_text,
      q.requested_date ?? '',
      q.status,
      confidenceText,
      q.conflict_flag ? q.conflict_detail ?? 'YES' : 'None',
      q.blocking_item_key ?? '',
      q.draft_answer ?? '',
      citationText
    ];
  });

  const sanitizedCsv = serializeSanitizedCsv(headers, rows, { includeBom: true });
  const baseStem = run.file_name.replace(/\.(csv|xlsx)$/i, '').replace(/[^A-Za-z0-9_-]+/g, '_');
  const exportFileName = `${params.issueKey}_${baseStem}_verified.csv`;
  const csvBuffer = Buffer.from(sanitizedCsv, 'utf8');

  const { body, contentType } = buildMultipartFileBody(
    exportFileName,
    csvBuffer,
    'text/csv'
  );

  const uploadRes = await requestJira(
    route`/rest/api/3/issue/${params.issueKey}/attachments`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'X-Atlassian-Token': 'no-check',
        'Content-Type': contentType
      },
      body
    }
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    logger.error('export_jira_attachment_upload_failed', {
      issueKey: params.issueKey,
      runId: run.id,
      status: uploadRes.status,
      errText
    });
    return {
      ok: false,
      errorCode: `JIRA_HTTP_${uploadRes.status}`,
      error: `Failed to attach exported CSV to ${params.issueKey} (HTTP ${uploadRes.status}).`
    };
  }

  const uploaded = (await uploadRes.json()) as RawJiraAttachmentUploadItem[];
  const attachmentId = uploaded[0]?.id !== undefined ? String(uploaded[0].id) : null;

  await repo.appendAuditLog({
    runId: run.id,
    questionId: questions[0]?.id ?? run.id,
    actorAccountId: params.accountId,
    action: 'EXPORT_COMPLETED',
    previousStatus: run.status,
    newStatus: run.status,
    note: `Exported ${questions.length} rows (${unapprovedCount} unapproved) as ${exportFileName}`
  });

  logger.info('export_spreadsheet_completed', {
    issueKey: params.issueKey,
    runId: run.id,
    attachmentId,
    rowCount: questions.length,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    fileName: exportFileName,
    attachmentId,
    rowCount: questions.length,
    csvContentBase64: csvBuffer.toString('base64'),
    mimeType: 'text/csv;charset=utf-8'
  };
}

export async function getAuditTrail(
  params: { issueKey: string; runId: string; limit: number; offset: number },
  deps?: DealDeskPanelServiceDeps
): Promise<
  PanelServiceResult<{
    items: ApprovalAuditLogRecord[];
    hasMore: boolean;
  }>
> {
  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  const access = await verifyUserIssueAccess(params.issueKey, requestJira);
  if (!access.ok) {
    return {
      ok: false,
      errorCode: 'ACCESS_DENIED',
      error: `Cannot access Jira issue ${params.issueKey} (HTTP ${access.status}).`
    };
  }

  await ensureReady();

  const run = await repo.getRunById(params.runId);
  if (!run || run.issue_key !== params.issueKey) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      error: `RFP run ${params.runId} was not found on ${params.issueKey}.`
    };
  }

  const page = await repo.listAuditLogByRun(run.id, {
    limit: params.limit,
    offset: params.offset
  });

  return {
    ok: true,
    items: page.items,
    hasMore: page.hasMore
  };
}
