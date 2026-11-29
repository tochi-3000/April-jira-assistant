import { z } from 'zod';

export const MAX_RFP_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_RFP_ROWS = 250;
export const ALLOWED_RFP_EXTENSIONS = ['.csv', '.xlsx'] as const;

export const IssueKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,19}-\d+$/, 'Invalid Jira issue key format');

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
