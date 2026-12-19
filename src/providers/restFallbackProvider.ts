import api, { APIResponse, RequestInit, route, Route } from '@forge/api';
import { logger } from '../config/logger';
import { extractRequestedDate } from '../domain/dateExtractor';
import {
  cleanConfluenceExcerpt,
  extractBestConfluencePassage,
  scoreTextRelevance
} from './confluenceExcerpt';
import {
  CandidateSme,
  ConfluenceContextDoc,
  ContextBundle,
  ContextProvider,
  ContextQueryInput,
  escapeQueryLiteral,
  extractSearchKeywords,
  mergeConfluenceDocs,
  RoadmapContextItem
} from './types';

export type RestJiraUserRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export type RestConfluenceUserRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export interface RestFallbackProviderDeps {
  requestJiraAsUser?: RestJiraUserRequestFn;
  requestConfluenceAsUser?: RestConfluenceUserRequestFn;
}

interface RawJiraSprint {
  name?: string;
  state?: string;
  endDate?: string;
  completeDate?: string;
}

interface RawJiraSearchIssue {
  id?: string;
  key?: string;
  self?: string;
  fields?: {
    summary?: string;
    status?: { name?: string };
    duedate?: string | null;
    assignee?: { accountId?: string; displayName?: string } | null;
    project?: { key?: string };
    customfield_10020?: RawJiraSprint[] | null;
  };
}

interface RawJiraSearchJqlResponse {
  issues?: RawJiraSearchIssue[];
}

interface RawJiraComponent {
  id?: string;
  name?: string;
  lead?: {
    accountId?: string;
    displayName?: string;
  };
}

interface RawConfluenceSearchResult {
  title?: string;
  excerpt?: string;
  url?: string;
  lastModified?: string;
  content?: {
    id?: string;
    title?: string;
    history?: {
      lastUpdated?: {
        when?: string;
        by?: { displayName?: string };
      };
    };
    _links?: {
      webui?: string;
    };
  };
}

interface RawConfluenceSearchResponse {
  results?: RawConfluenceSearchResult[];
  _links?: {
    base?: string;
  };
}

interface RawConfluenceV2PageBodyResponse {
  id?: string | number;
  body?: {
    storage?: {
      value?: string;
    };
  };
}

function extractNumericConfluencePageId(ari: string): string | null {
  const match = /page\/(\d+)$/i.exec(ari.trim());
  return match?.[1] ?? null;
}

const VALID_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/;
const VALID_SPACE_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

function defaultRequestJiraAsUser(): RestJiraUserRequestFn {
  return (url, init) => api.asUser().requestJira(url, init);
}

function defaultRequestConfluenceAsUser(): RestConfluenceUserRequestFn {
  return (url, init) => api.asUser().requestConfluence(url, init);
}

function deriveJiraOrigin(selfUrl: string | undefined): string {
  if (!selfUrl) {
    return '';
  }
  try {
    return new URL(selfUrl).origin;
  } catch {
    return '';
  }
}

function extractLatestSprintEndDate(
  sprints: RawJiraSprint[] | null | undefined
): string | null {
  if (!Array.isArray(sprints) || sprints.length === 0) {
    return null;
  }

  const dates = sprints
    .map((sprint) => extractRequestedDate(sprint.endDate ?? sprint.completeDate ?? null))
    .filter((d): d is string => d !== null);

  if (dates.length === 0) {
    return null;
  }

  dates.sort();
  return dates[dates.length - 1] ?? null;
}

const VALID_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,15}-\d+$/;

function buildSafeJql(
  keywords: string[],
  projectKey: string | null,
  excludeIssueKey?: string | null
): string {
  const safeTerms = keywords
    .map((kw) => escapeQueryLiteral(kw))
    .filter((kw) => kw.length > 0)
    .map((kw) => `(summary ~ "${kw}" OR text ~ "${kw}")`);

  const clauses: string[] = ['(issuetype = Epic OR issuetype = Story OR issuetype = Task)'];
  if (projectKey && VALID_PROJECT_KEY_RE.test(projectKey)) {
    clauses.push(`project = "${escapeQueryLiteral(projectKey)}"`);
  }
  const normalizedExclude = excludeIssueKey?.trim().toUpperCase() ?? '';
  if (normalizedExclude && VALID_ISSUE_KEY_RE.test(normalizedExclude)) {
    clauses.push(`key != "${escapeQueryLiteral(normalizedExclude)}"`);
  }
  if (safeTerms.length > 0) {
    clauses.push(`(${safeTerms.join(' OR ')})`);
  }

  return `${clauses.join(' AND ')} ORDER BY updated DESC`;
}

function buildSafeCql(keywords: string[], approvedSpaces?: string[]): string {
  const clauses: string[] = ['type = page'];

  const validSpaces = (approvedSpaces ?? []).filter((space) =>
    VALID_SPACE_KEY_RE.test(space.trim())
  );
  if (validSpaces.length > 0) {
    const spaceList = validSpaces
      .map((space) => `"${escapeQueryLiteral(space.trim())}"`)
      .join(', ');
    clauses.push(`space IN (${spaceList})`);
  }

  const safeTerms = keywords
    .map((kw) => escapeQueryLiteral(kw))
    .filter((kw) => kw.length > 0)
    .map((kw) => `text ~ "${kw}"`);

  if (safeTerms.length > 0) {
    clauses.push(`(${safeTerms.join(' OR ')})`);
  }

  return clauses.join(' AND ');
}

/**
 * Degraded-mode REST fallback provider strictly executing under `api.asUser()`.
 * Uses `POST /rest/api/3/search/jql` and `GET /wiki/rest/api/search` so the
 * core workflow remains 100% functional even if Teamwork Graph scopes are restricted.
 */
export class RestFallbackProvider implements ContextProvider {
  private readonly requestJira: RestJiraUserRequestFn;
  private readonly requestConfluence: RestConfluenceUserRequestFn;

  constructor(deps?: RestFallbackProviderDeps) {
    this.requestJira = deps?.requestJiraAsUser ?? defaultRequestJiraAsUser();
    this.requestConfluence =
      deps?.requestConfluenceAsUser ?? defaultRequestConfluenceAsUser();
  }

  async getContext(input: ContextQueryInput): Promise<ContextBundle> {
    const startedAt = Date.now();
    const keywords = extractSearchKeywords(input.questionText, input.category);
    const maxPerSource = Math.min(10, Math.max(1, input.maxResultsPerSource ?? 5));
    const warnings: string[] = [];

    const inferredProjectKey =
      input.projectKey && VALID_PROJECT_KEY_RE.test(input.projectKey.trim())
        ? input.projectKey.trim()
        : null;
    const componentProjectKey =
      inferredProjectKey ?? input.issueKey.split('-')[0] ?? null;

    const jql = buildSafeJql(keywords, inferredProjectKey, input.issueKey);
    const cql = buildSafeCql(keywords, input.approvedSpaces);

    const jiraSearchPromise = this.requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        jql,
        maxResults: maxPerSource,
        fields: [
          'summary',
          'status',
          'duedate',
          'assignee',
          'project',
          'customfield_10020'
        ]
      })
    });

    const jiraComponentsPromise =
      componentProjectKey && VALID_PROJECT_KEY_RE.test(componentProjectKey)
        ? this.requestJira(
            route`/rest/api/3/project/${componentProjectKey}/components`,
            { headers: { Accept: 'application/json' } }
          )
        : Promise.resolve(null);

    const confluenceSearchPromise = this.requestConfluence(
      route`/wiki/rest/api/search?cql=${cql}&limit=${maxPerSource}&expand=content.history.lastUpdated`,
      { headers: { Accept: 'application/json' } }
    );

    const [jiraRes, componentsRes, confluenceRes] = await Promise.allSettled([
      jiraSearchPromise,
      jiraComponentsPromise,
      confluenceSearchPromise
    ]);

    const roadmapItems: RoadmapContextItem[] = [];
    const candidateSmes: CandidateSme[] = [];
    const confluenceDocs: ConfluenceContextDoc[] = [];

    if (jiraRes.status === 'fulfilled') {
      if (jiraRes.value.ok) {
        const data = (await jiraRes.value.json()) as RawJiraSearchJqlResponse;
        for (const issue of data.issues ?? []) {
          if (!issue.key || !issue.fields?.summary) {
            continue;
          }
          if (issue.key.trim().toUpperCase() === input.issueKey.trim().toUpperCase()) {
            continue;
          }
          const origin = deriveJiraOrigin(issue.self);
          const itemUrl = origin ? `${origin}/browse/${issue.key}` : `/browse/${issue.key}`;
          const sprintEndDate = extractLatestSprintEndDate(
            issue.fields.customfield_10020
          );

          roadmapItems.push({
            ari: issue.id
              ? `ari:cloud:jira::issue/${issue.id}`
              : `ari:cloud:jira::issue/${issue.key}`,
            key: issue.key,
            url: itemUrl,
            summary: issue.fields.summary,
            status: issue.fields.status?.name ?? 'Unknown',
            dueDate: extractRequestedDate(issue.fields.duedate ?? null),
            sprintEndDate,
            goalTargetDate: null,
            assigneeAccountId: issue.fields.assignee?.accountId ?? null,
            assigneeDisplayName: issue.fields.assignee?.displayName ?? null
          });

          if (
            issue.fields.assignee?.accountId &&
            issue.fields.assignee.displayName
          ) {
            candidateSmes.push({
              accountId: issue.fields.assignee.accountId,
              displayName: issue.fields.assignee.displayName,
              ownershipReason: `Assigned owner on ${issue.key}`
            });
          }
        }
      } else {
        warnings.push(`Jira search returned HTTP ${jiraRes.value.status}`);
      }
    } else {
      warnings.push(
        jiraRes.reason instanceof Error
          ? `Jira search failed: ${jiraRes.reason.message}`
          : 'Jira search failed'
      );
    }

    if (componentsRes.status === 'fulfilled' && componentsRes.value) {
      if (componentsRes.value.ok) {
        const components = (await componentsRes.value.json()) as RawJiraComponent[];
        for (const component of components) {
          if (component.lead?.accountId && component.lead.displayName) {
            candidateSmes.push({
              accountId: component.lead.accountId,
              displayName: component.lead.displayName,
              ownershipReason: `Jira component lead (${component.name ?? 'Component'})`
            });
          }
        }
      } else {
        warnings.push(`Jira components returned HTTP ${componentsRes.value.status}`);
      }
    }

    if (confluenceRes.status === 'fulfilled') {
      if (confluenceRes.value.ok) {
        const data = (await confluenceRes.value.json()) as RawConfluenceSearchResponse;
        const baseUrl = data._links?.base ?? '';
        for (const item of data.results ?? []) {
          const contentId = item.content?.id ?? '';
          const title = item.content?.title ?? item.title ?? '';
          if (!title) {
            continue;
          }
          const relativePath = item.url ?? item.content?._links?.webui ?? '';
          const fullUrl = relativePath.startsWith('http')
            ? relativePath
            : `${baseUrl}${relativePath}`;

          confluenceDocs.push({
            ari: contentId
              ? `ari:cloud:confluence::page/${contentId}`
              : `ari:cloud:confluence::page/${encodeURIComponent(title)}`,
            url: fullUrl || '/wiki',
            title: title.replace(/@@@hl@@@|@@@endhl@@@/g, ''),
            excerpt: cleanConfluenceExcerpt(item.excerpt),
            lastUpdatedAt:
              item.content?.history?.lastUpdated?.when ?? item.lastModified ?? null,
            owner: item.content?.history?.lastUpdated?.by?.displayName ?? null
          });
        }
      } else {
        warnings.push(`Confluence search returned HTTP ${confluenceRes.value.status}`);
      }
    } else {
      warnings.push(
        confluenceRes.reason instanceof Error
          ? `Confluence search failed: ${confluenceRes.reason.message}`
          : 'Confluence search failed'
      );
    }

    const uniqueConfluenceDocs = mergeConfluenceDocs(confluenceDocs).slice(
      0,
      maxPerSource
    );

    // Enrich top matched Confluence pages via v2 storage body (`read:page:confluence`)
    // so multi-section pages return the exact paragraph matching the RFP question.
    const scoredDocs = uniqueConfluenceDocs.map((doc) => ({
      doc,
      score: scoreTextRelevance(
        `${doc.title} ${doc.excerpt}`,
        input.questionText,
        input.category
      )
    }));

    const pagesToEnrich = scoredDocs
      .slice(0, 3)
      .map((entry, idx) => ({
        idx,
        pageId: extractNumericConfluencePageId(entry.doc.ari)
      }))
      .filter((item): item is { idx: number; pageId: string } => item.pageId !== null);

    if (pagesToEnrich.length > 0) {
      const pageBodyResults = await Promise.allSettled(
        pagesToEnrich.map((item) =>
          this.requestConfluence(
            route`/wiki/api/v2/pages/${item.pageId}?body-format=storage`,
            { headers: { Accept: 'application/json' } }
          ).then(async (res) => ({ item, res }))
        )
      );

      for (const settled of pageBodyResults) {
        if (settled.status !== 'fulfilled' || !settled.value.res.ok) {
          continue;
        }
        try {
          const bodyData =
            (await settled.value.res.json()) as RawConfluenceV2PageBodyResponse;
          const storageHtml = bodyData.body?.storage?.value;
          if (!storageHtml) {
            continue;
          }
          const target = scoredDocs[settled.value.item.idx];
          if (!target) {
            continue;
          }
          const best = extractBestConfluencePassage(
            storageHtml,
            input.questionText,
            input.category,
            320
          );
          if (best.excerpt) {
            const titleBonus = scoreTextRelevance(
              target.doc.title,
              input.questionText,
              input.category
            );
            target.doc = {
              ...target.doc,
              excerpt: best.excerpt
            };
            target.score = best.score + titleBonus * 0.5;
          }
        } catch {
          // Keep decoded CQL excerpt gracefully if v2 JSON body is malformed
        }
      }
    }

    scoredDocs.sort((a, b) => b.score - a.score);
    const rankedConfluenceDocs = scoredDocs.map((entry) => entry.doc);

    const durationMs = Date.now() - startedAt;
    logger.info('rest_fallback_context_completed', {
      issueKey: input.issueKey,
      roadmapCount: roadmapItems.length,
      confluenceCount: rankedConfluenceDocs.length,
      smeCount: candidateSmes.length,
      durationMs
    });

    return {
      issueKey: input.issueKey,
      keywords,
      confluenceDocs: rankedConfluenceDocs,
      loomTranscripts: [],
      roadmapItems: roadmapItems.slice(0, maxPerSource),
      candidateSmes,
      providerHealth: 'FALLBACK_MODE',
      diagnostics: {
        twgAttempted: false,
        twgSilentOmissionDetected: false,
        fallbackUsed: true,
        latencyMs: durationMs,
        warnings
      }
    };
  }
}
