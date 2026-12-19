import { z } from 'zod';

export const MAX_RFP_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_RFP_ROWS = 250;
export const ALLOWED_RFP_EXTENSIONS = ['.csv', '.xlsx'] as const;

export const IssueKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,19}-\d+$/, 'Invalid Jira issue key format');

export const ProjectKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,19}$/, 'Invalid Jira project key format');

export const QuestionIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid questionId format');

const MAX_CITED_ARIS = 20;
const MAX_ARI_LENGTH = 255;

/**
 * Normalizes `citedSourceAris` from `string[]`, JSON-encoded array strings,
 * or comma/newline-separated strings (required because Forge action inputs
 * restrict manifest types to scalar strings).
 */
export function parseCitedSourceAris(raw: unknown): string[] {
  let candidates: unknown[] = [];

  if (Array.isArray(raw)) {
    candidates = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return [];
    }
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          candidates = parsed;
        } else {
          candidates = trimmed.split(/[,\r\n]+/);
        }
      } catch {
        candidates = trimmed.split(/[,\r\n]+/);
      }
    } else {
      candidates = trimmed.split(/[,\r\n]+/);
    }
  } else {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') {
      continue;
    }
    const clean = item.trim();
    if (!clean || clean.length > MAX_ARI_LENGTH || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    result.push(clean);
    if (result.length >= MAX_CITED_ARIS) {
      break;
    }
  }
  return result;
}

export const GetRfpBatchInputSchema = z.object({
  issueKey: IssueKeySchema,
  batchSize: z.coerce.number().int().min(1).max(10).default(5)
});

export type GetRfpBatchInput = z.infer<typeof GetRfpBatchInputSchema>;

export const RetrieveGroundedContextInputSchema = z.object({
  questionId: QuestionIdSchema,
  projectKey: ProjectKeySchema.optional()
});

export type RetrieveGroundedContextInput = z.infer<
  typeof RetrieveGroundedContextInputSchema
>;

export const SaveRfpDraftInputSchema = z.object({
  questionId: QuestionIdSchema,
  draftAnswer: z.string().trim().min(1, 'draftAnswer is required').max(8000),
  citedSourceAris: z.preprocess(
    parseCitedSourceAris,
    z.array(z.string().min(1).max(MAX_ARI_LENGTH)).max(MAX_CITED_ARIS)
  ),
  reasoningNote: z.string().trim().max(512).optional()
});

export type SaveRfpDraftInput = z.infer<typeof SaveRfpDraftInputSchema>;

export const EscalateQuestionToSmeInputSchema = z.object({
  questionId: QuestionIdSchema,
  reason: z.string().trim().min(1, 'Escalation reason is required').max(1000)
});

export type EscalateQuestionToSmeInput = z.infer<
  typeof EscalateQuestionToSmeInputSchema
>;

export const CheckDealCommitmentsInputSchema = z
  .object({
    projectKey: ProjectKeySchema.optional(),
    epicKey: IssueKeySchema.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25)
  })
  .refine((data) => Boolean(data.projectKey || data.epicKey), {
    message: 'Either projectKey or epicKey is required.'
  });

export type CheckDealCommitmentsInput = z.infer<
  typeof CheckDealCommitmentsInputSchema
>;

export const HealthCheckInputSchema = z.object({
  issueKey: IssueKeySchema
});

export type HealthCheckInput = z.infer<typeof HealthCheckInputSchema>;

export const AttachmentIdSchema = z
  .string()
  .trim()
  .regex(/^[0-9]{1,32}$/, 'Invalid Jira attachment ID');

export const SafeFileNameSchema = z
  .string()
  .trim()
  .min(1, 'File name is required')
  .max(255, 'File name exceeds 255 characters')
  .refine(
    (name) => !name.includes('/') && !name.includes('\\') && !name.includes('\0'),
    'File name must not contain path separators or null bytes'
  )
  .refine((name) => {
    const lower = name.toLowerCase();
    return ALLOWED_RFP_EXTENSIONS.some((ext) => lower.endsWith(ext));
  }, 'Unsupported file extension: only .csv and .xlsx are allowed');

export const ColumnMappingOverrideSchema = z
  .object({
    questionColumn: z.string().trim().min(1).max(128).optional(),
    categoryColumn: z.string().trim().min(1).max(128).optional(),
    targetDateColumn: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export type ColumnMappingOverride = z.infer<typeof ColumnMappingOverrideSchema>;

export const ListIssueAttachmentsInputSchema = z.object({
  issueKey: IssueKeySchema.optional()
});

export type ListIssueAttachmentsInput = z.infer<typeof ListIssueAttachmentsInputSchema>;

export const EnqueueExistingAttachmentInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  attachmentId: AttachmentIdSchema,
  columnOverrides: ColumnMappingOverrideSchema.optional()
});

export type EnqueueExistingAttachmentInput = z.infer<
  typeof EnqueueExistingAttachmentInputSchema
>;

export const UploadAndEnqueueRfpInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  fileName: SafeFileNameSchema,
  contentBase64: z
    .string()
    .min(1, 'File content is required')
    .max(
      Math.ceil((MAX_RFP_FILE_BYTES * 4) / 3) + 128,
      'Encoded file payload exceeds 5 MB limit'
    ),
  mimeType: z.string().trim().max(128).optional(),
  columnOverrides: ColumnMappingOverrideSchema.optional()
});

export type UploadAndEnqueueRfpInput = z.infer<typeof UploadAndEnqueueRfpInputSchema>;

export const GetRfpRunStatusInputSchema = z.object({
  runId: z.string().uuid('Invalid runId format')
});

export type GetRfpRunStatusInput = z.infer<typeof GetRfpRunStatusInputSchema>;

// UI-only resolver schemas (never exposed as Rovo actions)
export const GetDealDeskWorkspaceInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  runId: z.string().uuid('Invalid runId format').optional()
});

export type GetDealDeskWorkspaceInput = z.infer<typeof GetDealDeskWorkspaceInputSchema>;

export const UpdateDraftRowInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  questionId: QuestionIdSchema,
  expectedVersion: z.number().int().min(1),
  draftAnswer: z.string().trim().min(1, 'draftAnswer is required').max(8000)
});

export type UpdateDraftRowInput = z.infer<typeof UpdateDraftRowInputSchema>;

export const ApproveRowInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  questionId: QuestionIdSchema,
  expectedVersion: z.number().int().min(1),
  draftAnswer: z.string().trim().min(1).max(8000).optional(),
  note: z.string().trim().max(512).optional()
});

export type ApproveRowInput = z.infer<typeof ApproveRowInputSchema>;

export const BulkApproveRowsInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  runId: z.string().uuid('Invalid runId format'),
  items: z
    .array(
      z.object({
        questionId: QuestionIdSchema,
        expectedVersion: z.number().int().min(1)
      })
    )
    .min(1)
    .max(100),
  note: z.string().trim().max(512).optional()
});

export type BulkApproveRowsInput = z.infer<typeof BulkApproveRowsInputSchema>;

export const EscalateRowManualInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  questionId: QuestionIdSchema,
  reason: z.string().trim().min(1, 'Escalation reason is required').max(1000)
});

export type EscalateRowManualInput = z.infer<typeof EscalateRowManualInputSchema>;

export const ResyncLoomAnswerInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  questionId: QuestionIdSchema
});

export type ResyncLoomAnswerInput = z.infer<typeof ResyncLoomAnswerInputSchema>;

export const RunDeterministicScanInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  runId: z.string().uuid('Invalid runId format'),
  projectKey: ProjectKeySchema.optional(),
  maxRows: z.coerce.number().int().min(1).max(20).default(10)
});

export type RunDeterministicScanInput = z.infer<typeof RunDeterministicScanInputSchema>;

export const ExportApprovedSpreadsheetInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  runId: z.string().uuid('Invalid runId format'),
  forceIncludeUnapproved: z.boolean().optional().default(false)
});

export type ExportApprovedSpreadsheetInput = z.infer<
  typeof ExportApprovedSpreadsheetInputSchema
>;

export const GetAuditTrailInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  runId: z.string().uuid('Invalid runId format'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

export type GetAuditTrailInput = z.infer<typeof GetAuditTrailInputSchema>;

export const SeedDemoScenarioInputSchema = z.object({
  issueKey: IssueKeySchema.optional(),
  confirm: z.literal(true, {
    errorMap: () => ({
      message: 'Explicit confirmation (confirm: true) is required to load the sample scenario.'
    })
  })
});

export type SeedDemoScenarioInput = z.infer<typeof SeedDemoScenarioInputSchema>;

export type ProbeStatus = 'OK' | 'DEGRADED' | 'ERROR';

export interface JiraProbeResult {
  status: ProbeStatus;
  accountId: string | null;
  displayName: string | null;
  issueSummary: string | null;
  latencyMs: number;
  errorCode: string | null;
  detail: string;
}

export type TeamworkGraphStatus =
  | 'GRAPH_ACTIVE'
  | 'GRAPH_EMPTY_OR_SCOPES_MISSING'
  | 'UNAVAILABLE';

export interface TeamworkGraphProbeResult {
  status: TeamworkGraphStatus;
  teamCount: number;
  latencyMs: number;
  errorCode: string | null;
  detail: string;
}

export interface ForgeSqlProbeResult {
  status: ProbeStatus;
  latencyMs: number;
  errorCode: string | null;
  detail: string;
}

export type OverallPhase0Status = 'READY' | 'DEGRADED_FALLBACK' | 'ERROR';

export interface Phase0DiagnosticResult {
  issueKey: string | null;
  checkedAt: string;
  overallStatus: OverallPhase0Status;
  jira: JiraProbeResult;
  teamworkGraph: TeamworkGraphProbeResult;
  forgeSql: ForgeSqlProbeResult;
}
