import api, { APIResponse, RequestInit, route, Route } from '@forge/api';
import { AsyncEvent, InvocationError, InvocationErrorCode } from '@forge/events';
import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import { RfpParseError } from '../domain/parseErrors';
import { parseRfpFile } from '../domain/rfpParser';
import { MAX_RFP_FILE_BYTES } from '../domain/schemas';
import { ParseRfpEventBody } from '../services/rfpIngestionService';

const MAX_TRANSIENT_RETRIES = 3;

export type JiraAppRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export interface ParseRfpConsumerDependencies {
  repo?: Pick<
    RfpRepository,
    'getRunById' | 'insertQuestionsBatch' | 'updateRunStatus'
  >;
  requestJiraAsApp?: JiraAppRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

function defaultRequestJiraAsApp(): JiraAppRequestFn {
  return (url, init) => api.asApp().requestJira(url, init);
}

async function markRunFailed(
  repo: Pick<RfpRepository, 'updateRunStatus'>,
  runId: string,
  message: string
): Promise<void> {
  try {
    await repo.updateRunStatus(runId, {
      status: 'FAILED',
      errorMessage: message.slice(0, 500)
    });
  } catch (updateError) {
    logger.error('parse_rfp_mark_failed_error', {
      runId,
      errorCode: 'DB_ERROR',
      error: updateError
    });
  }
}

/**
 * Async consumer for `rfp-parse-queue` (`timeoutSeconds: 900`).
 * Downloads the Jira attachment under `api.asApp()`, parses CSV/XLSX safely,
 * batch-inserts rows (25/chunk), and transitions `rfp_runs` to READY or FAILED.
 */
export async function handleParseRfpConsumer(
  event: AsyncEvent<ParseRfpEventBody>,
  deps?: ParseRfpConsumerDependencies
): Promise<void | InvocationError> {
  const startedAt = Date.now();
  const body = event?.body;
  const runId = body?.runId?.trim() ?? '';
  const issueKey = body?.issueKey?.trim() ?? '';
  const attachmentId = body?.attachmentId?.trim() ?? '';
  const fileName = body?.fileName?.trim() ?? '';
  const retryCount = event?.retryContext?.retryCount ?? 0;

  if (!runId || !issueKey || !attachmentId || !fileName) {
    logger.error('parse_rfp_invalid_event_payload', {
      jobId: event?.jobId ?? null,
      eventId: event?.eventId ?? null,
      errorCode: 'INVALID_EVENT_PAYLOAD'
    });
    return;
  }

  const repo = deps?.repo ?? rfpRepository;
  const requestJira = deps?.requestJiraAsApp ?? defaultRequestJiraAsApp();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  try {
    await ensureReady();

    const run = await repo.getRunById(runId);
    if (!run) {
      logger.warn('parse_rfp_run_not_found', { issueKey, runId, attachmentId });
      return;
    }

    if (run.issue_key !== issueKey || run.attachment_id !== attachmentId) {
      logger.error('parse_rfp_run_context_mismatch', {
        issueKey,
        runId,
        attachmentId,
        errorCode: 'RUN_CONTEXT_MISMATCH'
      });
      await markRunFailed(
        repo,
        runId,
        'Run context mismatch between queued job and persisted metadata.'
      );
      return;
    }

    if (
      run.status === 'READY' ||
      run.status === 'DRAFTING' ||
      run.status === 'APPROVED'
    ) {
      logger.info('parse_rfp_already_completed_skip', {
        issueKey,
        runId,
        status: run.status
      });
      return;
    }

    // Async queue consumers have no user session; api.asApp() is required here.
    // User ownership of attachmentId on issueKey was verified at enqueue time.
    const attachmentResponse = await requestJira(
      route`/rest/api/3/attachment/content/${attachmentId}`,
      {
        headers: { Accept: '*/*' }
      }
    );

    if (!attachmentResponse.ok) {
      const status = attachmentResponse.status;
      const isTransient = status === 429 || status >= 500;
      logger.warn('parse_rfp_attachment_download_http_error', {
        issueKey,
        runId,
        attachmentId,
        status,
        retryCount
      });

      if (isTransient && retryCount < MAX_TRANSIENT_RETRIES) {
        return new InvocationError({
          retryAfter: 15,
          retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST
        });
      }

      await markRunFailed(
        repo,
        runId,
        `Failed to download Jira attachment ${attachmentId} (HTTP ${status}).`
      );
      return;
    }

    const arrayBuffer = await attachmentResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (buffer.byteLength > MAX_RFP_FILE_BYTES) {
      await markRunFailed(
        repo,
        runId,
        `Attachment "${fileName}" exceeds the 5 MB size limit (${buffer.byteLength} bytes).`
      );
      return;
    }

    const parsed = parseRfpFile(buffer, fileName, body.columnOverrides);
    const insertResult = await repo.insertQuestionsBatch(run.id, parsed.rows);

    await repo.updateRunStatus(run.id, {
      status: 'READY',
      totalRows: parsed.rows.length,
      errorMessage: null
    });

    logger.info('parse_rfp_completed', {
      issueKey,
      runId,
      attachmentId,
      format: parsed.format,
      parsedRows: parsed.rows.length,
      insertedRows: insertResult.insertedCount,
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    const durationMs = Date.now() - startedAt;

    if (error instanceof RfpParseError) {
      logger.warn('parse_rfp_validation_failed', {
        issueKey,
        runId,
        attachmentId,
        errorCode: error.code,
        durationMs
      });
      await markRunFailed(repo, runId, error.message);
      return;
    }

    logger.error('parse_rfp_unexpected_failure', {
      issueKey,
      runId,
      attachmentId,
      retryCount,
      errorCode: 'PARSE_CONSUMER_ERROR',
      durationMs,
      error
    });

    if (retryCount < MAX_TRANSIENT_RETRIES) {
      return new InvocationError({
        retryAfter: 15,
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST
      });
    }

    const message =
      error instanceof Error
        ? error.message
        : 'Unexpected failure while parsing RFP spreadsheet.';
    await markRunFailed(repo, runId, message);
  }
}
