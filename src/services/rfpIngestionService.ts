import { createHash, randomUUID } from 'node:crypto';
import api, { APIResponse, RequestInit, route, Route } from '@forge/api';
import { PushEvent, PushResult, Queue } from '@forge/events';
import { logger } from '../config/logger';
import { ensureMigrated } from '../db/migrations';
import { rfpRepository, RfpRepository } from '../db/rfpRepository';
import { RfpRunRecord } from '../db/types';
import {
  ColumnMappingOverride,
  MAX_RFP_FILE_BYTES,
  SafeFileNameSchema
} from '../domain/schemas';

export const RFP_PARSE_QUEUE_KEY = 'rfp-parse-queue';

export type ParseRfpEventBody = {
  runId: string;
  issueKey: string;
  attachmentId: string;
  fileName: string;
  columnOverrides?: ColumnMappingOverride;
};

export interface JiraAttachmentSummary {
  id: string;
  filename: string;
  size: number;
  mimeType: string | null;
  created: string | null;
  authorDisplayName: string | null;
}

export interface EnqueueRfpResult {
  run: RfpRunRecord;
  deduplicated: boolean;
  jobId: string | null;
}

export type RfpIngestionErrorCode =
  | 'INVALID_INPUT'
  | 'ATTACHMENT_NOT_FOUND'
  | 'UNSUPPORTED_FILE_TYPE'
  | 'FILE_TOO_LARGE'
  | 'JIRA_API_ERROR'
  | 'QUEUE_ERROR';

export class RfpIngestionError extends Error {
  readonly code: RfpIngestionErrorCode;

  constructor(code: RfpIngestionErrorCode, message: string) {
    super(message);
    this.name = 'RfpIngestionError';
    this.code = code;
  }
}

export interface RfpParseQueueLike {
  push(
    events: PushEvent<ParseRfpEventBody> | PushEvent<ParseRfpEventBody>[]
  ): Promise<PushResult>;
}

export type JiraUserRequestFn = (
  url: Route,
  init?: RequestInit
) => Promise<APIResponse>;

export interface RfpIngestionDependencies {
  repo?: Pick<
    RfpRepository,
    'createRun' | 'getRunByIdempotencyKey' | 'updateRunStatus'
  > &
    Partial<Pick<RfpRepository, 'deleteQuestionsByRun'>>;
  queue?: RfpParseQueueLike;
  requestJiraAsUser?: JiraUserRequestFn;
  ensureSchemaReady?: () => Promise<unknown>;
}

interface RawJiraAttachment {
  id?: string | number;
  filename?: string;
  size?: number;
  mimeType?: string;
  created?: string;
  author?: {
    displayName?: string;
  };
}

interface RawJiraIssueAttachmentsResponse {
  fields?: {
    attachment?: RawJiraAttachment[];
  };
}

export function computeRunIdempotencyKey(
  issueKey: string,
  attachmentId: string
): string {
  return createHash('sha256')
    .update(`${issueKey.trim()}:${attachmentId.trim()}`)
    .digest('hex');
}

function isSupportedRfpFilename(fileName: string): boolean {
  return SafeFileNameSchema.safeParse(fileName).success;
}

function defaultMimeTypeForFile(fileName: string, provided?: string): string {
  if (provided && provided.trim().length > 0 && !/[\r\n]/.test(provided)) {
    return provided.trim();
  }
  return fileName.toLowerCase().endsWith('.xlsx')
    ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'text/csv';
}

/**
 * Builds an RFC-7578 multipart/form-data body as a strict `ArrayBuffer`
 * compatible with `@forge/api`'s `RequestInit.body` type.
 */
export function buildMultipartFileBody(
  fileName: string,
  content: Buffer,
  mimeType: string
): { body: ArrayBuffer; contentType: string } {
  const boundary = `----ForgeDealDeskBoundary${randomUUID().replace(/-/g, '')}`;
  const safeName = fileName.replace(/["\r\n\\/]/g, '_');
  const safeMime = mimeType.replace(/[\r\n]/g, '');

  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${safeMime}\r\n\r\n`,
    'utf8'
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const combined = Buffer.concat([headerPart, content, footerPart]);

  const arrayBuffer = new ArrayBuffer(combined.byteLength);
  new Uint8Array(arrayBuffer).set(combined);

  return {
    body: arrayBuffer,
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function createDefaultQueue(): RfpParseQueueLike {
  return new Queue<ParseRfpEventBody>({ key: RFP_PARSE_QUEUE_KEY });
}

function defaultRequestJiraAsUser(): JiraUserRequestFn {
  return (url, init) => api.asUser().requestJira(url, init);
}

async function fetchIssueAttachments(
  issueKey: string,
  requestJiraAsUser: JiraUserRequestFn
): Promise<JiraAttachmentSummary[]> {
  const response = await requestJiraAsUser(
    route`/rest/api/3/issue/${issueKey}?fields=attachment`,
    {
      headers: { Accept: 'application/json' }
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    logger.warn('jira_issue_attachments_fetch_failed', {
      issueKey,
      status: response.status,
      errorText
    });
    throw new RfpIngestionError(
      'JIRA_API_ERROR',
      `Failed to read attachments on ${issueKey} (HTTP ${response.status}).`
    );
  }

  const data = (await response.json()) as RawJiraIssueAttachmentsResponse;
  const rawList = data.fields?.attachment ?? [];

  return rawList
    .filter((item) => item.id !== undefined && typeof item.filename === 'string')
    .map((item) => ({
      id: String(item.id),
      filename: String(item.filename),
      size: Number(item.size ?? 0),
      mimeType: item.mimeType ?? null,
      created: item.created ?? null,
      authorDisplayName: item.author?.displayName ?? null
    }));
}

/**
 * Lists `.csv` and `.xlsx` attachments currently on the Jira issue under `api.asUser()`.
 */
export async function listIssueRfpAttachments(
  issueKey: string,
  deps?: RfpIngestionDependencies
): Promise<JiraAttachmentSummary[]> {
  const requestJira = deps?.requestJiraAsUser ?? defaultRequestJiraAsUser();
  const attachments = await fetchIssueAttachments(issueKey, requestJira);
  return attachments.filter((item) => isSupportedRfpFilename(item.filename));
}

async function createRunAndEnqueue(params: {
  issueKey: string;
  attachmentId: string;
  fileName: string;
  accountId: string;
  columnOverrides?: ColumnMappingOverride;
  repo: Pick<
    RfpRepository,
    'createRun' | 'getRunByIdempotencyKey' | 'updateRunStatus'
  > &
    Partial<Pick<RfpRepository, 'deleteQuestionsByRun'>>;
  queue: RfpParseQueueLike;
}): Promise<EnqueueRfpResult> {
  const {
    issueKey,
    attachmentId,
    fileName,
    accountId,
    columnOverrides,
    repo,
    queue
  } = params;

  const idempotencyKey = computeRunIdempotencyKey(issueKey, attachmentId);
  let run = await repo.getRunByIdempotencyKey(idempotencyKey);

  if (run) {
    if (run.status !== 'FAILED') {
      logger.info('rfp_enqueue_deduplicated', {
        issueKey,
        runId: run.id,
        attachmentId,
        status: run.status
      });
      return { run, deduplicated: true, jobId: null };
    }

    await repo.deleteQuestionsByRun?.(run.id);
    run = await repo.updateRunStatus(run.id, {
      status: 'PARSING',
      errorMessage: null
    });
  } else {
    try {
      run = await repo.createRun({
        issueKey,
        idempotencyKey,
        attachmentId,
        fileName,
        status: 'PARSING',
        createdBy: accountId
      });
    } catch (error) {
      const existingAfterRace = await repo.getRunByIdempotencyKey(idempotencyKey);
      if (existingAfterRace && existingAfterRace.status !== 'FAILED') {
        return { run: existingAfterRace, deduplicated: true, jobId: null };
      }
      throw error;
    }
  }

  try {
    const pushResult = await queue.push({
      body: {
        runId: run.id,
        issueKey,
        attachmentId,
        fileName,
        ...(columnOverrides ? { columnOverrides } : {})
      },
      concurrency: {
        key: issueKey,
        limit: 1
      }
    });

    logger.info('rfp_parse_job_enqueued', {
      issueKey,
      runId: run.id,
      attachmentId,
      jobId: pushResult.jobId
    });

    return {
      run,
      deduplicated: false,
      jobId: pushResult.jobId
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to enqueue RFP parsing job.';
    await repo.updateRunStatus(run.id, {
      status: 'FAILED',
      errorMessage: `Queue dispatch failed: ${message}`.slice(0, 500)
    });
    logger.error('rfp_parse_job_enqueue_failed', {
      issueKey,
      runId: run.id,
      attachmentId,
      errorCode: 'QUEUE_ERROR',
      error
    });
    throw new RfpIngestionError(
      'QUEUE_ERROR',
      'Failed to enqueue RFP parsing job. Please try again.'
    );
  }
}

/**
 * Mode A: Verifies the attachment belongs to `issueKey` under `api.asUser()`,
 * enforces size/extension limits, creates an idempotent `rfp_runs` row,
 * and pushes a parse job onto `rfp-parse-queue`.
 */
export async function enqueueExistingAttachment(
  params: {
    issueKey: string;
    attachmentId: string;
    accountId: string;
    columnOverrides?: ColumnMappingOverride;
  },
  deps?: RfpIngestionDependencies
): Promise<EnqueueRfpResult> {
  const repo = deps?.repo ?? rfpRepository;
  const queue = deps?.queue ?? createDefaultQueue();
  const requestJira = deps?.requestJiraAsUser ?? defaultRequestJiraAsUser();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  await ensureReady();

  const attachments = await fetchIssueAttachments(params.issueKey, requestJira);
  const target = attachments.find((item) => item.id === params.attachmentId);
  if (!target) {
    throw new RfpIngestionError(
      'ATTACHMENT_NOT_FOUND',
      `Attachment ${params.attachmentId} was not found on issue ${params.issueKey}.`
    );
  }

  if (!isSupportedRfpFilename(target.filename)) {
    throw new RfpIngestionError(
      'UNSUPPORTED_FILE_TYPE',
      `Attachment "${target.filename}" must be a .csv or .xlsx file.`
    );
  }

  if (target.size <= 0) {
    throw new RfpIngestionError(
      'INVALID_INPUT',
      `Attachment "${target.filename}" is empty (0 bytes).`
    );
  }

  if (target.size > MAX_RFP_FILE_BYTES) {
    throw new RfpIngestionError(
      'FILE_TOO_LARGE',
      `Attachment "${target.filename}" (${target.size} bytes) exceeds the 5 MB limit.`
    );
  }

  return createRunAndEnqueue({
    issueKey: params.issueKey,
    attachmentId: target.id,
    fileName: target.filename,
    accountId: params.accountId,
    columnOverrides: params.columnOverrides,
    repo,
    queue
  });
}

/**
 * Mode B: Validates base64 payload bounds, attaches the file directly to
 * `issueKey` under `api.asUser()`, then creates `rfp_runs` and enqueues parsing.
 */
export async function uploadAndEnqueueRfp(
  params: {
    issueKey: string;
    fileName: string;
    contentBase64: string;
    mimeType?: string;
    accountId: string;
    columnOverrides?: ColumnMappingOverride;
  },
  deps?: RfpIngestionDependencies
): Promise<EnqueueRfpResult> {
  const repo = deps?.repo ?? rfpRepository;
  const queue = deps?.queue ?? createDefaultQueue();
  const requestJira = deps?.requestJiraAsUser ?? defaultRequestJiraAsUser();
  const ensureReady = deps?.ensureSchemaReady ?? ensureMigrated;

  if (!isSupportedRfpFilename(params.fileName)) {
    throw new RfpIngestionError(
      'UNSUPPORTED_FILE_TYPE',
      'Only .csv and .xlsx files are supported.'
    );
  }

  const strippedBase64 = params.contentBase64.replace(/^data:[^;]+;base64,/i, '').trim();
  if (!strippedBase64 || !/^[A-Za-z0-9+/=]+$/.test(strippedBase64)) {
    throw new RfpIngestionError('INVALID_INPUT', 'Uploaded file content is not valid base64.');
  }

  const buffer = Buffer.from(strippedBase64, 'base64');
  if (buffer.byteLength === 0) {
    throw new RfpIngestionError('INVALID_INPUT', 'Uploaded file is empty.');
  }
  if (buffer.byteLength > MAX_RFP_FILE_BYTES) {
    throw new RfpIngestionError(
      'FILE_TOO_LARGE',
      `Uploaded file (${buffer.byteLength} bytes) exceeds the 5 MB limit.`
    );
  }

  await ensureReady();

  const mimeType = defaultMimeTypeForFile(params.fileName, params.mimeType);
  const { body, contentType } = buildMultipartFileBody(params.fileName, buffer, mimeType);

  const uploadRes = await requestJira(
    route`/rest/api/3/issue/${params.issueKey}/attachments`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'X-Atlassian-Token': 'no-check',
        'Content-Type': contentType
      },
      body
    }
  );

  if (!uploadRes.ok) {
    const errorText = await uploadRes.text();
    logger.warn('jira_attachment_upload_failed', {
      issueKey: params.issueKey,
      status: uploadRes.status,
      errorText
    });
    throw new RfpIngestionError(
      'JIRA_API_ERROR',
      `Failed to attach "${params.fileName}" to ${params.issueKey} (HTTP ${uploadRes.status}).`
    );
  }

  const uploadedList = (await uploadRes.json()) as RawJiraAttachment[];
  const firstAttachment = uploadedList[0];
  if (!firstAttachment || firstAttachment.id === undefined) {
    throw new RfpIngestionError(
      'JIRA_API_ERROR',
      'Jira attachment upload succeeded without returning an attachment ID.'
    );
  }

  const attachmentId = String(firstAttachment.id);
  const storedFileName =
    typeof firstAttachment.filename === 'string' && firstAttachment.filename.trim()
      ? firstAttachment.filename.trim()
      : params.fileName;

  return createRunAndEnqueue({
    issueKey: params.issueKey,
    attachmentId,
    fileName: storedFileName,
    accountId: params.accountId,
    columnOverrides: params.columnOverrides,
    repo,
    queue
  });
}
