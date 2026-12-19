import { logger } from '../config/logger';
import { scoreTextRelevance } from './confluenceExcerpt';
import { RestFallbackProvider } from './restFallbackProvider';
import { TeamworkGraphProvider } from './teamworkGraphProvider';
import {
  CandidateSme,
  ContextBundle,
  ContextProvider,
  ContextQueryInput,
  dedupeByKey,
  LoomTranscriptMatch,
  mergeConfluenceDocs,
  RoadmapContextItem
} from './types';

/**
 * Composite context provider that tries TeamworkGraphProvider first and
 * seamlessly routes to or backfills from RestFallbackProvider when TWG
 * experiences errors, partial omissions, or preview scope restrictions.
 */
export class ResilientContextProvider implements ContextProvider {
  constructor(
    private readonly primary: ContextProvider = new TeamworkGraphProvider(),
    private readonly fallback: ContextProvider = new RestFallbackProvider()
  ) {}

  async getContext(input: ContextQueryInput): Promise<ContextBundle> {
    const startedAt = Date.now();
    const maxPerSource = Math.min(10, Math.max(1, input.maxResultsPerSource ?? 5));

    let primaryBundle: ContextBundle | null = null;
    try {
      primaryBundle = await this.primary.getContext(input);
    } catch (error) {
      logger.warn('context_provider_primary_exception', {
        issueKey: input.issueKey,
        error
      });
    }

    if (!primaryBundle || primaryBundle.diagnostics.twgSilentOmissionDetected) {
      logger.warn('context_provider_fallback_activated', {
        issueKey: input.issueKey,
        twgSilentOmissionDetected:
          primaryBundle?.diagnostics.twgSilentOmissionDetected ?? true,
        warnings: primaryBundle?.diagnostics.warnings ?? []
      });

      const restBundle = await this.fallback.getContext(input);
      const mergedSmes = dedupeByKey<CandidateSme>(
        [...(primaryBundle?.candidateSmes ?? []), ...restBundle.candidateSmes],
        (sme) => `${sme.accountId}:${sme.ownershipReason}`
      );

      return {
        ...restBundle,
        loomTranscripts: primaryBundle?.loomTranscripts ?? [],
        candidateSmes: mergedSmes,
        providerHealth: 'FALLBACK_MODE',
        diagnostics: {
          twgAttempted: true,
          twgSilentOmissionDetected:
            primaryBundle?.diagnostics.twgSilentOmissionDetected ?? true,
          fallbackUsed: true,
          latencyMs: Date.now() - startedAt,
          warnings: [
            ...(primaryBundle?.diagnostics.warnings ?? []),
            ...restBundle.diagnostics.warnings
          ]
        }
      };
    }

    // Backfill missing product slices if TWG returned partial results
    if (
      primaryBundle.confluenceDocs.length === 0 ||
      primaryBundle.roadmapItems.length === 0
    ) {
      const restBundle = await this.fallback.getContext(input);
      const mergedDocs = mergeConfluenceDocs([
        ...primaryBundle.confluenceDocs,
        ...restBundle.confluenceDocs
      ])
        .map((doc) => ({
          doc,
          score: scoreTextRelevance(
            `${doc.title} ${doc.excerpt}`,
            input.questionText,
            input.category
          )
        }))
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.doc)
        .slice(0, maxPerSource);

      const mergedRoadmap = dedupeByKey<RoadmapContextItem>(
        [...primaryBundle.roadmapItems, ...restBundle.roadmapItems],
        (item) => item.key
      ).slice(0, maxPerSource);

      const mergedLoom = dedupeByKey<LoomTranscriptMatch>(
        [...primaryBundle.loomTranscripts, ...restBundle.loomTranscripts],
        (match) => `${match.videoAri}:${match.timestampSec}`
      ).slice(0, maxPerSource);

      const mergedSmes = dedupeByKey<CandidateSme>(
        [...primaryBundle.candidateSmes, ...restBundle.candidateSmes],
        (sme) => `${sme.accountId}:${sme.ownershipReason}`
      );

      return {
        ...primaryBundle,
        confluenceDocs: mergedDocs,
        roadmapItems: mergedRoadmap,
        loomTranscripts: mergedLoom,
        candidateSmes: mergedSmes,
        providerHealth: 'GRAPH_PARTIAL',
        diagnostics: {
          twgAttempted: true,
          twgSilentOmissionDetected: false,
          fallbackUsed: true,
          latencyMs: Date.now() - startedAt,
          warnings: [
            ...primaryBundle.diagnostics.warnings,
            ...restBundle.diagnostics.warnings
          ]
        }
      };
    }

    return primaryBundle;
  }
}

export const resilientContextProvider = new ResilientContextProvider();
