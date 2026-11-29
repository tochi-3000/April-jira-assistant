import api, { APIResponse, RequestInit, route, Route } from '@forge/api';
import { logger } from '../config/logger';
import {
  CandidateSme,
  ConfluenceContextDoc,
  ContextBundle,
  ContextProvider,
  ContextQueryInput,
  dedupeByKey,
  extractSearchKeywords,
  formatTimestampedLoomUrl,
  LoomTranscriptMatch,
  RoadmapContextItem
} from './types';

export type TeamworkGraphRequestFn = (
  query: string,
  variables?: Record<string, unknown>
) => Promise<APIResponse>;

export type JiraUserRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export interface TeamworkGraphProviderDeps {
  requestTeamworkGraph?: TeamworkGraphRequestFn;
  requestJiraAsUser?: JiraUserRequestFn;
}

const VIEWER_TEAMS_QUERY = `
  query DealDeskViewerTeams($me: ID!) {
    atlassianUserInTeams(id: $me, first: 10) {
      edges {
        node {
          id
          displayName
        }
      }
    }
  }
`;

const JIRA_WORK_ITEM_TWG_QUERY = `
  query DealDeskJiraWorkItemContext($id: ID!) {
    jiraWorkItem(id: $id) {
      id
      key
      summary
      url
      dueDate
      status {
        name
      }
      assignee {
        accountId
        displayName
      }
      sprint {
        endDate
      }
      goals {
        edges {
          node {
            id
            name
            targetDate
          }
        }
      }
      documents {
        edges {
          node {
            id
            title
            url
            lastUpdated
            excerpt
            owner {
              displayName
            }
          }
        }
      }
      loomVideos {
        edges {
          node {
            id
            name
            url
            createdAt
          }
        }
      }
    }
  }
`;

const LOOM_TRANSCRIPT_TWG_QUERY = `
  query DealDeskLoomTranscript($id: ID!) {
    loomVideo(id: $id) {
      id
      name
      url
      createdAt
      transcript {
        transcriptLanguage
        phrases {
          speaker
          timestamp
          text
        }
      }
    }
  }
`;

interface GraphQlEnvelope<TData> {
  data?: TData | null;
  errors?: Array<{ message?: string }>;
}

interface ViewerTeamsData {
  atlassianUserInTeams?: {
    edges?: Array<{
      node?: {
        id?: string;
        displayName?: string;
      };
    }>;
  } | null;
}

interface JiraWorkItemData {
  jiraWorkItem?: {
    id?: string;
    key?: string;
    summary?: string;
    url?: string;
    dueDate?: string | null;
    status?: { name?: string };
    assignee?: { accountId?: string; displayName?: string } | null;
    sprint?: { endDate?: string | null } | null;
    goals?: {
      edges?: Array<{
        node?: { id?: string; name?: string; targetDate?: string | null };
      }>;
    } | null;
    documents?: {
      edges?: Array<{
        node?: {
          id?: string;
          title?: string;
          url?: string;
          lastUpdated?: string | null;
          excerpt?: string | null;
          owner?: { displayName?: string } | null;
        };
      }>;
    } | null;
    loomVideos?: {
      edges?: Array<{
        node?: { id?: string; name?: string; url?: string; createdAt?: string | null };
      }>;
    } | null;
  } | null;
}

interface LoomVideoData {
  loomVideo?: {
    id?: string;
    name?: string;
    url?: string;
    createdAt?: string | null;
    transcript?: {
      transcriptLanguage?: string;
      phrases?: Array<{
        speaker?: string | null;
        timestamp?: number | null;
        text?: string | null;
      }>;
    } | null;
  } | null;
}

interface RawJiraIssueMeta {
  id?: string;
  self?: string;
  fields?: {
    summary?: string;
    description?: unknown;
    issuelinks?: Array<{
      inwardIssue?: { id?: string; key?: string };
      outwardIssue?: { id?: string; key?: string };
    }>;
  };
}

interface RawJiraMyself {
  accountId?: string;
}

interface RawTenantInfo {
  cloudId?: string;
}

const LOOM_URL_ID_RE = /loom\.com\/share\/([a-zA-Z0-9]{16,64})/gi;

function extractLoomIdsFromText(text: string): string[] {
  const ids = new Set<string>();
  let match: RegExpExecArray | null;
  const regex = new RegExp(LOOM_URL_ID_RE.source, 'gi');
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) {
      ids.add(match[1]);
    }
  }
  return [...ids];
}

function defaultRequestTeamworkGraph(): TeamworkGraphRequestFn {
  return (query, variables) => api.asUser().requestTeamworkGraph(query, variables);
}

function defaultRequestJiraAsUser(): JiraUserRequestFn {
  return (url, init) => api.asUser().requestJira(url, init);
}

/**
 * Primary Teamwork Graph context provider running strictly under `api.asUser()`.
 * Uses curated GraphQL queries (no raw Cypher) and detects silent-omission
 * empty responses caused by missing `read:graph:*` scopes.
 */
export class TeamworkGraphProvider implements ContextProvider {
  private readonly requestTwg: TeamworkGraphRequestFn;
  private readonly requestJira: JiraUserRequestFn;

  constructor(deps?: TeamworkGraphProviderDeps) {
    this.requestTwg = deps?.requestTeamworkGraph ?? defaultRequestTeamworkGraph();
    this.requestJira = deps?.requestJiraAsUser ?? defaultRequestJiraAsUser();
  }

  private async runGraphQuery<TData>(
    query: string,
    variables: Record<string, unknown>,
    warnings: string[]
  ): Promise<{ ok: boolean; data: TData | null }> {
    try {
      const response = await this.requestTwg(query, variables);
      if (!response.ok) {
        warnings.push(`TWG HTTP ${response.status}`);
        return { ok: false, data: null };
      }

      const envelope = (await response.json()) as GraphQlEnvelope<TData>;
      if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
        const msg = envelope.errors[0]?.message ?? 'GraphQL error';
        warnings.push(`TWG GraphQL: ${msg}`);
        return { ok: false, data: envelope.data ?? null };
      }

      return { ok: true, data: envelope.data ?? null };
    } catch (error) {
      warnings.push(
        error instanceof Error ? `TWG exception: ${error.message}` : 'TWG exception'
      );
      return { ok: false, data: null };
    }
  }

  async getContext(input: ContextQueryInput): Promise<ContextBundle> {
    const startedAt = Date.now();
    const keywords = extractSearchKeywords(input.questionText, input.category);
    const maxPerSource = Math.min(10, Math.max(1, input.maxResultsPerSource ?? 5));
    const warnings: string[] = [];

    const confluenceDocs: ConfluenceContextDoc[] = [];
    const loomTranscripts: LoomTranscriptMatch[] = [];
    const roadmapItems: RoadmapContextItem[] = [];
    const candidateSmes: CandidateSme[] = [];

    let hadTwgFailure = false;
    let sawNullRootField = false;

    const candidateLoomIds = new Set<string>(input.loomVideoIds ?? []);
    let viewerAccountId: string | null = null;
    let cloudId: string | null = null;
    const jiraIssueIds = new Set<string>();

    // Step 1: Resolve viewer accountId, tenant cloudId, and issue/linked IDs under api.asUser()
    const [myselfRes, issueRes, tenantRes] = await Promise.allSettled([
      this.requestJira(route`/rest/api/3/myself`, {
        headers: { Accept: 'application/json' }
      }),
      this.requestJira(
        route`/rest/api/3/issue/${input.issueKey}?fields=summary,description,issuelinks`,
        { headers: { Accept: 'application/json' } }
      ),
      this.requestJira(route`/_edge/tenant_info`, {
        headers: { Accept: 'application/json' }
      })
    ]);

    if (myselfRes.status === 'fulfilled' && myselfRes.value.ok) {
      const myself = (await myselfRes.value.json()) as RawJiraMyself;
      viewerAccountId = myself.accountId ?? null;
    }

    if (tenantRes.status === 'fulfilled' && tenantRes.value.ok) {
      const tenant = (await tenantRes.value.json()) as RawTenantInfo;
      cloudId = tenant.cloudId ?? null;
    }

    if (issueRes.status === 'fulfilled' && issueRes.value.ok) {
      const issueMeta = (await issueRes.value.json()) as RawJiraIssueMeta;
      if (issueMeta.id) {
        jiraIssueIds.add(String(issueMeta.id));
      }
      for (const link of issueMeta.fields?.issuelinks ?? []) {
        const linkedId = link.outwardIssue?.id ?? link.inwardIssue?.id;
        if (linkedId) {
          jiraIssueIds.add(String(linkedId));
        }
      }
      const descText = issueMeta.fields?.description
        ? JSON.stringify(issueMeta.fields.description)
        : '';
      for (const loomId of extractLoomIdsFromText(descText)) {
        candidateLoomIds.add(loomId);
      }
    }

    // Step 2: Viewer team edges (gives team ownership context + silent-omission probe)
    if (viewerAccountId) {
      const viewerRes = await this.runGraphQuery<ViewerTeamsData>(
        VIEWER_TEAMS_QUERY,
        { me: `ari:cloud:identity::user/${viewerAccountId}` },
        warnings
      );
      if (!viewerRes.ok) {
        hadTwgFailure = true;
      } else if (viewerRes.data?.atlassianUserInTeams === null) {
        sawNullRootField = true;
      } else {
        for (const edge of viewerRes.data?.atlassianUserInTeams?.edges ?? []) {
          const teamName = edge.node?.displayName;
          if (teamName && edge.node?.id) {
            candidateSmes.push({
              accountId: viewerAccountId,
              displayName: teamName,
              ownershipReason: `Atlassian Team edge (${teamName})`
            });
          }
        }
      }
    }

    // Step 3: Curated Jira Work Item traversal (goals, linked docs, sprints, Loom videos)
    const targetCloudId = cloudId ?? 'default';
    for (const issueId of [...jiraIssueIds].slice(0, maxPerSource)) {
      const workItemAri = `ari:cloud:jira:${targetCloudId}:issue/${issueId}`;
      const workRes = await this.runGraphQuery<JiraWorkItemData>(
        JIRA_WORK_ITEM_TWG_QUERY,
        { id: workItemAri },
        warnings
      );

      if (!workRes.ok) {
        hadTwgFailure = true;
        continue;
      }

      const item = workRes.data?.jiraWorkItem;
      if (item === null) {
        sawNullRootField = true;
        continue;
      }
      if (!item) {
        continue;
      }

      const firstGoalDate = item.goals?.edges?.[0]?.node?.targetDate ?? null;
      if (item.key && item.summary) {
        roadmapItems.push({
          ari: item.id ?? workItemAri,
          key: item.key,
          url: item.url ?? `/browse/${item.key}`,
          summary: item.summary,
          status: item.status?.name ?? 'Unknown',
          dueDate: item.dueDate ?? null,
          sprintEndDate: item.sprint?.endDate ?? null,
          goalTargetDate: firstGoalDate,
          assigneeAccountId: item.assignee?.accountId ?? null,
          assigneeDisplayName: item.assignee?.displayName ?? null
        });
      }

      if (item.assignee?.accountId && item.assignee.displayName) {
        candidateSmes.push({
          accountId: item.assignee.accountId,
          displayName: item.assignee.displayName,
          ownershipReason: `Teamwork Graph owner on ${item.key ?? input.issueKey}`
        });
      }

      for (const docEdge of item.documents?.edges ?? []) {
        const doc = docEdge.node;
        if (doc?.id && doc.title && doc.url) {
          confluenceDocs.push({
            ari: doc.id,
            url: doc.url,
            title: doc.title,
            excerpt: doc.excerpt ?? '',
            lastUpdatedAt: doc.lastUpdated ?? null,
            owner: doc.owner?.displayName ?? null
          });
        }
      }

      for (const loomEdge of item.loomVideos?.edges ?? []) {
        if (loomEdge.node?.id) {
          const rawId = loomEdge.node.id.split('/').pop() ?? loomEdge.node.id;
          candidateLoomIds.add(rawId);
        }
      }
    }

    // Step 4: Curated Loom Transcript traversal (speaker, timestamp, phrase)
    for (const videoId of [...candidateLoomIds].slice(0, maxPerSource)) {
      const loomRes = await this.runGraphQuery<LoomVideoData>(
        LOOM_TRANSCRIPT_TWG_QUERY,
        { id: videoId },
        warnings
      );

      if (!loomRes.ok) {
        hadTwgFailure = true;
        continue;
      }

      const video = loomRes.data?.loomVideo;
      if (video === null) {
        sawNullRootField = true;
        continue;
      }
      if (!video?.url || !video.name) {
        continue;
      }

      const phrases = video.transcript?.phrases ?? [];
      const matchingPhrases = phrases.filter((phrase) => {
        const text = (phrase.text ?? '').toLowerCase();
        if (!text) return false;
        if (keywords.length === 0) return true;
        return keywords.some((kw) => text.includes(kw.toLowerCase()));
      });

      const selectedPhrases =
        matchingPhrases.length > 0 ? matchingPhrases.slice(0, 3) : [];

      for (const phrase of selectedPhrases) {
        const ts =
          typeof phrase.timestamp === 'number' && Number.isFinite(phrase.timestamp)
            ? Math.max(0, Math.floor(phrase.timestamp))
            : 0;
        const videoAri = video.id ?? `ari:cloud:loom::video/${videoId}`;
        loomTranscripts.push({
          videoAri,
          url: video.url,
          timestampedUrl: formatTimestampedLoomUrl(video.url, ts),
          title: video.name,
          speakerName: phrase.speaker ?? null,
          timestampSec: ts,
          phraseValue: phrase.text ?? '',
          recordedAt: video.createdAt ?? null
        });
      }
    }

    const uniqueDocs = dedupeByKey(confluenceDocs, (d) => d.ari || d.url);
    const uniqueLoom = dedupeByKey(
      loomTranscripts,
      (m) => `${m.videoAri}:${m.timestampSec}`
    );
    const uniqueRoadmap = dedupeByKey(roadmapItems, (r) => r.key);
    const uniqueSmes = dedupeByKey(
      candidateSmes,
      (s) => `${s.accountId}:${s.ownershipReason}`
    );

    const totalEvidenceNodes =
      uniqueDocs.length + uniqueRoadmap.length + uniqueLoom.length;

    const silentOmissionDetected =
      hadTwgFailure || sawNullRootField || totalEvidenceNodes === 0;

    if (silentOmissionDetected) {
      logger.warn('twg_silent_omission_detected', {
        issueKey: input.issueKey,
        hadTwgFailure,
        sawNullRootField,
        totalEvidenceNodes,
        warnings: warnings.slice(0, 5)
      });
    }

    const providerHealth = silentOmissionDetected
      ? 'FALLBACK_MODE'
      : uniqueDocs.length === 0 || uniqueRoadmap.length === 0
        ? 'GRAPH_PARTIAL'
        : 'GRAPH_ACTIVE';

    return {
      issueKey: input.issueKey,
      keywords,
      confluenceDocs: uniqueDocs.slice(0, maxPerSource),
      loomTranscripts: uniqueLoom.slice(0, maxPerSource),
      roadmapItems: uniqueRoadmap.slice(0, maxPerSource),
      candidateSmes: uniqueSmes,
      providerHealth,
      diagnostics: {
        twgAttempted: true,
        twgSilentOmissionDetected: silentOmissionDetected,
        fallbackUsed: false,
        latencyMs: Date.now() - startedAt,
        warnings
      }
    };
  }
}
