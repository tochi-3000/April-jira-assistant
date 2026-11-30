import { route } from '@forge/api';
import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import { EscalateQuestionToSmeInputSchema } from '../domain/schemas';
import { resilientContextProvider } from '../providers/resilientContextProvider';
import { ContextProvider } from '../providers/types';
import {
  ActionJiraUserRequestFn,
  defaultActionJiraRequest,
  extractActionContext,
  resolveActingUserAccountId,
  verifyUserIssueAccess
} from './actionUtils';

export const LOOM_RECORDING_PROMPT =
  'Record a 60-second Loom answering this buyer question and paste the link here so Deal Desk can auto-index your answer.';

export interface EscalateQuestionToSmeDependencies {
  repo?: Pick<
    RfpRepository,
    'getQuestionById' | 'getRunById' | 'escalateQuestionOptimistic'
  >;
  contextProvider?: ContextProvider;
  requestJiraAsUser?: ActionJiraUserRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

interface RawJiraProjectResponse {
  key?: string;
  lead?: {
    accountId?: string;
    displayName?: string;
  };
  issueTypes?: Array<{
    id?: string;
    name?: string;
    subtask?: boolean;
  }>;
}

interface RawCreateIssueResponse {
  id?: string;
  key?: string;
}

export type EscalateQuestionToSmeResult =
  | {
      ok: true;
      deduplicated: boolean;
      questionId: string;
      status: 'ESCALATED';
      escalationIssueKey: string;
      assignedSme: {
        accountId: string | null;
        displayName: string | null;
        ownershipReason: string | null;
      };
      loomPromptIncluded: boolean;
    }
  | {
      ok: false;
      errorCode: string;
      error: string;
    };

function buildSubtaskSummary(
  issueKey: string,
  rowIndex: number,
  questionText: string
): string {
  const cleanQuestion = questionText.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const prefix = `[Deal Desk SME] ${issueKey} Row ${rowIndex}: `;
  const maxBodyLen = Math.max(20, 240 - prefix.length);
  const clipped =
    cleanQuestion.length > maxBodyLen
      ? `${cleanQuestion.slice(0, maxBodyLen - 3)}...`
      : cleanQuestion;
  return `${prefix}${clipped}`;
}

function buildSubtaskAdfDescription(params: {
  issueKey: string;
  rowIndex: number;
  category: string | null;
  requestedDate: string | null;
  questionText: string;
  reason: string;
  ownershipReason: string | null;
}) {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'heading',
        attrs: { level: 3 },
        content: [{ type: 'text', text: 'Loom Verification Request' }]
      },
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: LOOM_RECORDING_PROMPT,
            marks: [{ type: 'strong' }]
          }
        ]
      },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: `Deal Desk Issue: ${params.issueKey} (Row #${params.rowIndex})` },
          { type: 'hardBreak' },
          { type: 'text', text: `Category: ${params.category ?? 'General'}` },
          { type: 'hardBreak' },
          { type: 'text', text: `Buyer Requested Date: ${params.requestedDate ?? 'Unspecified'}` },
          { type: 'hardBreak' },
          { type: 'text', text: `Escalation Reason: ${params.reason}` },
          ...(params.ownershipReason
            ? [
                { type: 'hardBreak' },
                { type: 'text', text: `SME Resolution: ${params.ownershipReason}` }
              ]
            : [])
        ]
      },
      {
        type: 'blockquote',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: params.questionText.slice(0, 2000) }]
          }
        ]
      }
    ]
  };
}

/**
 * Forge Action (`CREATE`): Resolves the domain SME via Teamwork Graph ownership
 * edges (falling back to Jira project lead), creates a Jira Subtask with a Loom
 * recording prompt under the Deal Desk parent issue, and marks the row `ESCALATED`.
 */
export async function handleEscalateQuestionToSme(
  payload: unknown,
  context?: unknown,
  deps?: EscalateQuestionToSmeDependencies
): Promise<EscalateQuestionToSmeResult> {
  const startedAt = Date.now();
  const parsed = EscalateQuestionToSmeInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }

  const { questionId, reason } = parsed.data;
  const repo = deps?.repo ?? rfpRepository;
  const contextProvider = deps?.contextProvider ?? resilientContextProvider;
  const requestJira = deps?.requestJiraAsUser ?? defaultActionJiraRequest();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;
  const { accountId: ctxAccountId, cloudId } = extractActionContext(payload, context);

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

  if (question.status === 'APPROVED') {
    return {
      ok: false,
      errorCode: 'ROW_ALREADY_APPROVED',
      error: `Question ${question.id} is already approved and cannot be escalated.`
    };
  }

  if (question.status === 'ESCALATED' && question.escalation_issue_key) {
    return {
      ok: true,
      deduplicated: true,
      questionId: question.id,
      status: 'ESCALATED',
      escalationIssueKey: question.escalation_issue_key,
      assignedSme: {
        accountId: question.escalation_sme_id,
        displayName: null,
        ownershipReason: 'Previously escalated'
      },
      loomPromptIncluded: true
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

  const projectKey = access.projectKey ?? run.issue_key.split('-')[0] ?? '';

  const [bundleResult, projectResult] = await Promise.allSettled([
    contextProvider.getContext({
      issueKey: run.issue_key,
      questionText: question.question_text,
      category: question.category,
      projectKey: projectKey || null,
      cloudId
    }),
    projectKey
      ? requestJira(route`/rest/api/3/project/${projectKey}`, {
          headers: { Accept: 'application/json' }
        })
      : Promise.resolve(null)
  ]);

  let projectMeta: RawJiraProjectResponse | null = null;
  if (projectResult.status === 'fulfilled' && projectResult.value?.ok) {
    projectMeta = (await projectResult.value.json()) as RawJiraProjectResponse;
  }

  let smeAccountId: string | null = null;
  let smeDisplayName: string | null = null;
  let ownershipReason: string | null = null;

  if (bundleResult.status === 'fulfilled') {
    const smes = bundleResult.value.candidateSmes;
    const preferred = smes.find((s) => s.accountId !== actorAccountId) ?? smes[0];
    if (preferred) {
      smeAccountId = preferred.accountId;
      smeDisplayName = preferred.displayName;
      ownershipReason = preferred.ownershipReason;
    }
  }

  if (!smeAccountId && projectMeta?.lead?.accountId) {
    smeAccountId = projectMeta.lead.accountId;
    smeDisplayName = projectMeta.lead.displayName ?? null;
    ownershipReason = `Jira project lead (${projectKey})`;
  }

  const subtaskType = projectMeta?.issueTypes?.find((t) => t.subtask === true && t.id);
  const fallbackTaskType = projectMeta?.issueTypes?.find((t) => !t.subtask && t.id);

  const issueFields: Record<string, unknown> = {
    project: { key: projectKey },
    summary: buildSubtaskSummary(run.issue_key, question.row_index, question.question_text),
    issuetype: subtaskType?.id
      ? { id: subtaskType.id }
      : fallbackTaskType?.id
        ? { id: fallbackTaskType.id }
        : { name: 'Sub-task' },
    description: buildSubtaskAdfDescription({
      issueKey: run.issue_key,
      rowIndex: question.row_index,
      category: question.category,
      requestedDate: question.requested_date,
      questionText: question.question_text,
      reason,
      ownershipReason
    })
  };

  if (subtaskType?.id || !fallbackTaskType?.id) {
    issueFields.parent = { key: run.issue_key };
  }
  if (smeAccountId) {
    issueFields.assignee = { accountId: smeAccountId };
  }

  let createRes = await requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: issueFields })
  });

  if (!createRes.ok && createRes.status === 400 && 'assignee' in issueFields) {
    logger.warn('action_escalate_retry_without_assignee', {
      issueKey: run.issue_key,
      questionId: question.id,
      smeAccountId
    });
    const fieldsWithoutAssignee = { ...issueFields };
    delete fieldsWithoutAssignee.assignee;
    createRes = await requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ fields: fieldsWithoutAssignee })
    });
  }

  if (!createRes.ok) {
    const errorText = await createRes.text();
    logger.error('action_escalate_create_issue_failed', {
      issueKey: run.issue_key,
      questionId: question.id,
      status: createRes.status,
      errorCode: `JIRA_HTTP_${createRes.status}`,
      errorText
    });
    return {
      ok: false,
      errorCode: `JIRA_HTTP_${createRes.status}`,
      error: `Failed to create Jira escalation subtask under ${run.issue_key} (HTTP ${createRes.status}).`
    };
  }

  const created = (await createRes.json()) as RawCreateIssueResponse;
  const escalationIssueKey = created.key?.trim();
  if (!escalationIssueKey) {
    return {
      ok: false,
      errorCode: 'JIRA_API_ERROR',
      error: 'Jira created escalation issue without returning an issue key.'
    };
  }

  const escalateRes = await repo.escalateQuestionOptimistic({
    questionId: question.id,
    expectedVersion: question.version,
    escalationIssueKey,
    escalationSmeId: smeAccountId,
    actorAccountId,
    note: `${reason}${ownershipReason ? ` | ${ownershipReason}` : ''}`.slice(0, 512)
  });

  if (!escalateRes.ok) {
    return {
      ok: false,
      errorCode: escalateRes.code,
      error: escalateRes.message
    };
  }

  logger.info('action_escalate_question_succeeded', {
    issueKey: run.issue_key,
    runId: run.id,
    questionId: question.id,
    escalationIssueKey,
    smeAccountId,
    durationMs: Date.now() - startedAt
  });

  return {
    ok: true,
    deduplicated: false,
    questionId: escalateRes.data.id,
    status: 'ESCALATED',
    escalationIssueKey,
    assignedSme: {
      accountId: smeAccountId,
      displayName: smeDisplayName,
      ownershipReason
    },
    loomPromptIncluded: true
  };
}
