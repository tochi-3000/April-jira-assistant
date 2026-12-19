import { TwgHealthStatus } from '../db/types';

export interface ConfluenceContextDoc {
  ari: string;
  url: string;
  title: string;
  excerpt: string;
  lastUpdatedAt: string | null;
  owner: string | null;
}

export interface LoomTranscriptMatch {
  videoAri: string;
  url: string;
  timestampedUrl: string;
  title: string;
  speakerName: string | null;
  timestampSec: number;
  phraseValue: string;
  recordedAt: string | null;
}

export interface RoadmapContextItem {
  ari: string;
  key: string;
  url: string;
  summary: string;
  status: string;
  dueDate: string | null;
  sprintEndDate: string | null;
  goalTargetDate: string | null;
  assigneeAccountId: string | null;
  assigneeDisplayName: string | null;
}

export interface CandidateSme {
  accountId: string;
  displayName: string;
  ownershipReason: string;
}

export interface ContextDiagnostics {
  twgAttempted: boolean;
  twgSilentOmissionDetected: boolean;
  fallbackUsed: boolean;
  latencyMs: number;
  warnings: string[];
}

export interface ContextBundle {
  issueKey: string;
  keywords: string[];
  confluenceDocs: ConfluenceContextDoc[];
  loomTranscripts: LoomTranscriptMatch[];
  roadmapItems: RoadmapContextItem[];
  candidateSmes: CandidateSme[];
  providerHealth: TwgHealthStatus;
  diagnostics: ContextDiagnostics;
}

export interface ContextQueryInput {
  issueKey: string;
  questionText: string;
  category?: string | null;
  projectKey?: string | null;
  cloudId?: string | null;
  approvedSpaces?: string[];
  confluencePageAris?: string[];
  loomVideoIds?: string[];
  maxResultsPerSource?: number;
}

export interface ContextProvider {
  getContext(input: ContextQueryInput): Promise<ContextBundle>;
}

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'is',
  'it',
  'its',
  'must',
  'of',
  'on',
  'or',
  'our',
  'please',
  'provide',
  'required',
  'support',
  'supported',
  'that',
  'the',
  'their',
  'this',
  'to',
  'we',
  'what',
  'when',
  'where',
  'which',
  'will',
  'with',
  'you',
  'your'
]);

const JQL_CQL_RESERVED_OPERATORS = new Set([
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'EMPTY',
  'NULL',
  'ORDER',
  'BY',
  'ASC',
  'DESC',
  'WAS',
  'CHANGED'
]);

/**
 * Extracts up to 5 sanitized, high-signal alphanumeric keywords from untrusted
 * RFP text so JQL/CQL searches cannot be broken or injected.
 */
export function extractSearchKeywords(
  questionText: string,
  category?: string | null
): string[] {
  const combined = `${category ?? ''} ${questionText}`;
  const rawTokens = combined.match(/[A-Za-z0-9][A-Za-z0-9_-]{1,31}/g) ?? [];
  const seen = new Set<string>();
  const keywords: string[] = [];

  for (const token of rawTokens) {
    const lower = token.toLowerCase();
    const upper = token.toUpperCase();
    if (
      STOP_WORDS.has(lower) ||
      JQL_CQL_RESERVED_OPERATORS.has(upper) ||
      /^\d+$/.test(token)
    ) {
      continue;
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      keywords.push(token);
      if (keywords.length >= 5) {
        break;
      }
    }
  }

  return keywords;
}

/**
 * Strips quotes, backslashes, and control characters for safe inclusion inside
 * double-quoted JQL/CQL string literals.
 */
export function escapeQueryLiteral(term: string): string {
  return term.replace(/["\\\r\n\t\0]/g, ' ').trim();
}

export function formatTimestampedLoomUrl(
  url: string,
  timestampSec: number | null | undefined
): string {
  const cleanUrl = url.trim();
  if (!cleanUrl) {
    return '';
  }
  const wholeSec =
    typeof timestampSec === 'number' && Number.isFinite(timestampSec) && timestampSec > 0
      ? Math.floor(timestampSec)
      : 0;
  if (wholeSec === 0) {
    return cleanUrl;
  }
  const separator = cleanUrl.includes('?') ? '&' : '?';
  return `${cleanUrl}${separator}t=${wholeSec}`;
}

export function extractAccountIdFromUserAri(
  raw: string | null | undefined
): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const prefix = 'ari:cloud:identity::user/';
  if (trimmed.startsWith(prefix)) {
    const accountId = trimmed.slice(prefix.length).trim();
    return accountId.length > 0 ? accountId : null;
  }
  if (trimmed.startsWith('ari:')) {
    const lastSegment = trimmed.split('/').pop()?.trim();
    return lastSegment && lastSegment.length > 0 ? lastSegment : null;
  }
  return trimmed;
}

export function dedupeByKey<T>(items: T[], getKey: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = getKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}

/**
 * Produces a canonical deduplication key for a Confluence page across
 * Teamwork Graph (cloudId-bearing ARI) and REST search (cloudId-less ARI).
 */
export function canonicalConfluenceDocKey(
  doc: Pick<ConfluenceContextDoc, 'ari' | 'url' | 'title'>
): string {
  const ariMatch = /page\/(\d+)/i.exec(doc.ari ?? '');
  if (ariMatch?.[1]) {
    return `confluence:page:${ariMatch[1]}`;
  }

  const urlMatch = /\/pages\/(\d+)/i.exec(doc.url ?? '');
  if (urlMatch?.[1]) {
    return `confluence:page:${urlMatch[1]}`;
  }

  const trimmedUrl = (doc.url ?? '').trim();
  if (trimmedUrl && trimmedUrl !== '/wiki') {
    const normalizedUrl = trimmedUrl
      .split('#')[0]!
      .split('?')[0]!
      .replace(/\/+$/, '')
      .toLowerCase();
    if (normalizedUrl && normalizedUrl !== '/wiki') {
      return `confluence:url:${normalizedUrl}`;
    }
  }

  return `confluence:title:${(doc.title ?? '').trim().toLowerCase()}`;
}

function pickRicherConfluenceDoc(
  current: ConfluenceContextDoc,
  candidate: ConfluenceContextDoc
): ConfluenceContextDoc {
  const hasCloudAri = (ari: string): boolean => /^ari:cloud:confluence:[^:]+:page\//i.test(ari);

  return {
    ari: hasCloudAri(current.ari)
      ? current.ari
      : hasCloudAri(candidate.ari)
        ? candidate.ari
        : current.ari || candidate.ari,
    url:
      current.url && current.url !== '/wiki'
        ? current.url
        : candidate.url || current.url,
    title: current.title || candidate.title,
    excerpt:
      current.excerpt.trim().length > 0
        ? current.excerpt
        : candidate.excerpt.trim().length > 0
          ? candidate.excerpt
          : current.excerpt,
    lastUpdatedAt: current.lastUpdatedAt ?? candidate.lastUpdatedAt,
    owner: current.owner ?? candidate.owner
  };
}

/**
 * Deduplicates Confluence documents by canonical page identity while merging
 * richer metadata (excerpt, lastUpdatedAt, owner, cloudId-bearing ARI).
 */
export function mergeConfluenceDocs(
  docs: ReadonlyArray<ConfluenceContextDoc>
): ConfluenceContextDoc[] {
  const byKey = new Map<string, ConfluenceContextDoc>();
  for (const doc of docs) {
    const key = canonicalConfluenceDocKey(doc);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, doc);
    } else {
      byKey.set(key, pickRicherConfluenceDoc(existing, doc));
    }
  }
  return [...byKey.values()];
}
