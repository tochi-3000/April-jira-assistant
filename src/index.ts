import api, { route } from '@forge/api';
import { AsyncEvent, InvocationError } from '@forge/events';
import Resolver from '@forge/resolver';
import sql from '@forge/sql';
import { handleCheckDealCommitments } from './actions/checkDealCommitmentsAction';
import { handleEscalateQuestionToSme } from './actions/escalateQuestionToSmeAction';
import { handleGetRfpBatch } from './actions/getRfpBatchAction';
import { handleRetrieveGroundedContext } from './actions/retrieveGroundedContextAction';
import { handleSaveRfpDraft } from './actions/saveRfpDraftAction';
import { logger } from './config/logger';
import { handleParseRfpConsumer } from './consumers/parseRfpConsumer';
import {
  handleLifecycleMigrationTrigger,
  handleSchemaMigrationConsumer,
  SchemaMigrationEventBody
} from './consumers/schemaMigrationConsumer';
import { ensureMigrated } from './db/migrations';
import { rfpRepository } from './db/rfpRepository';
import { RfpRunRecord } from './db/types';
import {
  ApproveRowInputSchema,
  BulkApproveRowsInputSchema,
  EnqueueExistingAttachmentInputSchema,
  EscalateRowManualInputSchema,
  ExportApprovedSpreadsheetInputSchema,
  ForgeSqlProbeResult,
  GetAuditTrailInputSchema,
  GetDealDeskWorkspaceInputSchema,
  GetRfpRunStatusInputSchema,
  HealthCheckInputSchema,
  IssueKeySchema,
  JiraProbeResult,
  ListIssueAttachmentsInputSchema,
  OverallPhase0Status,
  Phase0DiagnosticResult,
  ResyncLoomAnswerInputSchema,
  RunDeterministicScanInputSchema,
  SeedDemoScenarioInputSchema,
  UpdateDraftRowInputSchema,
  UploadAndEnqueueRfpInputSchema
} from './domain/schemas';
import { probeTeamworkGraph } from './providers/teamworkGraphProbe';
import {
  approveRowHuman,
  bulkApproveRowsHuman,
  escalateRowManualHuman,
  exportApprovedSpreadsheet,
  getAuditTrail,
  getDealDeskWorkspace,
  resyncLoomAnswer,
  runDeterministicFallbackScan,
  updateDraftRowHuman
} from './services/dealDeskPanelService';
import { seedDemoScenario } from './services/demoSeederService';
import {
  enqueueExistingAttachment,
  EnqueueRfpResult,
  JiraAttachmentSummary,
  listIssueRfpAttachments,
  ParseRfpEventBody,
  RfpIngestionError,
  uploadAndEnqueueRfp
} from './services/rfpIngestionService';

interface JiraMyselfResponse {
  accountId?: string;
  displayName?: string;
}

interface JiraIssueResponse {
  key?: string;
  fields?: {
    summary?: string;
  };
}

interface ForgeResolverExtension {
  issue?: {
    key?: string;
  };
}

async function probeJira(issueKey: string | null): Promise<JiraProbeResult> {
  const startedAt = Date.now();
  try {
    const myselfRes = await api.asUser().requestJira(route`/rest/api/3/myself`, {
      headers: { Accept: 'application/json' }
    });

    if (!myselfRes.ok) {
      const errorText = await myselfRes.text();
      logger.warn('jira_myself_http_error', {
        issueKey,
        status: myselfRes.status,
        errorText
      });
      return {
        status: 'ERROR',
        accountId: null,
        displayName: null,
        issueSummary: null,
        latencyMs: Date.now() - startedAt,
        errorCode: `JIRA_HTTP_${myselfRes.status}`,
        detail: `Jira /myself returned HTTP ${myselfRes.status}.`
      };
    }

    const myself = (await myselfRes.json()) as JiraMyselfResponse;
    let issueSummary: string | null = null;

    if (issueKey) {
      const issueRes = await api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`, {
          headers: { Accept: 'application/json' }
        });

      if (issueRes.ok) {
        const issueData = (await issueRes.json()) as JiraIssueResponse;
        issueSummary = issueData.fields?.summary ?? null;
      } else {
        logger.warn('jira_issue_probe_warning', {
          issueKey,
          status: issueRes.status
        });
      }
    }

    const latencyMs = Date.now() - startedAt;
    logger.info('jira_probe_succeeded', {
      issueKey,
      accountId: myself.accountId ?? null,
      latencyMs
    });

    return {
      status: 'OK',
      accountId: myself.accountId ?? null,
      displayName: myself.displayName ?? null,
      issueSummary,
      latencyMs,
      errorCode: null,
      detail: issueSummary
        ? `Authenticated as ${myself.displayName ?? 'user'} on ${issueKey}.`
        : `Authenticated as ${myself.displayName ?? 'user'}.`
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    logger.error('jira_probe_exception', { issueKey, error, latencyMs });
    return {
      status: 'ERROR',
      accountId: null,
      displayName: null,
      issueSummary: null,
      latencyMs,
      errorCode: 'JIRA_EXCEPTION',
      detail: error instanceof Error ? error.message : 'Unexpected Jira API error.'
    };
  }
}

async function probeForgeSql(issueKey: string | null): Promise<ForgeSqlProbeResult> {
  const startedAt = Date.now();
  try {
    await ensureMigrated();
    const result = await sql.prepare<{ ok: number }>('SELECT 1 AS ok').execute();
    const latencyMs = Date.now() - startedAt;
    const firstRow = result.rows[0];

    if (!firstRow || Number(firstRow.ok) !== 1) {
      logger.warn('forge_sql_unexpected_result', { issueKey, latencyMs });
      return {
        status: 'DEGRADED',
        latencyMs,
        errorCode: 'SQL_UNEXPECTED_RESULT',
        detail: 'Forge SQL responded without expected SELECT 1 row.'
      };
    }

    logger.info('forge_sql_probe_succeeded', { issueKey, latencyMs });
    return {
      status: 'OK',
      latencyMs,
      errorCode: null,
      detail: 'Forge SQL (TiDB/MySQL) responded to SELECT 1 health query.'
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    logger.error('forge_sql_probe_exception', { issueKey, error, latencyMs });
    return {
      status: 'ERROR',
      latencyMs,
      errorCode: 'SQL_EXCEPTION',
      detail: error instanceof Error ? error.message : 'Unexpected Forge SQL error.'
    };
  }
}

function deriveOverallStatus(
  jira: JiraProbeResult,
  twgStatus: Phase0DiagnosticResult['teamworkGraph']['status'],
  forgeSql: ForgeSqlProbeResult
): OverallPhase0Status {
  if (jira.status === 'ERROR' || forgeSql.status === 'ERROR') {
    return 'ERROR';
  }
  if (twgStatus !== 'GRAPH_ACTIVE' || forgeSql.status === 'DEGRADED') {
    return 'DEGRADED_FALLBACK';
  }
  return 'READY';
}

const resolver = new Resolver();

resolver.define<void, Phase0DiagnosticResult>('runPhase0Diagnostics', async ({ context }) => {
  const extension = context.extension as ForgeResolverExtension | undefined;
  const rawIssueKey = extension?.issue?.key ?? null;
  const parsedKey = rawIssueKey ? IssueKeySchema.safeParse(rawIssueKey) : null;
  const issueKey = parsedKey?.success ? parsedKey.data : null;

  const [jira, forgeSql] = await Promise.all([
    probeJira(issueKey),
    probeForgeSql(issueKey)
  ]);

  const teamworkGraph = await probeTeamworkGraph(jira.accountId, issueKey);
  const overallStatus = deriveOverallStatus(jira, teamworkGraph.status, forgeSql);

  logger.info('phase0_diagnostics_completed', {
    issueKey,
    overallStatus,
    jiraStatus: jira.status,
    twgStatus: teamworkGraph.status,
    sqlStatus: forgeSql.status
  });

  return {
    issueKey,
    checkedAt: new Date().toISOString(),
    overallStatus,
    jira,
    teamworkGraph,
    forgeSql
  };
});

function resolveResolverIssueKey(
  explicitIssueKey: string | undefined,
  contextExtension: unknown
): string | null {
  const extension = contextExtension as ForgeResolverExtension | undefined;
  const candidate = explicitIssueKey ?? extension?.issue?.key;
  if (!candidate) {
    return null;
  }
  const parsed = IssueKeySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function resolveResolverAccountId(accountId: unknown): string | null {
  return typeof accountId === 'string' && accountId.trim().length > 0
    ? accountId.trim()
    : null;
}

type ResolverResult<T> =
  | ({ ok: true } & T)
  | { ok: false; errorCode: string; error: string };

resolver.define<unknown, ResolverResult<{ issueKey: string; attachments: JiraAttachmentSummary[] }>>(
  'listIssueAttachments',
  async ({ payload, context }) => {
    const parsed = ListIssueAttachmentsInputSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }

    const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
    if (!issueKey) {
      return {
        ok: false,
        errorCode: 'MISSING_ISSUE_KEY',
        error: 'A valid Jira issueKey is required.'
      };
    }

    try {
      const attachments = await listIssueRfpAttachments(issueKey);
      return { ok: true, issueKey, attachments };
    } catch (error) {
      if (error instanceof RfpIngestionError) {
        return { ok: false, errorCode: error.code, error: error.message };
      }
      logger.error('resolver_list_attachments_failed', { issueKey, error });
      return {
        ok: false,
        errorCode: 'INTERNAL_ERROR',
        error: 'Failed to list attachments for this Jira issue.'
      };
    }
  }
);

resolver.define<unknown, ResolverResult<EnqueueRfpResult>>(
  'enqueueExistingAttachment',
  async ({ payload, context }) => {
    const parsed = EnqueueExistingAttachmentInputSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }

    const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
    const accountId = resolveResolverAccountId(context.accountId);
    if (!issueKey || !accountId) {
      return {
        ok: false,
        errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
        error: 'Valid Jira issueKey and authenticated user context are required.'
      };
    }

    try {
      const result = await enqueueExistingAttachment({
        issueKey,
        attachmentId: parsed.data.attachmentId,
        accountId,
        columnOverrides: parsed.data.columnOverrides
      });
      return { ok: true, ...result };
    } catch (error) {
      if (error instanceof RfpIngestionError) {
        return { ok: false, errorCode: error.code, error: error.message };
      }
      logger.error('resolver_enqueue_existing_failed', { issueKey, error });
      return {
        ok: false,
        errorCode: 'INTERNAL_ERROR',
        error: 'Failed to enqueue existing attachment for parsing.'
      };
    }
  }
);

resolver.define<unknown, ResolverResult<EnqueueRfpResult>>(
  'uploadAndEnqueueRfp',
  async ({ payload, context }) => {
    const parsed = UploadAndEnqueueRfpInputSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }

    const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
    const accountId = resolveResolverAccountId(context.accountId);
    if (!issueKey || !accountId) {
      return {
        ok: false,
        errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
        error: 'Valid Jira issueKey and authenticated user context are required.'
      };
    }

    try {
      const result = await uploadAndEnqueueRfp({
        issueKey,
        fileName: parsed.data.fileName,
        contentBase64: parsed.data.contentBase64,
        mimeType: parsed.data.mimeType,
        accountId,
        columnOverrides: parsed.data.columnOverrides
      });
      return { ok: true, ...result };
    } catch (error) {
      if (error instanceof RfpIngestionError) {
        return { ok: false, errorCode: error.code, error: error.message };
      }
      logger.error('resolver_upload_enqueue_failed', { issueKey, error });
      return {
        ok: false,
        errorCode: 'INTERNAL_ERROR',
        error: 'Failed to upload and enqueue RFP spreadsheet.'
      };
    }
  }
);

resolver.define<unknown, ResolverResult<{ run: RfpRunRecord }>>(
  'getRfpRunStatus',
  async ({ payload, context }) => {
    const parsed = GetRfpRunStatusInputSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }

    await ensureMigrated();
    const run = await rfpRepository.getRunById(parsed.data.runId);
    const contextIssueKey = resolveResolverIssueKey(undefined, context.extension);

    if (!run || (contextIssueKey && run.issue_key !== contextIssueKey)) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        error: `RFP run ${parsed.data.runId} was not found.`
      };
    }

    return { ok: true, run };
  }
);

function resolveResolverCloudId(contextObj: unknown): string | null {
  if (!contextObj || typeof contextObj !== 'object' || !('cloudId' in contextObj)) {
    return null;
  }
  const raw = (contextObj as { cloudId?: unknown }).cloudId;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

resolver.define('getDealDeskWorkspace', async ({ payload, context }) => {
  const parsed = GetDealDeskWorkspaceInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  if (!issueKey) {
    return {
      ok: false,
      errorCode: 'MISSING_ISSUE_KEY',
      error: 'A valid Jira issueKey is required.'
    };
  }
  return getDealDeskWorkspace({ issueKey, runId: parsed.data.runId });
});

resolver.define('updateDraftRow', async ({ payload, context }) => {
  const parsed = UpdateDraftRowInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return updateDraftRowHuman({
    issueKey,
    questionId: parsed.data.questionId,
    expectedVersion: parsed.data.expectedVersion,
    draftAnswer: parsed.data.draftAnswer,
    accountId
  });
});

resolver.define('approveRow', async ({ payload, context }) => {
  const parsed = ApproveRowInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return approveRowHuman({
    issueKey,
    questionId: parsed.data.questionId,
    expectedVersion: parsed.data.expectedVersion,
    draftAnswer: parsed.data.draftAnswer,
    note: parsed.data.note,
    accountId
  });
});

resolver.define('bulkApproveRows', async ({ payload, context }) => {
  const parsed = BulkApproveRowsInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return bulkApproveRowsHuman({
    issueKey,
    runId: parsed.data.runId,
    items: parsed.data.items,
    note: parsed.data.note,
    accountId
  });
});

resolver.define('escalateRowManual', async ({ payload, context }) => {
  const parsed = EscalateRowManualInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return escalateRowManualHuman({
    issueKey,
    questionId: parsed.data.questionId,
    reason: parsed.data.reason,
    accountId,
    cloudId: resolveResolverCloudId(context)
  });
});

resolver.define('resyncLoomAnswer', async ({ payload, context }) => {
  const parsed = ResyncLoomAnswerInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return resyncLoomAnswer({
    issueKey,
    questionId: parsed.data.questionId,
    accountId,
    cloudId: resolveResolverCloudId(context)
  });
});

resolver.define('runDeterministicScan', async ({ payload, context }) => {
  const parsed = RunDeterministicScanInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return runDeterministicFallbackScan({
    issueKey,
    runId: parsed.data.runId,
    projectKey: parsed.data.projectKey,
    maxRows: parsed.data.maxRows,
    accountId,
    cloudId: resolveResolverCloudId(context)
  });
});

resolver.define('exportApprovedSpreadsheet', async ({ payload, context }) => {
  const parsed = ExportApprovedSpreadsheetInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  return exportApprovedSpreadsheet({
    issueKey,
    runId: parsed.data.runId,
    forceIncludeUnapproved: parsed.data.forceIncludeUnapproved,
    accountId
  });
});

resolver.define('getAuditTrail', async ({ payload, context }) => {
  const parsed = GetAuditTrailInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  if (!issueKey) {
    return {
      ok: false,
      errorCode: 'MISSING_ISSUE_KEY',
      error: 'A valid Jira issueKey is required.'
    };
  }
  return getAuditTrail({
    issueKey,
    runId: parsed.data.runId,
    limit: parsed.data.limit,
    offset: parsed.data.offset
  });
});

// UI-only demo seeder resolver (never exposed as a Rovo action or MCP tool)
resolver.define('seedDemoScenario', async ({ payload, context }) => {
  const parsed = SeedDemoScenarioInputSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const issueKey = resolveResolverIssueKey(parsed.data.issueKey, context.extension);
  const accountId = resolveResolverAccountId(context.accountId);
  if (!issueKey || !accountId) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED_OR_MISSING_CONTEXT',
      error: 'Valid Jira issueKey and authenticated user context are required.'
    };
  }
  try {
    return await seedDemoScenario({ issueKey, accountId });
  } catch (error) {
    logger.error('resolver_seed_demo_scenario_failed', { issueKey, error });
    return {
      ok: false,
      errorCode: 'INTERNAL_ERROR',
      error: 'Failed to load sample Deal Desk scenario.'
    };
  }
});

export const panelResolverHandler = resolver.getDefinitions();

export async function healthCheckActionHandler(payload: unknown): Promise<{
  ok: boolean;
  error?: string;
  diagnostics?: {
    issueKey: string;
    jiraStatus: string;
    teamworkGraphStatus: string;
    teamCount: number;
    detail: string;
  };
}> {
  const parsed = HealthCheckInputSchema.safeParse(payload);
  if (!parsed.success) {
    logger.warn('action_health_check_invalid_input', {
      issues: parsed.error.issues.map((issue) => issue.message).join('; ')
    });
    return {
      ok: false,
      error: 'Invalid input: expected a valid Jira issueKey (e.g., DEAL-1).'
    };
  }

  const { issueKey } = parsed.data;
  const jira = await probeJira(issueKey);
  const teamworkGraph = await probeTeamworkGraph(jira.accountId, issueKey);

  return {
    ok: jira.status === 'OK',
    diagnostics: {
      issueKey,
      jiraStatus: jira.status,
      teamworkGraphStatus: teamworkGraph.status,
      teamCount: teamworkGraph.teamCount,
      detail: `${jira.detail} | ${teamworkGraph.detail}`
    }
  };
}

export async function lifecycleMigrationTriggerHandler(event: unknown): Promise<{
  mode: 'queued' | 'inline_fallback';
  jobId?: string;
  applied?: string[];
}> {
  return handleLifecycleMigrationTrigger(event);
}

export async function schemaMigrationConsumerHandler(
  event: AsyncEvent<SchemaMigrationEventBody>
): Promise<void | InvocationError> {
  return handleSchemaMigrationConsumer(event);
}

export async function parseRfpConsumerHandler(
  event: AsyncEvent<ParseRfpEventBody>
): Promise<void | InvocationError> {
  return handleParseRfpConsumer(event);
}

export async function getRfpBatchActionHandler(
  payload: unknown,
  context?: unknown
) {
  return handleGetRfpBatch(payload, context);
}

export async function retrieveGroundedContextActionHandler(
  payload: unknown,
  context?: unknown
) {
  return handleRetrieveGroundedContext(payload, context);
}

export async function saveRfpDraftActionHandler(
  payload: unknown,
  context?: unknown
) {
  return handleSaveRfpDraft(payload, context);
}

export async function escalateQuestionToSmeActionHandler(
  payload: unknown,
  context?: unknown
) {
  return handleEscalateQuestionToSme(payload, context);
}

export async function checkDealCommitmentsActionHandler(
  payload: unknown,
  context?: unknown
) {
  return handleCheckDealCommitments(payload, context);
}
