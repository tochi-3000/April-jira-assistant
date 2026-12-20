import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatTimestampSec, openExternalUrl } from '../api';
import {
  FilterTab,
  RfpCitationView,
  WorkspaceQuestionView,
  WorkspaceSummaryCounters
} from '../types';

interface RfpReviewTableProps {
  questions: WorkspaceQuestionView[];
  summary: WorkspaceSummaryCounters;
  filter: FilterTab;
  busyRowId: string | null;
  staleConflictRow: {
    questionId: string;
    expectedVersion: number;
    currentVersion: number;
  } | null;
  onFilterChange: (tab: FilterTab) => void;
  onSaveDraft: (question: WorkspaceQuestionView, draftAnswer: string) => void;
  onApproveRow: (question: WorkspaceQuestionView, draftAnswer: string) => void;
  onEscalateRow: (question: WorkspaceQuestionView, reason: string) => void;
  onResyncLoom: (question: WorkspaceQuestionView) => void;
  onBulkApproveSafe: () => void;
  onReloadLatest: () => void;
}

function getConfidenceClass(level: WorkspaceQuestionView['confidence_level']): string {
  if (level === 'HIGH') return 'dd-tag dd-tag-high';
  if (level === 'MEDIUM') return 'dd-tag dd-tag-medium';
  return 'dd-tag dd-tag-low';
}

function getStatusClass(status: WorkspaceQuestionView['status']): string {
  if (status === 'APPROVED') return 'dd-tag dd-tag-high';
  if (status === 'ESCALATED') return 'dd-tag dd-tag-escalated';
  if (status === 'DRAFTED') return 'dd-tag dd-tag-medium';
  return 'dd-tag';
}

function AutoResizeTextarea({
  value,
  disabled,
  placeholder,
  onChange
}: {
  value: string;
  disabled: boolean;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const adjustHeight = () => {
      el.style.height = 'auto';
      el.style.height = `${Math.max(88, Math.min(el.scrollHeight + 4, 360))}px`;
    };

    adjustHeight();

    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        adjustHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [value]);

  return (
    <textarea
      ref={ref}
      className="dd-textarea"
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function CitationChip({ citation }: { citation: RfpCitationView }) {
  const isLoom = citation.source_type === 'LOOM';
  const timeLabel = isLoom ? ` · ${formatTimestampSec(citation.timestamp_sec)}` : '';
  const prefix =
    citation.source_type === 'LOOM'
      ? 'Loom'
      : citation.source_type === 'CONFLUENCE'
        ? 'Confluence'
        : citation.source_type === 'GOAL'
          ? 'Goal'
          : 'Jira';

  return (
    <button
      type="button"
      className={`dd-chip ${isLoom ? 'dd-chip-loom' : ''}`}
      onClick={() => void openExternalUrl(citation.source_url)}
      title={citation.excerpt ?? citation.source_url}
    >
      <span>
        {prefix}
        {timeLabel} — {citation.title}
      </span>
    </button>
  );
}

export function RfpReviewTable({
  questions,
  summary,
  filter,
  busyRowId,
  staleConflictRow,
  onFilterChange,
  onSaveDraft,
  onApproveRow,
  onEscalateRow,
  onResyncLoom,
  onBulkApproveSafe,
  onReloadLatest
}: RfpReviewTableProps): React.ReactElement {
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const [expandedConfidenceId, setExpandedConfidenceId] = useState<string | null>(null);
  const [escalatingRowId, setEscalatingRowId] = useState<string | null>(null);
  const [escalateReason, setEscalateReason] = useState<string>('');

  useEffect(() => {
    const byId = new Map(questions.map((q) => [q.id, q]));
    setDraftEdits((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [id, text] of Object.entries(prev)) {
        const q = byId.get(id);
        if (!q || text === (q.draft_answer ?? '')) {
          changed = true;
          continue;
        }
        next[id] = text;
      }
      return changed ? next : prev;
    });
  }, [questions]);

  const filteredQuestions = useMemo(() => {
    return questions.filter((q) => {
      if (filter === 'CONFLICTS') return q.conflict_flag;
      if (filter === 'LOW_CONFIDENCE') return q.confidence_level === 'LOW';
      if (filter === 'ESCALATED') return q.status === 'ESCALATED';
      if (filter === 'APPROVED') return q.status === 'APPROVED';
      return true;
    });
  }, [questions, filter]);

  const safeDraftedCount = useMemo(
    () =>
      questions.filter(
        (q) =>
          q.status === 'DRAFTED' &&
          !q.conflict_flag &&
          Boolean(q.draft_answer && q.draft_answer.trim())
      ).length,
    [questions]
  );

  const filterTabs: Array<{ key: FilterTab; label: string; count: number }> = [
    { key: 'ALL', label: 'All', count: summary.total },
    { key: 'CONFLICTS', label: 'Roadmap Conflicts', count: summary.conflicts },
    { key: 'LOW_CONFIDENCE', label: 'Low Confidence', count: summary.lowConfidence },
    { key: 'ESCALATED', label: 'Escalated', count: summary.escalated },
    { key: 'APPROVED', label: 'Approved', count: summary.approved }
  ];

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div className="dd-filter-bar">
        <div className="dd-filter-pills">
          {filterTabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className={`dd-pill ${filter === tab.key ? 'dd-pill-active' : ''}`}
              onClick={() => onFilterChange(tab.key)}
            >
              {tab.label} ({tab.count})
            </button>
          ))}
        </div>

        {safeDraftedCount > 0 && (
          <button
            type="button"
            className="dd-btn dd-btn-success dd-btn-sm"
            disabled={busyRowId !== null}
            onClick={onBulkApproveSafe}
            title="Approve all drafted rows that have no unresolved roadmap conflicts."
          >
            Approve {safeDraftedCount} Conflict-Free Draft(s)
          </button>
        )}
      </div>

      {filteredQuestions.length === 0 ? (
        <div className="dd-card" style={{ textAlign: 'center', padding: '24px' }}>
          No RFP questions match the selected filter.
        </div>
      ) : (
        filteredQuestions.map((q) => {
          const currentText = draftEdits[q.id] ?? q.draft_answer ?? '';
          const isBusy = busyRowId === q.id;
          const isDirty = currentText.trim() !== (q.draft_answer ?? '').trim();
          const hasStaleConflict = staleConflictRow?.questionId === q.id;
          const isConfidenceOpen = expandedConfidenceId === q.id;
          const isEscalateOpen = escalatingRowId === q.id;

          const blockingCitation = q.blocking_item_key
            ? q.citations.find(
                (c) =>
                  c.source_type === 'JIRA' &&
                  (c.title.startsWith(q.blocking_item_key!) ||
                    c.source_url.includes(q.blocking_item_key!))
              )
            : undefined;

          return (
            <article
              key={q.id}
              className={`dd-row-card ${q.conflict_flag ? 'dd-row-card-conflict' : ''}`}
            >
              <div className="dd-row-header">
                <div style={{ flex: '1 1 380px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span className="dd-tag">#{q.row_index}</span>
                    {q.category && <span className="dd-tag">{q.category}</span>}
                    {q.requested_date && (
                      <span className="dd-tag">Target: {q.requested_date}</span>
                    )}
                    <span className={getStatusClass(q.status)}>{q.status}</span>
                    <span style={{ fontSize: '11px', opacity: 0.7 }}>v{q.version}</span>
                  </div>
                  <div style={{ marginTop: '6px', fontWeight: 600 }}>{q.question_text}</div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  {q.confidence_level && q.confidence_score !== null && (
                    <button
                      type="button"
                      className={getConfidenceClass(q.confidence_level)}
                      style={{ border: 'none', cursor: 'pointer' }}
                      onClick={() =>
                        setExpandedConfidenceId(isConfidenceOpen ? null : q.id)
                      }
                      title={q.confidenceExplanation}
                    >
                      {q.confidence_level} · {q.confidence_score}/100
                    </button>
                  )}
                </div>
              </div>

              {isConfidenceOpen && (
                <div className="dd-banner dd-banner-info" style={{ padding: '6px 10px' }}>
                  <span>
                    <strong>Confidence Breakdown:</strong> {q.confidenceExplanation}
                  </span>
                </div>
              )}

              {q.conflict_flag && (
                <div className="dd-conflict-callout">
                  <div>
                    <strong>Roadmap Conflict:</strong>{' '}
                    {q.conflict_detail ??
                      `Requested ${q.requested_date ?? 'date'} conflicts with ${q.blocking_item_key ?? 'roadmap'}.`}
                  </div>
                  {blockingCitation && (
                    <button
                      type="button"
                      className="dd-btn dd-btn-sm"
                      onClick={() => void openExternalUrl(blockingCitation.source_url)}
                    >
                      Open {q.blocking_item_key}
                    </button>
                  )}
                </div>
              )}

              {hasStaleConflict && staleConflictRow && (
                <div className="dd-banner dd-banner-danger">
                  <span>
                    <strong>Optimistic Lock Conflict:</strong> Row changed in another tab or by Rovo (your version v{staleConflictRow.expectedVersion}, latest v{staleConflictRow.currentVersion}).
                  </span>
                  <button
                    type="button"
                    className="dd-btn dd-btn-sm"
                    onClick={() => {
                      setDraftEdits((prev) => {
                        const copy = { ...prev };
                        delete copy[q.id];
                        return copy;
                      });
                      onReloadLatest();
                    }}
                  >
                    Reload Latest Version
                  </button>
                </div>
              )}

              <div>
                <AutoResizeTextarea
                  value={currentText}
                  disabled={isBusy}
                  placeholder="Draft answer pending — click 'Draft Pending with Rovo' or write an answer here..."
                  onChange={(value) => {
                    const serverValue = q.draft_answer ?? '';
                    setDraftEdits((prev) => {
                      if (value === serverValue) {
                        if (!(q.id in prev)) return prev;
                        const copy = { ...prev };
                        delete copy[q.id];
                        return copy;
                      }
                      return { ...prev, [q.id]: value };
                    });
                  }}
                />
              </div>

              {q.citations.length > 0 && (
                <div className="dd-chips">
                  {q.citations.map((cit) => (
                    <CitationChip key={cit.id} citation={cit} />
                  ))}
                </div>
              )}

              {q.escalation_issue_key && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px' }}>
                  <span>
                    Escalation Subtask:{' '}
                    <button
                      type="button"
                      className="dd-chip"
                      onClick={() =>
                        void openExternalUrl(`/browse/${q.escalation_issue_key}`)
                      }
                    >
                      {q.escalation_issue_key}
                    </button>
                  </span>
                  <span style={{ fontSize: '11px', opacity: 0.78 }}>
                    Open {q.escalation_issue_key}, paste a <code>loom.com/share/...</code> link in a comment, then click <strong>Re-sync Loom Answer</strong>.
                  </span>
                </div>
              )}

              {isEscalateOpen && (
                <div className="dd-actions-row">
                  <input
                    type="text"
                    className="dd-input"
                    style={{ flex: '1 1 240px' }}
                    value={escalateReason}
                    placeholder="Reason for SME / Loom recording request..."
                    onChange={(e) => setEscalateReason(e.target.value)}
                  />
                  <button
                    type="button"
                    className="dd-btn dd-btn-primary dd-btn-sm"
                    disabled={isBusy || !escalateReason.trim()}
                    onClick={() => {
                      onEscalateRow(q, escalateReason.trim());
                      setEscalatingRowId(null);
                      setEscalateReason('');
                    }}
                  >
                    Create SME Subtask
                  </button>
                  <button
                    type="button"
                    className="dd-btn dd-btn-sm"
                    onClick={() => {
                      setEscalatingRowId(null);
                      setEscalateReason('');
                    }}
                  >
                    Cancel
                  </button>
                </div>
              )}

              <div className="dd-actions-row" style={{ justifyContent: 'flex-end' }}>
                {isDirty && currentText.trim().length > 0 && (
                  <button
                    type="button"
                    className="dd-btn dd-btn-sm"
                    disabled={isBusy}
                    onClick={() => onSaveDraft(q, currentText)}
                  >
                    Save Draft
                  </button>
                )}

                {q.status === 'ESCALATED' && (
                  <button
                    type="button"
                    className="dd-btn dd-btn-warning dd-btn-sm"
                    disabled={isBusy}
                    onClick={() => onResyncLoom(q)}
                    title="Scans the escalation subtask comments and description for loom.com/share/... links and refreshes this draft from Teamwork Graph transcripts."
                  >
                    {isBusy ? 'Syncing Loom...' : 'Re-sync Loom Answer'}
                  </button>
                )}

                {q.status !== 'APPROVED' && (
                  <button
                    type="button"
                    className="dd-btn dd-btn-sm"
                    disabled={isBusy}
                    onClick={() => {
                      setEscalatingRowId(isEscalateOpen ? null : q.id);
                      setEscalateReason(
                        q.conflict_flag
                          ? `Roadmap conflict (${q.blocking_item_key ?? 'delivery date'}) requires engineering verification`
                          : 'Requires SME verification and Loom walkthrough'
                      );
                    }}
                  >
                    Escalate to SME
                  </button>
                )}

                {q.status !== 'APPROVED' && (
                  <button
                    type="button"
                    className="dd-btn dd-btn-success dd-btn-sm"
                    disabled={isBusy || !currentText.trim()}
                    onClick={() => onApproveRow(q, currentText)}
                  >
                    Approve
                  </button>
                )}
              </div>
            </article>
          );
        })
      )}
    </section>
  );
}
