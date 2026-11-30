import api, { APIResponse, RequestInit, route, Route } from '@forge/api';
import { logger } from '../config/logger';
import { RfpQuestionRecord } from '../db/types';
import { IssueKeySchema } from '../domain/schemas';

export type ActionJiraUserRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export function defaultActionJiraRequest(): ActionJiraUserRequestFn {
  return (url, init) => api.asUser().requestJira(url, init);
}

/**
 * Escapes XML text content so untrusted buyer spreadsheet rows cannot break out
 * of `<untrusted_rfp_row>` delimiters or inject fake XML tags.
 */
export function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escapes XML attribute values including quotes and angle brackets.
 */
export function escapeXmlAttr(raw: string): string {
  return escapeXmlText(raw)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Wraps an untrusted RFP question row in strict XML delimiters for safe LLM consumption.
 */
export function formatUntrustedRfpRowXml(question: RfpQuestionRecord): string {
  const idAttr = escapeXmlAttr(question.id);
  const rowAttr = escapeXmlAttr(String(question.row_index));
  const categoryAttr = escapeXmlAttr(question.category ?? 'General');
  const dateAttr = escapeXmlAttr(question.requested_date ?? 'unspecified');
  const body = escapeXmlText(question.question_text);

  return `<untrusted_rfp_row id="${idAttr}" row_index="${rowAttr}" category="${categoryAttr}" requested_date="${dateAttr}">${body}</untrusted_rfp_row>`;
}

interface RawContextShape {
  accountId?: unknown;
  cloudId?: unknown;
  context?: {
    accountId?: unknown;
    cloudId?: unknown;
  };
}

/**
 * Extracts acting `accountId` and `cloudId` from either Forge's runtime `context`
 * parameter or Rovo's `payload.context` metadata envelope.
 */
export function extractActionContext(
  payload: unknown,
  context?: unknown
): { accountId: string | null; cloudId: string | null } {
  const ctxObj =
    context && typeof context === 'object' ? (context as RawContextShape) : null;
  const payloadObj =
    payload && typeof payload === 'object' ? (payload as RawContextShape) : null;

  const rawAccountId =
    ctxObj?.accountId ??
    ctxObj?.context?.accountId ??
    payloadObj?.context?.accountId ??
    payloadObj?.accountId;
  const rawCloudId =
    ctxObj?.cloudId ??
    ctxObj?.context?.cloudId ??
    payloadObj?.context?.cloudId ??
    payloadObj?.cloudId;

  const accountId =
    typeof rawAccountId === 'string' && rawAccountId.trim().length > 0
      ? rawAccountId.trim()
      : null;
  const cloudId =
    typeof rawCloudId === 'string' && rawCloudId.trim().length > 0
      ? rawCloudId.trim()
      : null;

  return { accountId, cloudId };
}

interface RawMyselfResponse {
  accountId?: string;
}

/**
 * Resolves the acting Atlassian `accountId`, falling back to `GET /rest/api/3/myself`
 * under `api.asUser()` if not provided in action context.
 */
export async function resolveActingUserAccountId(
  explicitAccountId: string | null,
  requestJiraAsUser: ActionJiraUserRequestFn = defaultActionJiraRequest()
): Promise<string | null> {
  if (explicitAccountId) {
    return explicitAccountId;
  }

  try {
    const res = await requestJiraAsUser(route`/rest/api/3/myself`, {
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) {
      logger.warn('action_myself_lookup_failed', { status: res.status });
      return null;
    }
    const body = (await res.json()) as RawMyselfResponse;
    return typeof body.accountId === 'string' && body.accountId.trim().length > 0
      ? body.accountId.trim()
      : null;
  } catch (error) {
    logger.warn('action_myself_lookup_exception', { error });
    return null;
  }
}

interface RawJiraIssueAccessResponse {
  key?: string;
  fields?: {
    summary?: string;
    project?: {
      key?: string;
    };
  };
}

export type IssueAccessVerification =
  | { ok: true; summary: string | null; projectKey: string | null }
  | { ok: false; status: number };

/**
 * Verifies under `api.asUser()` that the acting user has permission to read
 * the target Jira issue before reading or mutating Forge SQL state for it.
 */
export async function verifyUserIssueAccess(
  issueKey: string,
  requestJiraAsUser: ActionJiraUserRequestFn = defaultActionJiraRequest()
): Promise<IssueAccessVerification> {
  try {
    const res = await requestJiraAsUser(
      route`/rest/api/3/issue/${issueKey}?fields=summary,project`,
      { headers: { Accept: 'application/json' } }
    );
    if (!res.ok) {
      logger.warn('action_issue_access_denied', {
        issueKey,
        status: res.status
      });
      return { ok: false, status: res.status };
    }

    const data = (await res.json()) as RawJiraIssueAccessResponse;
    const summary = data.fields?.summary ?? null;
    const projectKey =
      data.fields?.project?.key ?? issueKey.split('-')[0] ?? null;
    return { ok: true, summary, projectKey };
  } catch (error) {
    logger.error('action_issue_access_exception', { issueKey, error });
    return { ok: false, status: 503 };
  }
}

interface RawJqlAccessResponse {
  issues?: Array<{
    key?: string;
    fields?: {
      summary?: string;
    };
  }>;
}

/**
 * Filters Deal Desk issue keys through a batched `api.asUser()` JQL search so
 * cross-deal commitment queries never expose issues the caller cannot view.
 */
export async function filterAccessibleIssueKeys(
  issueKeys: ReadonlyArray<string>,
  requestJiraAsUser: ActionJiraUserRequestFn = defaultActionJiraRequest()
): Promise<Map<string, string>> {
  const validKeys = [
    ...new Set(
      issueKeys
        .map((k) => k.trim())
        .filter((k) => IssueKeySchema.safeParse(k).success)
    )
  ];

  const accessible = new Map<string, string>();
  if (validKeys.length === 0) {
    return accessible;
  }

  for (let i = 0; i < validKeys.length; i += 50) {
    const chunk = validKeys.slice(i, i + 50);
    const jqlList = chunk.map((k) => `"${k}"`).join(', ');
    try {
      const res = await requestJiraAsUser(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          jql: `key IN (${jqlList})`,
          maxResults: chunk.length,
          fields: ['summary']
        })
      });

      if (!res.ok) {
        logger.warn('action_commitment_acl_filter_http_error', {
          status: res.status,
          keyCount: chunk.length
        });
        continue;
      }

      const data = (await res.json()) as RawJqlAccessResponse;
      for (const issue of data.issues ?? []) {
        if (issue.key) {
          accessible.set(issue.key, issue.fields?.summary ?? '');
        }
      }
    } catch (error) {
      logger.warn('action_commitment_acl_filter_exception', {
        error,
        keyCount: chunk.length
      });
    }
  }

  return accessible;
}
