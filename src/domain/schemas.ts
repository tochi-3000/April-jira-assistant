import { z } from 'zod';

export const IssueKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,19}-\d+$/, 'Invalid Jira issue key format');

export const HealthCheckInputSchema = z.object({
  issueKey: IssueKeySchema
});

export type HealthCheckInput = z.infer<typeof HealthCheckInputSchema>;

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
