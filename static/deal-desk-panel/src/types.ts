export type RfpRunStatus = 'PARSING' | 'READY' | 'DRAFTING' | 'APPROVED' | 'FAILED';
export type TwgHealthStatus = 'GRAPH_ACTIVE' | 'GRAPH_PARTIAL' | 'FALLBACK_MODE';
export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';
export type RfpQuestionStatus = 'PENDING' | 'DRAFTED' | 'ESCALATED' | 'APPROVED';
export type CitationSourceType = 'CONFLUENCE' | 'LOOM' | 'JIRA' | 'GOAL';

export interface JiraAttachmentSummary {
  id: string;
  filename: string;
  size: number;
  mimeType: string | null;
  created: string | null;
  authorDisplayName: string | null;
}

export interface RfpRunView {
  id: string;
  issue_key: string;
  idempotency_key: string;
  attachment_id: string | null;
  file_name: string;
  status: RfpRunStatus;
  twg_health: TwgHealthStatus;
  total_rows: number;
  error_message: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RfpCitationView {
  id: string;
  question_id: string;
  run_id: string;
  source_type: CitationSourceType;
  source_ari: string;
  source_url: string;
  title: string;
  excerpt: string | null;
  timestamp_sec: number | null;
  source_updated_at: string | null;
  created_at: string;
}

export interface WorkspaceQuestionView {
  id: string;
  run_id: string;
  row_index: number;
  category: string | null;
  question_text: string;
  requested_date: string | null;
  draft_answer: string | null;
  confidence_level: ConfidenceLevel | null;
  confidence_score: number | null;
  conflict_flag: boolean;
  conflict_detail: string | null;
  blocking_item_key: string | null;
  status: RfpQuestionStatus;
  escalation_issue_key: string | null;
  escalation_sme_id: string | null;
  version: number;
  updated_at: string;
  citations: RfpCitationView[];
  confidenceExplanation: string;
}

export interface WorkspaceSummaryCounters {
  total: number;
  pending: number;
  drafted: number;
  conflicts: number;
  lowConfidence: number;
  escalated: number;
  approved: number;
}

export interface AuditLogEntryView {
  id: string;
  run_id: string;
  question_id: string;
  actor_account_id: string;
  action: string;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
}

export interface DiagnosticResponse {
  issueKey: string | null;
  checkedAt: string;
  overallStatus: 'READY' | 'DEGRADED_FALLBACK' | 'ERROR';
  jira: { status: string; latencyMs: number; errorCode: string | null; detail: string };
  teamworkGraph: {
    status: 'GRAPH_ACTIVE' | 'GRAPH_EMPTY_OR_SCOPES_MISSING' | 'UNAVAILABLE';
    teamCount: number;
    latencyMs: number;
    errorCode: string | null;
    detail: string;
  };
  forgeSql: { status: string; latencyMs: number; errorCode: string | null; detail: string };
}

export type FilterTab =
  | 'ALL'
  | 'CONFLICTS'
  | 'LOW_CONFIDENCE'
  | 'ESCALATED'
  | 'APPROVED';

export type ResolverResponse<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      errorCode: string;
      error: string;
      expectedVersion?: number;
      currentVersion?: number;
      unapprovedCount?: number;
      unresolvedConflictCount?: number;
    };

export interface WorkspacePayload {
  issueKey: string;
  issueSummary: string | null;
  attachments: JiraAttachmentSummary[];
  runs: RfpRunView[];
  activeRun: RfpRunView | null;
  questions: WorkspaceQuestionView[];
  summary: WorkspaceSummaryCounters;
}

export interface SeededConfluencePageView {
  id: string;
  title: string;
  url: string;
  status: 'created' | 'reused';
}

export interface SeededRoadmapEpicView {
  id: string | null;
  key: string;
  summary: string;
  url: string;
  dueDate: string | null;
  buyerSsoTargetDate: string;
  linkedToIssue: boolean;
  status: 'created' | 'reused';
}

export interface SeedDemoScenarioPayload {
  issueKey: string;
  run: RfpRunView;
  runDeduplicated: boolean;
  confluencePages: SeededConfluencePageView[];
  roadmapEpic: SeededRoadmapEpicView | null;
  warnings: string[];
}
