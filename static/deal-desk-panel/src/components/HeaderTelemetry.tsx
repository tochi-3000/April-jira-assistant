import React, { useRef, useState } from 'react';
import { token } from '@atlaskit/tokens';
import {
  JiraAttachmentSummary,
  RfpRunView,
  TwgHealthStatus,
  WorkspaceSummaryCounters
} from '../types';

interface HeaderTelemetryProps {
  issueKey: string;
  issueSummary: string | null;
  activeRun: RfpRunView | null;
  runs: RfpRunView[];
  attachments: JiraAttachmentSummary[];
  summary: WorkspaceSummaryCounters;
  diagnosticTwgStatus?: 'GRAPH_ACTIVE' | 'GRAPH_EMPTY_OR_SCOPES_MISSING' | 'UNAVAILABLE' | null;
  rovoPolling: boolean;
  uploading: boolean;
  exporting: boolean;
  showAuditDrawer: boolean;
  showDiagnostics: boolean;
  onSelectRun: (runId: string) => void;
  onEnqueueAttachment: (attachmentId: string) => void;
  onUploadFile: (file: File) => void;
  onDraftWithRovo: () => void;
  onExportSpreadsheet: () => void;
  onToggleAuditDrawer: () => void;
  onToggleDiagnostics: () => void;
  onRefresh: () => void;
}

function JiraIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M11.5 2L2 11.5l4.2 4.2L11.5 10.4l5.3 5.3L21 11.5 11.5 2zm0 9.8l-3.9 3.9 3.9 3.9 3.9-3.9-3.9-3.9z" />
    </svg>
  );
}

function ConfluenceIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M3.5 17.2c-.4.7-.2 1.5.5 1.9l4.1 2.4c.7.4 1.5.2 1.9-.5 1.7-2.8 3.6-2.4 7-.8l3.2 1.5c.7.3 1.6 0 1.9-.7l1.8-3.9c.3-.7 0-1.5-.7-1.9l-3.1-1.5c-5.4-2.5-10.3-3.9-16.6 3.5zm17-10.4c.4-.7.2-1.5-.5-1.9L15.9 2.5c-.7-.4-1.5-.2-1.9.5-1.7 2.8-3.6 2.4-7 .8L3.8 2.3c-.7-.3-1.6 0-1.9.7L.1 6.9c-.3.7 0 1.5.7 1.9l3.1 1.5c5.4 2.5 10.3 3.9 16.6-3.5z" />
    </svg>
  );
}

function LoomIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M12 2a2 2 0 0 1 2 2v4.2l3.6-2.1a2 2 0 1 1 2 3.5L16 11.7l3.6 2.1a2 2 0 1 1-2 3.5L14 15.2V19a2 2 0 1 1-4 0v-3.8l-3.6 2.1a2 2 0 1 1-2-3.5L8 11.7 4.4 9.6a2 2 0 1 1 2-3.5L10 8.2V4a2 2 0 0 1 2-2z" />
    </svg>
  );
}

type DisplayHealthStatus = TwgHealthStatus | 'NOT_SCANNED';

function TwgHealthBadge({ health }: { health: DisplayHealthStatus }) {
  if (health === 'NOT_SCANNED') {
    return (
      <span
        className="dd-health-badge dd-health-neutral"
        title="Teamwork Graph has not been probed on this issue yet. Upload and scan an RFP or click Diagnostics to test live graph connectivity."
      >
        <span>Ready · Not Scanned</span>
      </span>
    );
  }
  if (health === 'GRAPH_ACTIVE') {
    return (
      <span
        className="dd-health-badge dd-health-active"
        title="Teamwork Graph is active across Jira, Confluence, and Loom transcripts."
      >
        <JiraIcon />
        <ConfluenceIcon />
        <LoomIcon />
        <span>Graph Active</span>
      </span>
    );
  }
  if (health === 'GRAPH_PARTIAL') {
    return (
      <span
        className="dd-health-badge dd-health-partial"
        title="Teamwork Graph returned partial context; Jira/Confluence REST backfill is active."
      >
        <JiraIcon />
        <ConfluenceIcon />
        <span>Graph Partial + Backfill</span>
      </span>
    );
  }
  return (
    <span
      className="dd-health-badge dd-health-fallback"
      title="Teamwork Graph scopes are restricted or empty on this site. Deterministic Jira + Confluence REST fallback is active."
    >
      <span>Fallback Mode (REST)</span>
    </span>
  );
}

export function HeaderTelemetry({
  issueKey,
  issueSummary,
  activeRun,
  runs,
  attachments,
  summary,
  diagnosticTwgStatus,
  rovoPolling,
  uploading,
  exporting,
  showAuditDrawer,
  showDiagnostics,
  onSelectRun,
  onEnqueueAttachment,
  onUploadFile,
  onDraftWithRovo,
  onExportSpreadsheet,
  onToggleAuditDrawer,
  onToggleDiagnostics,
  onRefresh
}: HeaderTelemetryProps): React.ReactElement {
  const [selectedAttachmentId, setSelectedAttachmentId] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hasRunBeenScanned = Boolean(
    activeRun &&
      (activeRun.status === 'DRAFTING' ||
        activeRun.status === 'APPROVED' ||
        activeRun.twg_health !== 'FALLBACK_MODE' ||
        summary.drafted > 0 ||
        summary.escalated > 0 ||
        summary.approved > 0)
  );

  let effectiveHealth: DisplayHealthStatus = 'NOT_SCANNED';
  if (hasRunBeenScanned && activeRun) {
    effectiveHealth = activeRun.twg_health;
  } else if (diagnosticTwgStatus === 'GRAPH_ACTIVE') {
    effectiveHealth = 'GRAPH_ACTIVE';
  } else if (
    diagnosticTwgStatus === 'GRAPH_EMPTY_OR_SCOPES_MISSING' ||
    diagnosticTwgStatus === 'UNAVAILABLE'
  ) {
    effectiveHealth = 'FALLBACK_MODE';
  }
  const isParsing = activeRun?.status === 'PARSING';
  const canDraft = Boolean(activeRun && !isParsing && summary.pending > 0);
  const canExport = Boolean(activeRun && !isParsing && summary.total > 0 && !exporting);

  return (
    <section
      className="dd-card"
      style={{
        backgroundColor: token('elevation.surface.raised', '#FFFFFF'),
        borderColor: token('color.border', '#DFE1E6')
      }}
    >
      <div className="dd-header-top">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h1 className="dd-title">Deal Desk &amp; RFP Verifier</h1>
            <TwgHealthBadge health={effectiveHealth} />
            {activeRun && (
              <span className="dd-tag" title={`Run ID: ${activeRun.id}`}>
                {activeRun.file_name} · {activeRun.status}
              </span>
            )}
          </div>
          <div className="dd-subtitle">
            <code>{issueKey}</code>
            {issueSummary ? ` — ${issueSummary}` : ''}
          </div>
        </div>

        <div className="dd-actions-row">
          <button
            type="button"
            className="dd-btn dd-btn-primary"
            disabled={!canDraft || rovoPolling}
            onClick={onDraftWithRovo}
            title={
              summary.pending === 0
                ? 'No pending questions remain in the active run.'
                : 'Open Rovo Deal Desk Verifier to draft grounded responses.'
            }
          >
            {rovoPolling
              ? `Polling Rovo (${summary.pending} pending)...`
              : `Draft Pending with Rovo${summary.pending > 0 ? ` (${summary.pending})` : ''}`}
          </button>

          <button
            type="button"
            className="dd-btn dd-btn-success"
            disabled={!canExport}
            onClick={onExportSpreadsheet}
          >
            {exporting ? 'Exporting CSV...' : 'Export Approved Spreadsheet'}
          </button>

          <button type="button" className="dd-btn" onClick={onToggleAuditDrawer} disabled={!activeRun}>
            {showAuditDrawer ? 'Close Audit Trail' : 'Audit Trail'}
          </button>

          <button type="button" className="dd-btn" onClick={onToggleDiagnostics}>
            {showDiagnostics ? 'Hide Diagnostics' : 'Diagnostics'}
          </button>

          <button type="button" className="dd-btn" onClick={onRefresh} title="Refresh workspace">
            Refresh
          </button>
        </div>
      </div>

      <div className="dd-counters">
        <div className="dd-counter-tile">
          <div className="dd-counter-value">{summary.total}</div>
          <div className="dd-counter-label">Total</div>
        </div>
        <div className="dd-counter-tile">
          <div className="dd-counter-value">{summary.drafted}</div>
          <div className="dd-counter-label">Drafted</div>
        </div>
        <div className="dd-counter-tile">
          <div
            className="dd-counter-value"
            style={{
              color:
                summary.conflicts > 0
                  ? token('color.text.danger', '#BF2600')
                  : token('color.text', '#172B4D')
            }}
          >
            {summary.conflicts}
          </div>
          <div className="dd-counter-label">Conflicts</div>
        </div>
        <div className="dd-counter-tile">
          <div className="dd-counter-value">{summary.escalated}</div>
          <div className="dd-counter-label">Escalated</div>
        </div>
        <div className="dd-counter-tile">
          <div
            className="dd-counter-value"
            style={{
              color:
                summary.approved > 0
                  ? token('color.text.success', '#006644')
                  : token('color.text', '#172B4D')
            }}
          >
            {summary.approved}
          </div>
          <div className="dd-counter-label">Approved</div>
        </div>
      </div>

      <div className="dd-intake-bar">
        <div className="dd-actions-row">
          {runs.length > 0 && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
              <span>Run:</span>
              <select
                className="dd-select"
                value={activeRun?.id ?? ''}
                onChange={(e) => onSelectRun(e.target.value)}
              >
                {runs.map((run) => (
                  <option key={run.id} value={run.id}>
                    {run.file_name} ({run.status} · {run.total_rows} rows)
                  </option>
                ))}
              </select>
            </label>
          )}

          {attachments.length > 0 && (
            <div className="dd-actions-row">
              <select
                className="dd-select"
                value={selectedAttachmentId}
                onChange={(e) => setSelectedAttachmentId(e.target.value)}
              >
                <option value="">Select Jira attachment (.csv / .xlsx)...</option>
                {attachments.map((att) => (
                  <option key={att.id} value={att.id}>
                    {att.filename} ({Math.max(1, Math.round(att.size / 1024))} KB)
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="dd-btn dd-btn-sm"
                disabled={!selectedAttachmentId || uploading}
                onClick={() => {
                  if (selectedAttachmentId) {
                    onEnqueueAttachment(selectedAttachmentId);
                  }
                }}
              >
                Parse Attachment
              </button>
            </div>
          )}
        </div>

        <div className="dd-actions-row">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.xlsx"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                onUploadFile(file);
                e.target.value = '';
              }
            }}
          />
          <button
            type="button"
            className="dd-btn"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? 'Uploading & Queuing...' : 'Upload RFP (.csv / .xlsx)'}
          </button>
        </div>
      </div>
    </section>
  );
}
