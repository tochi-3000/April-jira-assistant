import { CitationSourceType, ConfidenceLevel } from '../db/types';

const MS_PER_DAY = 86_400_000;
const STALE_180_DAYS = 180;
const STALE_365_DAYS = 365;
const CONFLICT_SCORE_CAP = 59;

export interface CitationEvidenceInput {
  sourceType: CitationSourceType;
  sourceAri: string;
  sourceUpdatedAt?: string | null;
}

export interface ConfidenceScoreBreakdown {
  score: number;
  level: ConfidenceLevel;
  basePoints: number;
  corroborationPoints: number;
  freshnessPenalty: number;
  cappedByConflict: boolean;
  forcedLowNoCitations: boolean;
  uniqueSourceCount: number;
  freshestAgeDays: number | null;
  explanation: string;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function deduplicateCitations(
  citations: ReadonlyArray<CitationEvidenceInput>
): CitationEvidenceInput[] {
  const byAri = new Map<string, CitationEvidenceInput>();

  for (const item of citations) {
    const ari = item.sourceAri?.trim();
    if (!ari) {
      continue;
    }

    const existing = byAri.get(ari);
    if (!existing) {
      byAri.set(ari, {
        sourceType: item.sourceType,
        sourceAri: ari,
        sourceUpdatedAt: item.sourceUpdatedAt ?? null
      });
      continue;
    }

    const existingMs = parseTimestampMs(existing.sourceUpdatedAt);
    const candidateUpdatedAt = item.sourceUpdatedAt;
    const candidateMs = parseTimestampMs(candidateUpdatedAt);
    if (
      typeof candidateUpdatedAt === 'string' &&
      candidateMs !== null &&
      (existingMs === null || candidateMs > existingMs)
    ) {
      byAri.set(ari, {
        sourceType: existing.sourceType,
        sourceAri: ari,
        sourceUpdatedAt: candidateUpdatedAt
      });
    }
  }

  return [...byAri.values()];
}

function mapScoreToLevel(score: number): ConfidenceLevel {
  if (score >= 75) {
    return 'HIGH';
  }
  if (score >= 45) {
    return 'MEDIUM';
  }
  return 'LOW';
}

/**
 * Objective, server-side evidence confidence rubric (0–100).
 * - Zero valid citations -> forced LOW (0)
 * - Base: Confluence (+60), Loom (+45), Jira/Goal-only (+35), +20 corroboration (>=2 distinct ARIs)
 * - Freshness decay on freshest source: >180d (-15), >365d (-30)
 * - Conflict override: caps score at 59 (MEDIUM) so conflicting promises never look HIGH
 */
export function computeConfidenceScore(input: {
  citations: ReadonlyArray<CitationEvidenceInput>;
  conflictFlag: boolean;
  referenceDate?: Date;
}): ConfidenceScoreBreakdown {
  const uniqueCitations = deduplicateCitations(input.citations);
  if (uniqueCitations.length === 0) {
    return {
      score: 0,
      level: 'LOW',
      basePoints: 0,
      corroborationPoints: 0,
      freshnessPenalty: 0,
      cappedByConflict: false,
      forcedLowNoCitations: true,
      uniqueSourceCount: 0,
      freshestAgeDays: null,
      explanation: '0/100 · No valid citations (requires SME verification).'
    };
  }

  const hasConfluence = uniqueCitations.some((c) => c.sourceType === 'CONFLUENCE');
  const hasLoom = uniqueCitations.some((c) => c.sourceType === 'LOOM');

  let basePoints = 0;
  if (hasConfluence) {
    basePoints += 60;
  }
  if (hasLoom) {
    basePoints += 45;
  }
  if (!hasConfluence && !hasLoom) {
    basePoints = 35;
  }

  const corroborationPoints = uniqueCitations.length >= 2 ? 20 : 0;

  const refMs = (input.referenceDate ?? new Date()).getTime();
  let freshestAgeDays: number | null = null;
  for (const citation of uniqueCitations) {
    const updatedMs = parseTimestampMs(citation.sourceUpdatedAt);
    if (updatedMs === null) {
      continue;
    }
    const ageDays = Math.max(0, Math.floor((refMs - updatedMs) / MS_PER_DAY));
    if (freshestAgeDays === null || ageDays < freshestAgeDays) {
      freshestAgeDays = ageDays;
    }
  }

  let freshnessPenalty = 0;
  if (freshestAgeDays !== null) {
    if (freshestAgeDays > STALE_365_DAYS) {
      freshnessPenalty = -30;
    } else if (freshestAgeDays > STALE_180_DAYS) {
      freshnessPenalty = -15;
    }
  }

  const rawScore = basePoints + corroborationPoints + freshnessPenalty;
  let score = Math.max(0, Math.min(100, rawScore));
  let cappedByConflict = false;

  if (input.conflictFlag && score > CONFLICT_SCORE_CAP) {
    score = CONFLICT_SCORE_CAP;
    cappedByConflict = true;
  }

  const level = mapScoreToLevel(score);
  const parts = [
    `${score}/100`,
    `${uniqueCitations.length} source${uniqueCitations.length === 1 ? '' : 's'}`
  ];
  if (freshnessPenalty < 0 && freshestAgeDays !== null) {
    parts.push(`stale (${freshestAgeDays}d old)`);
  }
  if (input.conflictFlag) {
    parts.push(cappedByConflict ? 'capped at 59 due to roadmap conflict' : 'roadmap conflict');
  }

  return {
    score,
    level,
    basePoints,
    corroborationPoints,
    freshnessPenalty,
    cappedByConflict,
    forcedLowNoCitations: false,
    uniqueSourceCount: uniqueCitations.length,
    freshestAgeDays,
    explanation: parts.join(' · ')
  };
}
