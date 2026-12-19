import api, { APIResponse, RequestInit, route, Route } from '@forge/api';
import { logger } from '../config/logger';
import { extractRequestedDate } from '../domain/dateExtractor';
import {
  CandidateSme,
  ConfluenceContextDoc,
  ContextBundle,
  ContextProvider,
  ContextQueryInput,
  dedupeByKey,
  extractAccountIdFromUserAri,
  extractSearchKeywords,
  formatTimestampedLoomUrl,
  LoomTranscriptMatch,
  mergeConfluenceDocs,
  RoadmapContextItem
} from './types';

export type TeamworkGraphRequestFn = (
  query: string,
  variables?: Record<string, unknown>,
  operationName?: string
) => Promise<APIResponse>;

export type JiraUserRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export interface TeamworkGraphProviderDeps {
  requestTeamworkGraph?: TeamworkGraphRequestFn;
  requestJiraAsUser?: JiraUserRequestFn;
}

export const OP_OBJECTS_BY_ARIS = 'dealdesk_objectsByAris';
export const OP_WORK_ITEM_HIERARCHY = 'dealdesk_jiraWorkItemHierarchy';
export const OP_WORK_ITEM_GOALS = 'dealdesk_jiraWorkItemGoals';
export const OP_USER_CONTENT = 'dealdesk_userContent';
export const OP_USER_LOOM_VIDEOS = 'dealdesk_userCreatedLoomVideos';
export const OP_CONFLUENCE_PAGE_OWNERS = 'dealdesk_confluencePageOwners';

export const OBJECTS_BY_ARIS_QUERY = `
  query ${OP_OBJECTS_BY_ARIS}($ids: [ID!]!) {
    objects(ids: $ids) {
      id
      data {
        __typename
        ... on JiraWorkItem {
          id
          key
          summary
          description
          webUrl
          dueAt
          status {
            name
          }
          assignee {
            id
            name
          }
        }
        ... on ConfluencePage {
          id
          title
          webUrl
          lastUpdatedAt
          owner {
            id
            name
          }
          lastEditor {
            id
            name
          }
        }
        ... on LoomVideo {
          id
          loomName: name
          loomUrl: url
          createdAt
          owner {
            id
            name
          }
          transcript {
            phrases {
              speakerName
              ts
              value
            }
          }
        }
        ... on AtlassianGoal {
          id
          goalName: name
          key
          goalUrl: url
          dueDateStartedAt
          dueDateEndedAt
          owner {
            id
            name
          }
        }
      }
    }
  }
`;

const WORK_ITEM_HIERARCHY_QUERY = `
  query ${OP_WORK_ITEM_HIERARCHY}($id: ID!) {
    jiraWorkItemHierarchy(id: $id, first: 15) {
      edges {
        node {
          ... on JiraWorkItem {
            id
            key
            summary
            webUrl
            dueAt
            status {
              name
            }
            assignee {
              id
              name
            }
          }
        }
      }
    }
  }
`;

const WORK_ITEM_GOALS_QUERY = `
  query ${OP_WORK_ITEM_GOALS}($id: ID!) {
    jiraWorkItemGoals(id: $id, first: 10) {
      edges {
        node {
          ... on AtlassianGoal {
            id
            name
            key
            url
            dueDateStartedAt
            dueDateEndedAt
            owner {
              id
              name
            }
          }
        }
      }
    }
  }
`;

const USER_CONTENT_QUERY = `
  query ${OP_USER_CONTENT}($userId: ID!) {
    atlassianUserContent(userId: $userId, since: "P180D", first: 25) {
      edges {
        node {
          ... on ConfluencePage {
            id
            title
            webUrl
            lastUpdatedAt
            owner {
              id
              name
            }
            lastEditor {
              id
              name
            }
          }
          ... on JiraWorkItem {
            id
            key
            summary
            webUrl
            dueAt
            status {
              name
            }
            assignee {
              id
              name
            }
          }
        }
      }
    }
  }
`;

const USER_LOOM_VIDEOS_QUERY = `
  query ${OP_USER_LOOM_VIDEOS}($userId: ID!) {
    atlassianUserCreatedLoomVideos(userId: $userId, first: 15) {
      edges {
        node {
          ... on LoomVideo {
            id
            name
            url
            createdAt
            owner {
              id
              name
            }
            transcript {
              phrases {
                speakerName
                ts
                value
              }
            }
          }
        }
      }
    }
  }
`;

const CONFLUENCE_PAGE_OWNERS_QUERY = `
  query ${OP_CONFLUENCE_PAGE_OWNERS}($id: ID!) {
    confluencePageOwners(id: $id, first: 5) {
      edges {
        node {
          ... on User {
            id
            name
          }
        }
      }
    }
  }
`;

interface GraphQlEnvelope<TData> {
  data?: TData | null;
  errors?: Array<{ message?: string }>;
}

interface GraphUserNode {
  id?: string | null;
  name?: string | null;
}

interface GraphJiraWorkItemNode {
  __typename?: string;
  id?: string;
  key?: string | null;
  summary?: string | null;
  description?: string | null;
  webUrl?: string | null;
  dueAt?: string | null;
  status?: { name?: string | null } | null;
  assignee?: GraphUserNode | null;
}

interface GraphConfluencePageNode {
  __typename?: string;
  id?: string;
  title?: string | null;
  webUrl?: string | null;
  lastUpdatedAt?: string | null;
  owner?: GraphUserNode | null;
  lastEditor?: GraphUserNode | null;
}

interface GraphLoomPhrase {
  speakerName?: string | null;
  ts?: number | null;
  value?: string | null;
}

interface GraphLoomVideoNode {
  __typename?: string;
  id?: string;
  loomName?: string | null;
  name?: string | null;
  loomUrl?: string | null;
  url?: string | null;
  createdAt?: string | null;
  owner?: GraphUserNode | null;
  transcript?: {
    phrases?: GraphLoomPhrase[] | null;
  } | null;
}

interface GraphAtlassianGoalNode {
  __typename?: string;
  id?: string;
  goalName?: string | null;
  name?: string | null;
  key?: string | null;
  goalUrl?: string | null;
  url?: string | null;
  dueDateStartedAt?: string | null;
  dueDateEndedAt?: string | null;
  owner?: GraphUserNode | null;
}

type GraphObjectUnion =
  | GraphJiraWorkItemNode
  | GraphConfluencePageNode
  | GraphLoomVideoNode
  | GraphAtlassianGoalNode;

interface ObjectsByArisData {
  objects?: Array<{
    id?: string;
    data?: GraphObjectUnion | null;
  } | null> | null;
}

interface WorkItemHierarchyData {
  jiraWorkItemHierarchy?: {
    edges?: Array<{ node?: GraphJiraWorkItemNode | null } | null> | null;
  } | null;
}

interface WorkItemGoalsData {
  jiraWorkItemGoals?: {
    edges?: Array<{ node?: GraphAtlassianGoalNode | null } | null> | null;
  } | null;
}

interface UserContentData {
  atlassianUserContent?: {
    edges?: Array<{
      node?: (GraphConfluencePageNode | GraphJiraWorkItemNode) | null;
    } | null> | null;
  } | null;
}

interface UserLoomVideosData {
  atlassianUserCreatedLoomVideos?: {
    edges?: Array<{ node?: GraphLoomVideoNode | null } | null> | null;
  } | null;
}

interface ConfluencePageOwnersData {
  confluencePageOwners?: {
    edges?: Array<{ node?: GraphUserNode | null } | null> | null;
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
const CONFLUENCE_PAGE_URL_ID_RE = /\/pages\/(\d+)/gi;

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

function extractConfluencePageIdsFromText(text: string): string[] {
  const ids = new Set<string>();
  let match: RegExpExecArray | null;
  const regex = new RegExp(CONFLUENCE_PAGE_URL_ID_RE.source, 'gi');
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) {
      ids.add(match[1]);
    }
  }
  return [...ids];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GENERIC_KEYWORD_STOPWORDS = new Set(['all']);

function matchesAnyKeyword(text: string, keywords: string[]): boolean {
  if (keywords.length === 0) {
    return true;
  }
  const haystack = text;
  return keywords.some((kw) => {
    const trimmed = kw.trim();
    if (trimmed.length < 2 || GENERIC_KEYWORD_STOPWORDS.has(trimmed.toLowerCase())) {
      return false;
    }
    const pattern = new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, 'i');
    return pattern.test(haystack);
  });
}

function computeLatestIsoDate(dates: Array<string | null | undefined>): string | null {
  const normalized = dates
    .map((raw) => extractRequestedDate(raw))
    .filter((d): d is string => d !== null);

  if (normalized.length === 0) {
    return null;
  }
  normalized.sort();
  return normalized[normalized.length - 1] ?? null;
}

function toLoomAri(rawIdOrAri: string): string {
  const trimmed = rawIdOrAri.trim();
  if (trimmed.startsWith('ari:')) {
    return trimmed;
  }
  return `ari:cloud:loom::video/${trimmed}`;
}

function defaultRequestTeamworkGraph(): TeamworkGraphRequestFn {
  return (query, variables, operationName) =>
    api.asUser().requestTeamworkGraph(query, variables, operationName);
}

function defaultRequestJiraAsUser(): JiraUserRequestFn {
  return (url, init) => api.asUser().requestJira(url, init);
}

/**
 * Primary Teamwork Graph context provider running strictly under `api.asUser()`.
 * Uses verified curated GraphQL queries (`objects`, `jiraWorkItemHierarchy`,
 * `jiraWorkItemGoals`, `atlassianUserContent`, `atlassianUserCreatedLoomVideos`,
 * `confluencePageOwners`) with `[company]_[operation]` operation names.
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
    operationName: string,
    warnings: string[]
  ): Promise<{ ok: boolean; data: TData | null }> {
    try {
      const response = await this.requestTwg(query, variables, operationName);
      if (!response.ok) {
        warnings.push(`TWG HTTP ${response.status} (${operationName})`);
        return { ok: false, data: null };
      }

      const envelope = (await response.json()) as GraphQlEnvelope<TData>;
      if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
        const msg = envelope.errors[0]?.message ?? 'GraphQL error';
        warnings.push(`TWG GraphQL (${operationName}): ${msg}`);
        return { ok: false, data: envelope.data ?? null };
      }

      return { ok: true, data: envelope.data ?? null };
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `TWG exception (${operationName}): ${error.message}`
          : `TWG exception (${operationName})`
      );
      return { ok: false, data: null };
    }
  }

  private pushSmeFromUser(
    candidateSmes: CandidateSme[],
    user: GraphUserNode | null | undefined,
    ownershipReason: string
  ): void {
    const accountId = extractAccountIdFromUserAri(user?.id);
    const displayName = user?.name?.trim();
    if (accountId && displayName) {
      candidateSmes.push({
        accountId,
        displayName,
        ownershipReason
      });
    }
  }

  private collectLoomVideoMatches(
    video: GraphLoomVideoNode,
    keywords: string[],
    loomTranscripts: LoomTranscriptMatch[],
    candidateSmes: CandidateSme[]
  ): void {
    const videoName = video.loomName ?? video.name;
    const videoUrl = video.loomUrl ?? video.url;
    if (!videoUrl || !videoName) {
      return;
    }

    this.pushSmeFromUser(
      candidateSmes,
      video.owner,
      `Loom video owner (${videoName})`
    );

    const phrases = video.transcript?.phrases ?? [];
    const matchingPhrases = phrases.filter((phrase) => {
      const text = (phrase.value ?? '').trim();
      if (!text) {
        return false;
      }
      return matchesAnyKeyword(text, keywords);
    });

    for (const phrase of matchingPhrases.slice(0, 3)) {
      const ts =
        typeof phrase.ts === 'number' && Number.isFinite(phrase.ts)
          ? Math.max(0, Math.floor(phrase.ts))
          : 0;
      const videoAri = video.id ?? toLoomAri(videoUrl);
      loomTranscripts.push({
        videoAri,
        url: videoUrl,
        timestampedUrl: formatTimestampedLoomUrl(videoUrl, ts),
        title: videoName,
        speakerName: phrase.speakerName ?? null,
        timestampSec: ts,
        phraseValue: phrase.value ?? '',
        recordedAt: video.createdAt ?? null
      });
    }
  }

  private collectConfluencePage(
    page: GraphConfluencePageNode,
    confluenceDocs: ConfluenceContextDoc[],
    candidateSmes: CandidateSme[]
  ): void {
    if (!page.id || !page.title || !page.webUrl) {
      return;
    }

    const ownerName = page.owner?.name?.trim() || page.lastEditor?.name?.trim() || null;
    confluenceDocs.push({
      ari: page.id,
      url: page.webUrl,
      title: page.title,
      excerpt: '',
      lastUpdatedAt: page.lastUpdatedAt ?? null,
      owner: ownerName
    });

    this.pushSmeFromUser(
      candidateSmes,
      page.owner,
      `Confluence page owner (${page.title})`
    );
    if (!page.owner?.id) {
      this.pushSmeFromUser(
        candidateSmes,
        page.lastEditor,
        `Confluence last editor (${page.title})`
      );
    }
  }

  private collectJiraWorkItem(
    item: GraphJiraWorkItemNode,
    goalTargetDate: string | null,
    roadmapItems: RoadmapContextItem[],
    candidateSmes: CandidateSme[],
    fallbackIssueKey: string
  ): void {
    if (!item.key || !item.summary) {
      return;
    }
    if (item.key.trim().toUpperCase() === fallbackIssueKey.trim().toUpperCase()) {
      return;
    }

    const assigneeAccountId = extractAccountIdFromUserAri(item.assignee?.id);
    const assigneeDisplayName = item.assignee?.name?.trim() || null;

    roadmapItems.push({
      ari: item.id ?? `ari:cloud:jira::issue/${item.key}`,
      key: item.key,
      url: item.webUrl ?? `/browse/${item.key}`,
      summary: item.summary,
      status: item.status?.name ?? 'Unknown',
      dueDate: extractRequestedDate(item.dueAt ?? null),
      sprintEndDate: null,
      goalTargetDate,
      assigneeAccountId,
      assigneeDisplayName
    });

    this.pushSmeFromUser(
      candidateSmes,
      item.assignee,
      `Teamwork Graph assignee on ${item.key || fallbackIssueKey}`
    );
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

    let viewerAccountId: string | null = null;
    let cloudId: string | null = input.cloudId?.trim() || null;
    const jiraIssueIds = new Set<string>();
    const candidateLoomAris = new Set<string>(
      (input.loomVideoIds ?? []).map(toLoomAri)
    );
    const candidatePageAris = new Set<string>(input.confluencePageAris ?? []);

    // Step 1: Resolve viewer accountId, cloudId (preferring Forge context), and issue links
    const myselfPromise = this.requestJira(route`/rest/api/3/myself`, {
      headers: { Accept: 'application/json' }
    });
    const issuePromise = this.requestJira(
      route`/rest/api/3/issue/${input.issueKey}?fields=summary,description,issuelinks`,
      { headers: { Accept: 'application/json' } }
    );
    const tenantPromise = cloudId
      ? Promise.resolve(null)
      : this.requestJira(route`/_edge/tenant_info`, {
          headers: { Accept: 'application/json' }
        });

    const [myselfRes, issueRes, tenantRes] = await Promise.allSettled([
      myselfPromise,
      issuePromise,
      tenantPromise
    ]);

    if (myselfRes.status === 'fulfilled' && myselfRes.value.ok) {
      const myself = (await myselfRes.value.json()) as RawJiraMyself;
      viewerAccountId = myself.accountId ?? null;
    }

    if (!cloudId && tenantRes.status === 'fulfilled' && tenantRes.value?.ok) {
      const tenant = (await tenantRes.value.json()) as RawTenantInfo;
      cloudId = tenant.cloudId?.trim() || null;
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
        candidateLoomAris.add(toLoomAri(loomId));
      }
      if (cloudId) {
        for (const pageId of extractConfluencePageIdsFromText(descText)) {
          candidatePageAris.add(`ari:cloud:confluence:${cloudId}:page/${pageId}`);
        }
      }
    }

    // Step 2: Hydrate linked Jira work items, Confluence pages, and Loom videos via `objects(ids: ...)`
    const jiraWorkItemAris: string[] = [];
    if (cloudId) {
      for (const issueId of [...jiraIssueIds].slice(0, maxPerSource)) {
        jiraWorkItemAris.push(`ari:cloud:jira:${cloudId}:issue/${issueId}`);
      }
    } else if (jiraIssueIds.size > 0) {
      logger.warn('twg_missing_cloud_id_for_jira_aris', {
        issueKey: input.issueKey,
        issueCount: jiraIssueIds.size
      });
      warnings.push('Missing cloudId; skipped Jira ARI construction.');
    }

    const goalTargetByIssueAri = new Map<string, string>();
    const discoveredJiraItems: GraphJiraWorkItemNode[] = [];
    let twgRawNodesSeen = 0;

    if (jiraWorkItemAris.length > 0) {
      const primaryIssueAri = jiraWorkItemAris[0]!;
      const [hierarchyRes, goalsRes] = await Promise.all([
        this.runGraphQuery<WorkItemHierarchyData>(
          WORK_ITEM_HIERARCHY_QUERY,
          { id: primaryIssueAri },
          OP_WORK_ITEM_HIERARCHY,
          warnings
        ),
        this.runGraphQuery<WorkItemGoalsData>(
          WORK_ITEM_GOALS_QUERY,
          { id: primaryIssueAri },
          OP_WORK_ITEM_GOALS,
          warnings
        )
      ]);

      const goalDates: Array<string | null | undefined> = [];
      for (const edge of goalsRes.data?.jiraWorkItemGoals?.edges ?? []) {
        const goal = edge?.node;
        if (!goal) {
          continue;
        }
        twgRawNodesSeen += 1;
        goalDates.push(goal.dueDateEndedAt);
        this.pushSmeFromUser(
          candidateSmes,
          goal.owner,
          `Atlassian Goal owner (${goal.name ?? goal.key ?? 'Goal'})`
        );
      }
      const latestGoalDate = computeLatestIsoDate(goalDates);
      if (latestGoalDate) {
        goalTargetByIssueAri.set(primaryIssueAri, latestGoalDate);
      }

      for (const edge of hierarchyRes.data?.jiraWorkItemHierarchy?.edges ?? []) {
        const node = edge?.node;
        if (!node) {
          continue;
        }
        twgRawNodesSeen += 1;
        if (
          node.key &&
          node.key.trim().toUpperCase() !== input.issueKey.trim().toUpperCase() &&
          matchesAnyKeyword(`${node.summary ?? ''} ${node.description ?? ''}`, keywords)
        ) {
          discoveredJiraItems.push(node);
        }
      }
    }

    const objectIdsToHydrate = [
      ...jiraWorkItemAris,
      ...[...candidatePageAris].slice(0, maxPerSource),
      ...[...candidateLoomAris].slice(0, maxPerSource)
    ];
    const hydratedLoomAris = new Set(
      objectIdsToHydrate.filter((id) => id.includes(':loom:'))
    );
    const extraLoomAris: string[] = [];

    if (objectIdsToHydrate.length > 0) {
      const objectsRes = await this.runGraphQuery<ObjectsByArisData>(
        OBJECTS_BY_ARIS_QUERY,
        { ids: objectIdsToHydrate },
        OP_OBJECTS_BY_ARIS,
        warnings
      );

      for (const entry of objectsRes.data?.objects ?? []) {
        const node = entry?.data;
        if (!node) {
          continue;
        }
        twgRawNodesSeen += 1;
        const typename = node.__typename;
        if (typename === 'JiraWorkItem' || ('key' in node && 'summary' in node)) {
          const jiraNode = node as GraphJiraWorkItemNode;
          if (jiraNode.description) {
            for (const loomId of extractLoomIdsFromText(jiraNode.description)) {
              const loomAri = toLoomAri(loomId);
              if (!hydratedLoomAris.has(loomAri)) {
                hydratedLoomAris.add(loomAri);
                extraLoomAris.push(loomAri);
              }
            }
          }
          if (
            jiraNode.key &&
            jiraNode.key.trim().toUpperCase() !== input.issueKey.trim().toUpperCase() &&
            matchesAnyKeyword(
              `${jiraNode.summary ?? ''} ${jiraNode.description ?? ''}`,
              keywords
            )
          ) {
            discoveredJiraItems.push(jiraNode);
          }
        } else if (
          typename === 'ConfluencePage' ||
          ('webUrl' in node && 'title' in node)
        ) {
          const pageNode = node as GraphConfluencePageNode;
          if (matchesAnyKeyword(pageNode.title ?? '', keywords)) {
            this.collectConfluencePage(pageNode, confluenceDocs, candidateSmes);
          }
        } else if (typename === 'LoomVideo' || 'transcript' in node) {
          this.collectLoomVideoMatches(
            node as GraphLoomVideoNode,
            keywords,
            loomTranscripts,
            candidateSmes
          );
        } else if (typename === 'AtlassianGoal' || 'dueDateEndedAt' in node) {
          const goalNode = node as GraphAtlassianGoalNode;
          this.pushSmeFromUser(
            candidateSmes,
            goalNode.owner,
            `Atlassian Goal owner (${goalNode.goalName ?? goalNode.name ?? goalNode.key ?? 'Goal'})`
          );
        }
      }
    }

    if (extraLoomAris.length > 0) {
      const extraLoomRes = await this.runGraphQuery<ObjectsByArisData>(
        OBJECTS_BY_ARIS_QUERY,
        { ids: extraLoomAris.slice(0, maxPerSource) },
        OP_OBJECTS_BY_ARIS,
        warnings
      );
      for (const entry of extraLoomRes.data?.objects ?? []) {
        const node = entry?.data;
        if (node && (node.__typename === 'LoomVideo' || 'transcript' in node)) {
          twgRawNodesSeen += 1;
          this.collectLoomVideoMatches(
            node as GraphLoomVideoNode,
            keywords,
            loomTranscripts,
            candidateSmes
          );
        }
      }
    }

    // Step 3: User-scoped Teamwork Graph discovery (Confluence pages, Jira work items, Loom videos)
    if (viewerAccountId) {
      const userAri = `ari:cloud:identity::user/${viewerAccountId}`;
      const [userContentRes, userLoomRes] = await Promise.all([
        this.runGraphQuery<UserContentData>(
          USER_CONTENT_QUERY,
          { userId: userAri },
          OP_USER_CONTENT,
          warnings
        ),
        this.runGraphQuery<UserLoomVideosData>(
          USER_LOOM_VIDEOS_QUERY,
          { userId: userAri },
          OP_USER_LOOM_VIDEOS,
          warnings
        )
      ]);

      for (const edge of userContentRes.data?.atlassianUserContent?.edges ?? []) {
        const node = edge?.node;
        if (!node) {
          continue;
        }
        twgRawNodesSeen += 1;
        if ('title' in node && node.title) {
          if (matchesAnyKeyword(node.title, keywords)) {
            this.collectConfluencePage(node, confluenceDocs, candidateSmes);
          }
        } else if ('summary' in node && node.summary) {
          if (matchesAnyKeyword(node.summary, keywords)) {
            discoveredJiraItems.push(node);
          }
        }
      }

      for (const edge of userLoomRes.data?.atlassianUserCreatedLoomVideos?.edges ?? []) {
        const video = edge?.node;
        if (video) {
          twgRawNodesSeen += 1;
          this.collectLoomVideoMatches(video, keywords, loomTranscripts, candidateSmes);
        }
      }
    }

    for (const item of discoveredJiraItems) {
      const itemGoalDate = item.id ? (goalTargetByIssueAri.get(item.id) ?? null) : null;
      this.collectJiraWorkItem(
        item,
        itemGoalDate,
        roadmapItems,
        candidateSmes,
        input.issueKey
      );
    }

    // Step 4: Resolve explicit Confluence page owners for discovered pages
    const uniqueDocs = mergeConfluenceDocs(confluenceDocs).slice(
      0,
      maxPerSource
    );

    if (uniqueDocs.length > 0) {
      const ownerResults = await Promise.all(
        uniqueDocs.slice(0, 3).map((doc) =>
          this.runGraphQuery<ConfluencePageOwnersData>(
            CONFLUENCE_PAGE_OWNERS_QUERY,
            { id: doc.ari },
            OP_CONFLUENCE_PAGE_OWNERS,
            warnings
          ).then((res) => ({ doc, res }))
        )
      );

      for (const { doc, res } of ownerResults) {
        for (const edge of res.data?.confluencePageOwners?.edges ?? []) {
          this.pushSmeFromUser(
            candidateSmes,
            edge?.node,
            `Confluence page owner (${doc.title})`
          );
        }
      }
    }

    const uniqueLoom = dedupeByKey(
      loomTranscripts,
      (m) => `${m.videoAri}:${m.timestampSec}`
    ).slice(0, maxPerSource);
    const uniqueRoadmap = dedupeByKey(roadmapItems, (r) => r.key).slice(
      0,
      maxPerSource
    );

    // Sort non-viewer SMEs ahead of the acting Deal Desk user so escalations do not route back to Sales
    const dedupedSmes = dedupeByKey(
      candidateSmes,
      (s) => `${s.accountId}:${s.ownershipReason}`
    ).sort((a, b) => {
      const aIsViewer = viewerAccountId !== null && a.accountId === viewerAccountId ? 1 : 0;
      const bIsViewer = viewerAccountId !== null && b.accountId === viewerAccountId ? 1 : 0;
      return aIsViewer - bIsViewer;
    });

    const totalEvidenceNodes =
      uniqueDocs.length + uniqueRoadmap.length + uniqueLoom.length;
    const silentOmissionDetected = totalEvidenceNodes === 0 && twgRawNodesSeen === 0;

    if (silentOmissionDetected) {
      logger.warn('twg_silent_omission_detected', {
        issueKey: input.issueKey,
        totalEvidenceNodes,
        twgRawNodesSeen,
        warnings: warnings.slice(0, 5)
      });
    }

    const providerHealth = silentOmissionDetected
      ? 'FALLBACK_MODE'
      : uniqueDocs.length > 0 && uniqueRoadmap.length > 0
        ? 'GRAPH_ACTIVE'
        : 'GRAPH_PARTIAL';

    return {
      issueKey: input.issueKey,
      keywords,
      confluenceDocs: uniqueDocs,
      loomTranscripts: uniqueLoom,
      roadmapItems: uniqueRoadmap,
      candidateSmes: dedupedSmes,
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
