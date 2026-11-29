import api from '@forge/api';
import { logger } from '../config/logger';
import { TeamworkGraphProbeResult } from '../domain/schemas';

interface TeamworkGraphViewerResponse {
  data?: {
    atlassianUserInTeams?: {
      edges?: Array<{
        node?: {
          id?: string;
          displayName?: string;
        };
      }>;
    };
  };
  errors?: Array<{
    message?: string;
    extensions?: {
      classification?: string;
    };
  }>;
}

const OPERATION_NAME = 'dealdesk_phase0ViewerTeamsProbe';

const VIEWER_TEAMS_QUERY = `
  query ${OPERATION_NAME}($userId: ID!) {
    atlassianUserInTeams(userId: $userId, first: 5) {
      edges {
        node {
          ... on AtlassianTeam {
            id
            displayName
          }
        }
      }
    }
  }
`;

/**
 * Probes the Teamwork Graph GraphQL API strictly under `api.asUser()`.
 * Detects both explicit HTTP/GraphQL failures and silent-omission empty responses
 * caused by missing `read:graph:*` scopes.
 */
export async function probeTeamworkGraph(
  accountId: string | null,
  issueKey: string | null
): Promise<TeamworkGraphProbeResult> {
  const startedAt = Date.now();

  if (!accountId) {
    return {
      status: 'UNAVAILABLE',
      teamCount: 0,
      latencyMs: Date.now() - startedAt,
      errorCode: 'MISSING_ACCOUNT_ID',
      detail: 'Cannot probe Teamwork Graph without an authenticated Jira user accountId.'
    };
  }

  try {
    const userClient = api.asUser();
    const userAri = `ari:cloud:identity::user/${accountId}`;
    const response = await userClient.requestTeamworkGraph(
      VIEWER_TEAMS_QUERY,
      { userId: userAri },
      OPERATION_NAME
    );
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const bodyText = await response.text();
      logger.warn('twg_probe_http_error', {
        issueKey,
        status: response.status,
        bodyText
      });
      return {
        status: 'UNAVAILABLE',
        teamCount: 0,
        latencyMs,
        errorCode: `TWG_HTTP_${response.status}`,
        detail: `Teamwork Graph returned HTTP ${response.status}. Falling back to Jira/Confluence REST.`
      };
    }

    const payload = (await response.json()) as TeamworkGraphViewerResponse;

    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const firstError = payload.errors[0];
      logger.warn('twg_probe_graphql_errors', {
        issueKey,
        errorCount: payload.errors.length,
        firstMessage: firstError?.message ?? 'Unknown GraphQL error'
      });
      return {
        status: 'UNAVAILABLE',
        teamCount: 0,
        latencyMs,
        errorCode: firstError?.extensions?.classification ?? 'TWG_GRAPHQL_ERROR',
        detail: firstError?.message ?? 'Teamwork Graph returned GraphQL errors.'
      };
    }

    const edges = payload.data?.atlassianUserInTeams?.edges;
    if (!Array.isArray(edges)) {
      logger.warn('twg_probe_unexpected_shape', { issueKey });
      return {
        status: 'GRAPH_EMPTY_OR_SCOPES_MISSING',
        teamCount: 0,
        latencyMs,
        errorCode: 'TWG_NULL_FIELD',
        detail:
          'Teamwork Graph returned null for atlassianUserInTeams (possible missing read:graph scopes or preview restriction).'
      };
    }

    logger.info('twg_probe_succeeded', {
      issueKey,
      teamCount: edges.length,
      latencyMs
    });

    return {
      status: 'GRAPH_ACTIVE',
      teamCount: edges.length,
      latencyMs,
      errorCode: null,
      detail:
        edges.length > 0
          ? `Teamwork Graph active (${edges.length} team edges visible for current user).`
          : 'Teamwork Graph responded cleanly (0 team edges for current user; verify user belongs to an Atlassian Team).'
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    logger.error('twg_probe_exception', { issueKey, error, latencyMs });
    return {
      status: 'UNAVAILABLE',
      teamCount: 0,
      latencyMs,
      errorCode: 'TWG_EXCEPTION',
      detail: error instanceof Error ? error.message : 'Unexpected Teamwork Graph failure.'
    };
  }
}
