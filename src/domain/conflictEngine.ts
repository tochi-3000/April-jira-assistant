import { extractRequestedDate } from './dateExtractor';

const MS_PER_DAY = 86_400_000;
const UNSCHEDULED_WINDOW_DAYS = 90;
const UNSCHEDULED_STATUS_RE =
  /\b(backlog|unscheduled|icebox|triage|parking\s*lot|not\s*scheduled)\b/i;

export interface RoadmapItemInput {
  key: string;
  url: string;
  summary: string;
  status: string;
  dueDate?: string | null;
  sprintEndDate?: string | null;
  goalTargetDate?: string | null;
}

export type RoadmapConflictType =
  | 'NONE'
  | 'DATE_OVERRUN'
  | 'UNSCHEDULED_ROADMAP_RISK';

export interface RoadmapConflictItem {
  conflictType: Exclude<RoadmapConflictType, 'NONE'>;
  deltaDays: number;
  promisedDate: string;
  scheduledDate: string | null;
  blockingItemKey: string;
  blockingItemUrl: string;
  blockingItemSummary: string;
  detail: string;
}

export interface RoadmapConflictEvaluation {
  hasConflict: boolean;
  conflictType: RoadmapConflictType;
  deltaDays: number;
  promisedDate: string | null;
  scheduledDate: string | null;
  blockingItemKey: string | null;
  blockingItemUrl: string | null;
  blockingItemSummary: string | null;
  detail: string | null;
  conflicts: RoadmapConflictItem[];
}

function parseIsoToUtcMs(isoDate: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match?.[1] || !match[2] || !match[3]) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function normalizeDateInput(raw: string | Date | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      return null;
    }
    return raw.toISOString().slice(0, 10);
  }
  return extractRequestedDate(raw);
}

/**
 * Computes exact integer UTC calendar day difference (`laterIso - earlierIso`).
 */
export function diffCalendarDays(laterIso: string, earlierIso: string): number {
  const laterMs = parseIsoToUtcMs(laterIso);
  const earlierMs = parseIsoToUtcMs(earlierIso);
  if (laterMs === null || earlierMs === null) {
    throw new Error(
      `Invalid ISO date passed to diffCalendarDays: "${laterIso}", "${earlierIso}".`
    );
  }
  return Math.round((laterMs - earlierMs) / MS_PER_DAY);
}

/**
 * Returns the latest valid ISO delivery date among `dueDate`, `sprintEndDate`,
 * and `goalTargetDate`.
 */
export function computeEffectiveDeliveryDate(
  item: Pick<RoadmapItemInput, 'dueDate' | 'sprintEndDate' | 'goalTargetDate'>
): string | null {
  const candidates = [
    normalizeDateInput(item.dueDate),
    normalizeDateInput(item.sprintEndDate),
    normalizeDateInput(item.goalTargetDate)
  ].filter((value): value is string => value !== null && parseIsoToUtcMs(value) !== null);

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort();
  return candidates[candidates.length - 1] ?? null;
}

export function isUnscheduledRoadmapStatus(status: string | null | undefined): boolean {
  if (!status) {
    return false;
  }
  return UNSCHEDULED_STATUS_RE.test(status.trim());
}

/**
 * Deterministic roadmap conflict guardrail (never delegated to an LLM).
 * Compares buyer `requestedDate` against each matched roadmap item's effective
 * delivery date (`max(dueDate, sprintEndDate, goalTargetDate)`) and unscheduled risk.
 */
export function evaluateRoadmapConflicts(input: {
  requestedDate: string | null | undefined;
  roadmapItems: ReadonlyArray<RoadmapItemInput>;
  referenceDate?: Date | string;
}): RoadmapConflictEvaluation {
  const promisedDate = normalizeDateInput(input.requestedDate);
  if (!promisedDate || input.roadmapItems.length === 0) {
    return {
      hasConflict: false,
      conflictType: 'NONE',
      deltaDays: 0,
      promisedDate,
      scheduledDate: null,
      blockingItemKey: null,
      blockingItemUrl: null,
      blockingItemSummary: null,
      detail: null,
      conflicts: []
    };
  }

  const refIso =
    normalizeDateInput(input.referenceDate) ?? new Date().toISOString().slice(0, 10);

  const conflicts: RoadmapConflictItem[] = [];

  for (const item of input.roadmapItems) {
    const effectiveDate = computeEffectiveDeliveryDate(item);

    if (effectiveDate && effectiveDate > promisedDate) {
      const deltaDays = diffCalendarDays(effectiveDate, promisedDate);
      conflicts.push({
        conflictType: 'DATE_OVERRUN',
        deltaDays,
        promisedDate,
        scheduledDate: effectiveDate,
        blockingItemKey: item.key,
        blockingItemUrl: item.url,
        blockingItemSummary: item.summary,
        detail: `Buyer requested ${promisedDate}, but ${item.key} ("${item.summary}") is scheduled for ${effectiveDate} (+${deltaDays} days late).`
      });
      continue;
    }

    if (isUnscheduledRoadmapStatus(item.status)) {
      const daysUntilPromised = diffCalendarDays(promisedDate, refIso);
      if (daysUntilPromised <= UNSCHEDULED_WINDOW_DAYS) {
        conflicts.push({
          conflictType: 'UNSCHEDULED_ROADMAP_RISK',
          deltaDays: 0,
          promisedDate,
          scheduledDate: effectiveDate,
          blockingItemKey: item.key,
          blockingItemUrl: item.url,
          blockingItemSummary: item.summary,
          detail: `UNSCHEDULED_ROADMAP_RISK: ${item.key} ("${item.summary}") is in "${item.status}" while buyer requests delivery by ${promisedDate} (${daysUntilPromised} days from ${refIso}).`
        });
      }
    }
  }

  if (conflicts.length === 0) {
    return {
      hasConflict: false,
      conflictType: 'NONE',
      deltaDays: 0,
      promisedDate,
      scheduledDate: null,
      blockingItemKey: null,
      blockingItemUrl: null,
      blockingItemSummary: null,
      detail: null,
      conflicts: []
    };
  }

  conflicts.sort((a, b) => {
    if (a.conflictType !== b.conflictType) {
      return a.conflictType === 'DATE_OVERRUN' ? -1 : 1;
    }
    if (b.deltaDays !== a.deltaDays) {
      return b.deltaDays - a.deltaDays;
    }
    return a.blockingItemKey.localeCompare(b.blockingItemKey);
  });

  const primary = conflicts[0]!;
  return {
    hasConflict: true,
    conflictType: primary.conflictType,
    deltaDays: primary.deltaDays,
    promisedDate,
    scheduledDate: primary.scheduledDate,
    blockingItemKey: primary.blockingItemKey,
    blockingItemUrl: primary.blockingItemUrl,
    blockingItemSummary: primary.blockingItemSummary,
    detail: primary.detail,
    conflicts
  };
}
