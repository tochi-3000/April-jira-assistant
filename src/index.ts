import api, { route } from '@forge/api';
import { AsyncEvent, InvocationError } from '@forge/events';
import Resolver from '@forge/resolver';
import sql from '@forge/sql';
import { logger } from './config/logger';
import {
  handleLifecycleMigrationTrigger,
  handleSchemaMigrationConsumer,
  SchemaMigrationEventBody
} from './consumers/schemaMigrationConsumer';
import { ensureMigrated } from './db/migrations';
import {
  ForgeSqlProbeResult,
  HealthCheckInputSchema,
  IssueKeySchema,
  JiraProbeResult,
  OverallPhase0Status,
  Phase0DiagnosticResult
} from './domain/schemas';
import { probeTeamworkGraph } from './providers/teamworkGraphProbe';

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
