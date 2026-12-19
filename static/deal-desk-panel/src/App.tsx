import React, { useCallback, useEffect, useRef, useState } from 'react';
import { rovo } from '@forge/bridge';
import { invokeResolver, openExternalUrl, triggerBase64Download } from './api';
import { AuditTrailDrawer } from './components/AuditTrailDrawer';
import { HeaderTelemetry } from './components/HeaderTelemetry';
import { RfpReviewTable } from './components/RfpReviewTable';
import { RovoFallbackBanner } from './components/RovoFallbackBanner';
import {
  AuditLogEntryView,
  DiagnosticResponse,
  FilterTab,
  ResolverResponse,
  RfpRunView,
  SeedDemoScenarioPayload,
  WorkspacePayload,
  WorkspaceQuestionView
} from './types';

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Failed to read file as base64.'));
        return;
      }
      const commaIdx = reader.result.indexOf(',');
      resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });
}

export function App(): React.ReactElement {
  const [workspace, setWorkspace] = useState<WorkspacePayload | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterTab>('ALL');

  const [uploading, setUploading] = useState<boolean>(false);
  const [rovoPolling, setRovoPolling] = useState<boolean>(false);
  const [rovoFallbackMsg, setRovoFallbackMsg] = useState<string | null>(null);
  const [deterministicScanning, setDeterministicScanning] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [exportConfirmInfo, setExportConfirmInfo] = useState<{
    unapprovedCount: number;
    unresolvedConflictCount: number;
  } | null>(null);

  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [staleConflictRow, setStaleConflictRow] = useState<{
    questionId: string;
    expectedVersion: number;
    currentVersion: number;
  } | null>(null);

  const [showAuditDrawer, setShowAuditDrawer] = useState<boolean>(false);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntryView[]>([]);
  const [auditLoading, setAuditLoading] = useState<boolean>(false);

  const [showDiagnostics, setShowDiagnostics] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<DiagnosticResponse | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState<boolean>(false);

  const [showSeedConfirm, setShowSeedConfirm] = useState<boolean>(false);
  const [seedingDemo, setSeedingDemo] = useState<boolean>(false);
  const [seedResult, setSeedResult] = useState<SeedDemoScenarioPayload | null>(null);

  const rovoPollRef = useRef<number | null>(null);
  const parsePollRef = useRef<number | null>(null);

  const stopRovoPolling = useCallback(() => {
    if (rovoPollRef.current !== null) {
      window.clearInterval(rovoPollRef.current);
      rovoPollRef.current = null;
    }
    setRovoPolling(false);
  }, []);

  const stopParsePolling = useCallback(() => {
    if (parsePollRef.current !== null) {
      window.clearInterval(parsePollRef.current);
      parsePollRef.current = null;
    }
  }, []);

  const loadWorkspace = useCallback(
    async (runIdOverride?: string, silent = false) => {
      if (!silent) {
        setLoading(true);
      }
      try {
        const targetRunId = runIdOverride ?? selectedRunId;
        const res = await invokeResolver<ResolverResponse<WorkspacePayload>>(
          'getDealDeskWorkspace',
          targetRunId ? { runId: targetRunId } : {}
        );
        if (!res.ok) {
          setErrorBanner(res.error);
          return;
        }
        setWorkspace({
          issueKey: res.issueKey,
          issueSummary: res.issueSummary,
          attachments: res.attachments,
          runs: res.runs,
          activeRun: res.activeRun,
          questions: res.questions,
          summary: res.summary
        });
        if (res.activeRun) {
          setSelectedRunId(res.activeRun.id);
        }
        setErrorBanner(null);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : 'Failed to load Deal Desk workspace.');
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [selectedRunId]
  );

  useEffect(() => {
    void loadWorkspace();
    return () => {
      stopRovoPolling();
      stopParsePolling();
    };
  }, [loadWorkspace, stopRovoPolling, stopParsePolling]);

  // Poll while an uploaded spreadsheet is still PARSING in @forge/events
  useEffect(() => {
    if (workspace?.activeRun?.status !== 'PARSING') {
      stopParsePolling();
      return;
    }
    if (parsePollRef.current === null) {
      parsePollRef.current = window.setInterval(() => {
        void loadWorkspace(workspace.activeRun?.id, true);
      }, 3000);
    }
  }, [workspace?.activeRun?.status, workspace?.activeRun?.id, loadWorkspace, stopParsePolling]);

  // Stop Rovo polling automatically once pending count reaches 0
  useEffect(() => {
    if (rovoPolling && workspace && workspace.summary.pending === 0) {
      stopRovoPolling();
      setSuccessBanner('Rovo finished drafting all pending RFP questions.');
    }
  }, [rovoPolling, workspace, stopRovoPolling]);

  const handleConfirmSeedDemo = async () => {
    setSeedingDemo(true);
    setErrorBanner(null);
    setSuccessBanner(null);
    try {
      const res = await invokeResolver<ResolverResponse<SeedDemoScenarioPayload>>(
        'seedDemoScenario',
        { confirm: true }
      );
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      const payload: SeedDemoScenarioPayload = {
        issueKey: res.issueKey,
        run: res.run,
        runDeduplicated: res.runDeduplicated,
        confluencePages: res.confluencePages,
        roadmapEpic: res.roadmapEpic,
        warnings: res.warnings
      };
      setSeedResult(payload);
      setShowSeedConfirm(false);
      setSelectedRunId(res.run.id);
      setSuccessBanner(
        res.runDeduplicated
          ? `Sample Deal Desk scenario already loaded on ${res.issueKey}; reused existing resources without duplicating data.`
          : `Sample Deal Desk scenario loaded on ${res.issueKey}. Parsing 10-row Enterprise RFP CSV asynchronously...`
      );
      await loadWorkspace(res.run.id);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to load sample Deal Desk scenario.'
      );
    } finally {
      setSeedingDemo(false);
    }
  };

  const handleEnqueueAttachment = async (attachmentId: string) => {
    setUploading(true);
    setErrorBanner(null);
    setSuccessBanner(null);
    try {
      const res = await invokeResolver<ResolverResponse<{ run: RfpRunView; deduplicated: boolean }>>(
        'enqueueExistingAttachment',
        { attachmentId }
      );
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      setSelectedRunId(res.run.id);
      setSuccessBanner(
        res.deduplicated
          ? `Loaded existing run for "${res.run.file_name}".`
          : `Queued "${res.run.file_name}" for async parsing...`
      );
      await loadWorkspace(res.run.id);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to enqueue attachment.');
    } finally {
      setUploading(false);
    }
  };

  const handleUploadFile = async (file: File) => {
    setUploading(true);
    setErrorBanner(null);
    setSuccessBanner(null);
    try {
      const contentBase64 = await readFileAsBase64(file);
      const res = await invokeResolver<ResolverResponse<{ run: RfpRunView; deduplicated: boolean }>>(
        'uploadAndEnqueueRfp',
        {
          fileName: file.name,
          contentBase64,
          mimeType: file.type || undefined
        }
      );
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      setSelectedRunId(res.run.id);
      setSuccessBanner(`Attached "${res.run.file_name}" to Jira and queued async parsing...`);
      await loadWorkspace(res.run.id);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to upload RFP spreadsheet.');
    } finally {
      setUploading(false);
    }
  };

  const handleDraftWithRovo = async () => {
    if (!workspace?.activeRun) return;
    setErrorBanner(null);
    setSuccessBanner(null);
    setRovoFallbackMsg(null);

    try {
      const enabled = await rovo.isEnabled();
      if (!enabled) {
        setRovoFallbackMsg(
          'Rovo is not enabled on this Atlassian site. Use the Deterministic Context & Conflict Scan button to verify rows without Rovo.'
        );
        return;
      }

      await rovo.open({
        type: 'forge',
        agentKey: 'deal-desk-agent',
        agentName: 'Deal Desk Verifier',
        prompt: `Triage and draft grounded RFP answers for ${workspace.issueKey} (run ${workspace.activeRun.id}) using rfp-triage.`
      });

      setRovoPolling(true);
      const targetRunId = workspace.activeRun.id;
      const startedAt = Date.now();
      if (rovoPollRef.current !== null) {
        window.clearInterval(rovoPollRef.current);
      }
      rovoPollRef.current = window.setInterval(() => {
        if (Date.now() - startedAt > 120_000) {
          stopRovoPolling();
          return;
        }
        void loadWorkspace(targetRunId, true);
      }, 4000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to open Rovo Chat on this site.';
      setRovoFallbackMsg(
        `Rovo handoff error (${msg}). You can run the Deterministic Context & Conflict Scan below.`
      );
    }
  };

  const handleRunDeterministicScan = async () => {
    if (!workspace?.activeRun) return;
    setDeterministicScanning(true);
    setErrorBanner(null);
    setSuccessBanner(null);
    try {
      const res = await invokeResolver<
        ResolverResponse<{
          processedCount: number;
          remainingPendingCount: number;
          conflictsFound: number;
          providerHealth: string;
        }>
      >('runDeterministicScan', {
        runId: workspace.activeRun.id,
        maxRows: 10
      });
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      setSuccessBanner(
        `Scanned ${res.processedCount} pending row(s) via ${res.providerHealth} (${res.conflictsFound} roadmap conflict(s) flagged, ${res.remainingPendingCount} pending remaining).`
      );
      await loadWorkspace(workspace.activeRun.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Deterministic scan failed.');
    } finally {
      setDeterministicScanning(false);
    }
  };

  const handleSaveDraft = async (question: WorkspaceQuestionView, draftAnswer: string) => {
    setBusyRowId(question.id);
    setErrorBanner(null);
    setStaleConflictRow(null);
    try {
      const res = await invokeResolver<ResolverResponse<{ question: WorkspaceQuestionView }>>(
        'updateDraftRow',
        {
          questionId: question.id,
          expectedVersion: question.version,
          draftAnswer
        }
      );
      if (!res.ok) {
        if (
          res.errorCode === 'CONFLICT_STALE_VERSION' &&
          res.expectedVersion !== undefined &&
          res.currentVersion !== undefined
        ) {
          setStaleConflictRow({
            questionId: question.id,
            expectedVersion: res.expectedVersion,
            currentVersion: res.currentVersion
          });
        } else {
          setErrorBanner(res.error);
        }
        return;
      }
      setSuccessBanner(`Saved draft for Row #${question.row_index} (v${res.question.version}).`);
      await loadWorkspace(workspace?.activeRun?.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to save draft.');
    } finally {
      setBusyRowId(null);
    }
  };

  const handleApproveRow = async (question: WorkspaceQuestionView, draftAnswer: string) => {
    setBusyRowId(question.id);
    setErrorBanner(null);
    setStaleConflictRow(null);
    try {
      const res = await invokeResolver<ResolverResponse<{ question: WorkspaceQuestionView }>>(
        'approveRow',
        {
          questionId: question.id,
          expectedVersion: question.version,
          draftAnswer
        }
      );
      if (!res.ok) {
        if (
          res.errorCode === 'CONFLICT_STALE_VERSION' &&
          res.expectedVersion !== undefined &&
          res.currentVersion !== undefined
        ) {
          setStaleConflictRow({
            questionId: question.id,
            expectedVersion: res.expectedVersion,
            currentVersion: res.currentVersion
          });
        } else {
          setErrorBanner(res.error);
        }
        return;
      }
      setSuccessBanner(`Approved Row #${question.row_index}.`);
      await loadWorkspace(workspace?.activeRun?.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to approve row.');
    } finally {
      setBusyRowId(null);
    }
  };

  const handleBulkApproveSafe = async () => {
    if (!workspace?.activeRun) return;
    const safeRows = workspace.questions.filter(
      (q) =>
        q.status === 'DRAFTED' &&
        !q.conflict_flag &&
        Boolean(q.draft_answer && q.draft_answer.trim())
    );
    if (safeRows.length === 0) return;

    setBusyRowId('__bulk__');
    setErrorBanner(null);
    try {
      const res = await invokeResolver<
        ResolverResponse<{
          approvedIds: string[];
          skippedConflictIds: string[];
          staleVersionIds: string[];
        }>
      >('bulkApproveRows', {
        runId: workspace.activeRun.id,
        items: safeRows.map((q) => ({ questionId: q.id, expectedVersion: q.version }))
      });
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      setSuccessBanner(
        `Approved ${res.approvedIds.length} conflict-free row(s)${res.staleVersionIds.length > 0 ? ` (${res.staleVersionIds.length} skipped due to newer edits)` : ''}.`
      );
      await loadWorkspace(workspace.activeRun.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Bulk approve failed.');
    } finally {
      setBusyRowId(null);
    }
  };

  const handleEscalateRow = async (question: WorkspaceQuestionView, reason: string) => {
    setBusyRowId(question.id);
    setErrorBanner(null);
    try {
      const res = await invokeResolver<
        ResolverResponse<{ escalationIssueKey: string; deduplicated: boolean }>
      >('escalateRowManual', {
        questionId: question.id,
        reason
      });
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      setSuccessBanner(
        res.deduplicated
          ? `Row #${question.row_index} already escalated to ${res.escalationIssueKey}.`
          : `Created SME subtask ${res.escalationIssueKey} with Loom recording prompt.`
      );
      await loadWorkspace(workspace?.activeRun?.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to escalate row.');
    } finally {
      setBusyRowId(null);
    }
  };

  const handleResyncLoom = async (question: WorkspaceQuestionView) => {
    setBusyRowId(question.id);
    setErrorBanner(null);
    try {
      const res = await invokeResolver<
        ResolverResponse<{ syncedLoomCount: number; question: WorkspaceQuestionView }>
      >('resyncLoomAnswer', {
        questionId: question.id
      });
      if (!res.ok) {
        setErrorBanner(res.error);
        return;
      }
      setSuccessBanner(
        `Synced ${res.syncedLoomCount} Loom transcript match(es) from ${question.escalation_issue_key} into Row #${question.row_index}.`
      );
      await loadWorkspace(workspace?.activeRun?.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to re-sync Loom answer.');
    } finally {
      setBusyRowId(null);
    }
  };

  const handleExportSpreadsheet = async (forceIncludeUnapproved = false) => {
    if (!workspace?.activeRun) return;
    setExporting(true);
    setErrorBanner(null);
    setExportConfirmInfo(null);
    try {
      const res = await invokeResolver<
        ResolverResponse<{
          fileName: string;
          attachmentId: string | null;
          rowCount: number;
          csvContentBase64: string;
          mimeType: string;
        }>
      >('exportApprovedSpreadsheet', {
        runId: workspace.activeRun.id,
        forceIncludeUnapproved
      });

      if (!res.ok) {
        if (res.errorCode === 'UNAPPROVED_ROWS_REMAIN') {
          setExportConfirmInfo({
            unapprovedCount: res.unapprovedCount ?? 0,
            unresolvedConflictCount: res.unresolvedConflictCount ?? 0
          });
        } else {
          setErrorBanner(res.error);
        }
        return;
      }

      triggerBase64Download(res.csvContentBase64, res.fileName, res.mimeType);
      setSuccessBanner(
        `Attached sanitized CSV "${res.fileName}" (${res.rowCount} rows) to ${workspace.issueKey} and started download.`
      );
      await loadWorkspace(workspace.activeRun.id, true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to export spreadsheet.');
    } finally {
      setExporting(false);
    }
  };

  const handleToggleAuditDrawer = async () => {
    const nextOpen = !showAuditDrawer;
    setShowAuditDrawer(nextOpen);
    if (!nextOpen || !workspace?.activeRun) return;

    setAuditLoading(true);
    try {
      const res = await invokeResolver<
        ResolverResponse<{ items: AuditLogEntryView[]; hasMore: boolean }>
      >('getAuditTrail', {
        runId: workspace.activeRun.id,
        limit: 100,
        offset: 0
      });
      if (res.ok) {
        setAuditEntries(res.items);
      } else {
        setErrorBanner(res.error);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to load audit trail.');
    } finally {
      setAuditLoading(false);
    }
  };

  const handleToggleDiagnostics = async () => {
    const nextOpen = !showDiagnostics;
    setShowDiagnostics(nextOpen);
    if (!nextOpen || diagnostics) return;

    setDiagnosticsLoading(true);
    try {
      const diag = await invokeResolver<DiagnosticResponse>('runPhase0Diagnostics');
      setDiagnostics(diag);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to run diagnostics.');
    } finally {
      setDiagnosticsLoading(false);
    }
  };

  if (loading && !workspace) {
    return (
      <div className="dd-shell">
        <div className="dd-card">Loading Deal Desk &amp; RFP Verifier workspace...</div>
      </div>
    );
  }

  return (
    <main className="dd-shell">
      {workspace && (
        <HeaderTelemetry
          issueKey={workspace.issueKey}
          issueSummary={workspace.issueSummary}
          activeRun={workspace.activeRun}
          runs={workspace.runs}
          attachments={workspace.attachments}
          summary={workspace.summary}
          diagnosticTwgStatus={diagnostics?.teamworkGraph.status ?? null}
          rovoPolling={rovoPolling}
          uploading={uploading}
          exporting={exporting}
          showAuditDrawer={showAuditDrawer}
          showDiagnostics={showDiagnostics}
          onSelectRun={(runId) => {
            setSelectedRunId(runId);
            void loadWorkspace(runId);
          }}
          onEnqueueAttachment={(attachmentId) => void handleEnqueueAttachment(attachmentId)}
          onUploadFile={(file) => void handleUploadFile(file)}
          onDraftWithRovo={() => void handleDraftWithRovo()}
          onExportSpreadsheet={() => void handleExportSpreadsheet(false)}
          onToggleAuditDrawer={() => void handleToggleAuditDrawer()}
          onToggleDiagnostics={() => void handleToggleDiagnostics()}
          onRefresh={() => void loadWorkspace(workspace.activeRun?.id)}
        />
      )}

      {errorBanner && (
        <div className="dd-banner dd-banner-danger" role="alert">
          <span>{errorBanner}</span>
          <button type="button" className="dd-btn dd-btn-sm" onClick={() => setErrorBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {successBanner && (
        <div className="dd-banner dd-banner-success" role="status">
          <span>{successBanner}</span>
          <button type="button" className="dd-btn dd-btn-sm" onClick={() => setSuccessBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {exportConfirmInfo && (
        <div className="dd-banner dd-banner-warn" role="alert">
          <span>
            <strong>Unapproved Rows Remain:</strong> {exportConfirmInfo.unapprovedCount} row(s) are
            not yet approved ({exportConfirmInfo.unresolvedConflictCount} with unresolved roadmap
            conflicts).
          </span>
          <div className="dd-actions-row">
            <button
              type="button"
              className="dd-btn dd-btn-warning dd-btn-sm"
              disabled={exporting}
              onClick={() => void handleExportSpreadsheet(true)}
            >
              Export Anyway (Attach to Jira)
            </button>
            <button
              type="button"
              className="dd-btn dd-btn-sm"
              onClick={() => setExportConfirmInfo(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {rovoFallbackMsg && workspace?.activeRun && (
        <RovoFallbackBanner
          message={rovoFallbackMsg}
          scanning={deterministicScanning}
          hasPendingRows={workspace.summary.pending > 0}
          onRunDeterministicScan={() => void handleRunDeterministicScan()}
          onDismiss={() => setRovoFallbackMsg(null)}
        />
      )}

      {workspace?.activeRun?.status === 'PARSING' && (
        <div className="dd-banner dd-banner-info" role="status">
          <span>
            Parsing <strong>{workspace.activeRun.file_name}</strong> asynchronously via Forge Events.
            Rows will appear automatically when ready...
          </span>
        </div>
      )}

      {workspace?.activeRun?.status === 'FAILED' && (
        <div className="dd-banner dd-banner-danger" role="alert">
          <span>
            Ingestion failed for <strong>{workspace.activeRun.file_name}</strong>:{' '}
            {workspace.activeRun.error_message ?? 'Unknown error.'}
          </span>
        </div>
      )}

      {showDiagnostics && (
        <section className="dd-card">
          <div className="dd-header-top" style={{ marginBottom: '8px' }}>
            <strong>Platform Diagnostics</strong>
            <button
              type="button"
              className="dd-btn dd-btn-sm"
              disabled={diagnosticsLoading}
              onClick={async () => {
                setDiagnosticsLoading(true);
                setErrorBanner(null);
                try {
                  setDiagnostics(await invokeResolver<DiagnosticResponse>('runPhase0Diagnostics'));
                } catch (err) {
                  setErrorBanner(err instanceof Error ? err.message : 'Failed to run diagnostics.');
                } finally {
                  setDiagnosticsLoading(false);
                }
              }}
            >
              {diagnosticsLoading ? 'Checking...' : 'Re-check'}
            </button>
          </div>
          {diagnostics ? (
            <div style={{ display: 'grid', gap: '6px', fontSize: '12px' }}>
              <div>
                <strong>Overall:</strong> {diagnostics.overallStatus} ·{' '}
                <strong>Jira:</strong> {diagnostics.jira.status} ({diagnostics.jira.latencyMs} ms) ·{' '}
                <strong>TWG:</strong> {diagnostics.teamworkGraph.status} (
                {diagnostics.teamworkGraph.latencyMs} ms) · <strong>SQL:</strong>{' '}
                {diagnostics.forgeSql.status} ({diagnostics.forgeSql.latencyMs} ms)
              </div>
              <div style={{ opacity: 0.8 }}>{diagnostics.teamworkGraph.detail}</div>
              {diagnostics.jira.status !== 'OK' && (
                <div style={{ opacity: 0.85 }}>
                  <strong>Jira detail:</strong> {diagnostics.jira.detail}
                </div>
              )}
              {diagnostics.forgeSql.status !== 'OK' && (
                <div style={{ opacity: 0.85 }}>
                  <strong>SQL detail:</strong> {diagnostics.forgeSql.detail}
                </div>
              )}
            </div>
          ) : (
            <div>Running platform probes...</div>
          )}
        </section>
      )}

      {seedResult && (
        <section className="dd-card dd-seed-summary" role="status">
          <div className="dd-header-top" style={{ marginBottom: '6px' }}>
            <strong>Sample Deal Desk Scenario Ready</strong>
            <button
              type="button"
              className="dd-btn dd-btn-sm"
              onClick={() => setSeedResult(null)}
            >
              Dismiss
            </button>
          </div>
          <div className="dd-seed-links">
            {seedResult.confluencePages.map((page) => (
              <button
                key={page.id}
                type="button"
                className="dd-chip"
                onClick={() => void openExternalUrl(page.url)}
                title={`Open Confluence page (${page.status})`}
              >
                Confluence ({page.status}): {page.title}
              </button>
            ))}
            {seedResult.roadmapEpic && (
              <button
                key={seedResult.roadmapEpic.key}
                type="button"
                className="dd-chip dd-chip-danger"
                onClick={() => void openExternalUrl(seedResult.roadmapEpic!.url)}
                title={`Open conflicting roadmap item (${seedResult.roadmapEpic.status})`}
              >
                Jira Roadmap ({seedResult.roadmapEpic.status}): {seedResult.roadmapEpic.key}
                {seedResult.roadmapEpic.dueDate
                  ? ` · due ${seedResult.roadmapEpic.dueDate} vs buyer ${seedResult.roadmapEpic.buyerSsoTargetDate}`
                  : ` · buyer target ${seedResult.roadmapEpic.buyerSsoTargetDate}`}
              </button>
            )}
          </div>
          {seedResult.warnings.length > 0 && (
            <ul className="dd-seed-warnings">
              {seedResult.warnings.map((warning, idx) => (
                <li key={idx}>{warning}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {workspace && !workspace.activeRun && (
        <section className="dd-card dd-empty-state">
          <strong>No RFP questionnaire parsed on {workspace.issueKey} yet.</strong>
          <div className="dd-subtitle" style={{ marginTop: '6px', maxWidth: '640px', marginInline: 'auto' }}>
            Upload a <code>.csv</code> or <code>.xlsx</code> questionnaire above (or pick an existing
            Jira attachment) to start grounding answers with Confluence, Loom, and Jira Roadmap data.
          </div>

          <div className="dd-empty-actions">
            <button
              type="button"
              className="dd-btn dd-btn-primary"
              disabled={seedingDemo || uploading}
              onClick={() => setShowSeedConfirm((prev) => !prev)}
            >
              {seedingDemo ? 'Loading Sample Scenario...' : 'Load Sample Deal Desk Scenario'}
            </button>
          </div>

          {showSeedConfirm && (
            <div className="dd-confirm-box" role="region" aria-label="Confirm demo scenario provisioning">
              <div style={{ fontWeight: 700, marginBottom: '6px' }}>
                Confirm idempotent sample setup on <code>{workspace.issueKey}</code>
              </div>
              <div style={{ fontSize: '12px', marginBottom: '8px' }}>
                This provisions realistic evaluation data under your user permissions (safe to re-run
                without creating duplicates):
              </div>
              <ul className="dd-confirm-list">
                <li>
                  <strong>2 Confluence Security &amp; Architecture pages</strong> (SOC 2 / Encryption /
                  BCDR stale-policy edge case &amp; EU Data Residency / AI Governance).
                </li>
                <li>
                  <strong>1 Conflicting Jira Roadmap Epic</strong> (<code>Enterprise SSO v2</code>{' '}
                  scheduled 90 days past the buyer&apos;s SSO target date and linked to{' '}
                  <code>{workspace.issueKey}</code>).
                </li>
                <li>
                  <strong>10-row Enterprise RFP CSV</strong> attached to{' '}
                  <code>{workspace.issueKey}</code> (high-confidence answers, +90d/+75d date conflicts,
                  stale policy, net-new legal escalation, prompt-injection &amp; formula-injection rows).
                </li>
              </ul>
              <div className="dd-actions-row" style={{ marginTop: '10px', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="dd-btn dd-btn-primary dd-btn-sm"
                  disabled={seedingDemo}
                  onClick={() => void handleConfirmSeedDemo()}
                >
                  {seedingDemo ? 'Provisioning...' : 'Confirm & Load Sample Scenario'}
                </button>
                <button
                  type="button"
                  className="dd-btn dd-btn-sm"
                  disabled={seedingDemo}
                  onClick={() => setShowSeedConfirm(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {workspace?.activeRun && workspace.activeRun.status !== 'PARSING' && (
        <RfpReviewTable
          questions={workspace.questions}
          summary={workspace.summary}
          filter={filter}
          busyRowId={busyRowId}
          staleConflictRow={staleConflictRow}
          onFilterChange={setFilter}
          onSaveDraft={(q, text) => void handleSaveDraft(q, text)}
          onApproveRow={(q, text) => void handleApproveRow(q, text)}
          onEscalateRow={(q, reason) => void handleEscalateRow(q, reason)}
          onResyncLoom={(q) => void handleResyncLoom(q)}
          onBulkApproveSafe={() => void handleBulkApproveSafe()}
          onReloadLatest={() => {
            setStaleConflictRow(null);
            void loadWorkspace(workspace.activeRun?.id);
          }}
        />
      )}

      {showAuditDrawer && (
        <AuditTrailDrawer
          entries={auditEntries}
          loading={auditLoading}
          onClose={() => setShowAuditDrawer(false)}
        />
      )}
    </main>
  );
}
