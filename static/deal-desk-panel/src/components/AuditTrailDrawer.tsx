import React from 'react';
import { AuditLogEntryView } from '../types';

interface AuditTrailDrawerProps {
  entries: AuditLogEntryView[];
  loading: boolean;
  onClose: () => void;
}

export function AuditTrailDrawer({
  entries,
  loading,
  onClose
}: AuditTrailDrawerProps): React.ReactElement {
  return (
    <div className="dd-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Audit Trail">
      <aside className="dd-drawer">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px'
          }}
        >
          <div>
            <strong style={{ fontSize: '14px' }}>Approval &amp; AI Audit Trail</strong>
            <div style={{ fontSize: '11px', opacity: 0.75 }}>
              Read-only timeline from Forge SQL approval_audit_log
            </div>
          </div>
          <button type="button" className="dd-btn dd-btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        {loading ? (
          <div style={{ padding: '12px 0' }}>Loading audit log...</div>
        ) : entries.length === 0 ? (
          <div style={{ padding: '12px 0', opacity: 0.75 }}>
            No audit trail events recorded for this RFP run yet.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {entries.map((entry) => (
              <div key={entry.id} className="dd-audit-item">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '6px',
                    flexWrap: 'wrap'
                  }}
                >
                  <span className="dd-tag">{entry.action}</span>
                  <span style={{ fontSize: '11px', opacity: 0.7 }}>
                    {new Date(entry.created_at).toLocaleString()}
                  </span>
                </div>
                <div style={{ marginTop: '4px' }}>
                  <strong>Status:</strong> {entry.previous_status ?? 'NONE'} → {entry.new_status}
                </div>
                <div style={{ fontSize: '11px', opacity: 0.8 }}>
                  Actor: <code>{entry.actor_account_id}</code> · Question:{' '}
                  <code>{entry.question_id.slice(0, 8)}</code>
                </div>
                {entry.note && (
                  <div style={{ marginTop: '4px', opacity: 0.9 }}>{entry.note}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </aside>
    </div>
  );
}
