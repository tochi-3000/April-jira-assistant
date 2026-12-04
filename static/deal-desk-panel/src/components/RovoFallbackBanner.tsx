import React from 'react';

interface RovoFallbackBannerProps {
  message: string;
  scanning: boolean;
  hasPendingRows: boolean;
  onRunDeterministicScan: () => void;
  onDismiss: () => void;
}

export function RovoFallbackBanner({
  message,
  scanning,
  hasPendingRows,
  onRunDeterministicScan,
  onDismiss
}: RovoFallbackBannerProps): React.ReactElement {
  return (
    <div className="dd-banner dd-banner-warn" role="status">
      <div style={{ flex: '1 1 320px' }}>
        <strong>Rovo Chat Unavailable — Deterministic Verification Mode Ready</strong>
        <div style={{ marginTop: '2px' }}>{message}</div>
      </div>
      <div className="dd-actions-row">
        <button
          type="button"
          className="dd-btn dd-btn-primary dd-btn-sm"
          disabled={!hasPendingRows || scanning}
          onClick={onRunDeterministicScan}
        >
          {scanning
            ? 'Scanning Context & Conflicts...'
            : 'Run Deterministic Context & Conflict Scan'}
        </button>
        <button type="button" className="dd-btn dd-btn-sm" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
