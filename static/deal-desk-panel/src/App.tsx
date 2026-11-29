import React, { useCallback, useEffect, useState } from 'react';
import { invoke, rovo } from '@forge/bridge';

interface ProbeView {
  status: string;
  latencyMs: number;
  errorCode: string | null;
  detail: string;
}

interface DiagnosticResponse {
  issueKey: string | null;
  checkedAt: string;
  overallStatus: 'READY' | 'DEGRADED_FALLBACK' | 'ERROR';
  jira: ProbeView & {
    accountId: string | null;
    displayName: string | null;
    issueSummary: string | null;
  };
  teamworkGraph: ProbeView & {
    teamCount: number;
  };
  forgeSql: ProbeView;
}

const BADGE_COLORS: Record<string, { bg: string; fg: string }> = {
  READY: { bg: '#E3FCEF', fg: '#006644' },
  OK: { bg: '#E3FCEF', fg: '#006644' },
  GRAPH_ACTIVE: { bg: '#E3FCEF', fg: '#006644' },
  DEGRADED_FALLBACK: { bg: '#FFFAE6', fg: '#974F0C' },
  DEGRADED: { bg: '#FFFAE6', fg: '#974F0C' },
  GRAPH_EMPTY_OR_SCOPES_MISSING: { bg: '#FFFAE6', fg: '#974F0C' },
  UNAVAILABLE: { bg: '#FFFAE6', fg: '#974F0C' },
  ERROR: { bg: '#FFEBE6', fg: '#BF2600' }
};

function StatusBadge({ label }: { label: string }) {
  const palette = BADGE_COLORS[label] ?? { bg: '#DFE1E6', fg: '#172B4D' };
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 8px',
        borderRadius: '4px',
        fontSize: '11px',
        fontWeight: 700,
        letterSpacing: '0.02em',
        backgroundColor: palette.bg,
        color: palette.fg
      }}
    >
      {label}
    </span>
  );
}

export function App(): React.ReactElement {
  const [data, setData] = useState<DiagnosticResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [rovoFeedback, setRovoFeedback] = useState<string | null>(null);

  const runDiagnostics = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const response = await invoke<DiagnosticResponse>('runPhase0Diagnostics');
      const unwrapped =
        typeof response === 'object' && response !== null && 'body' in response
          ? response.body
          : response;
      setData(unwrapped);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to invoke Phase 0 diagnostics.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runDiagnostics();
  }, [runDiagnostics]);

  const handleOpenRovo = async () => {
    setRovoFeedback(null);
    try {
      const enabled = await rovo.isEnabled();
      if (!enabled) {
        setRovoFeedback(
          'Rovo is not enabled on this Atlassian site. Deterministic Jira/Confluence fallback remains active.'
        );
        return;
      }

      const targetIssue = data?.issueKey ?? 'this Jira issue';
      await rovo.open({
        type: 'forge',
        agentKey: 'deal-desk-agent',
        agentName: 'Deal Desk Verifier',
        prompt: `Run Phase 0 context verification for ${targetIssue} using health-check-context.`
      });
    } catch (err) {
      setRovoFeedback(
        err instanceof Error
          ? `Rovo handoff unavailable: ${err.message}`
          : 'Unable to open Rovo Chat on this site.'
      );
    }
  };

  return (
    <div
      style={{
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif',
        color: '#172B4D',
        padding: '12px',
        fontSize: '13px',
        lineHeight: 1.45
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '8px',
          flexWrap: 'wrap',
          marginBottom: '12px'
        }}
      >
        <div>
          <strong style={{ fontSize: '14px' }}>Deal Desk &amp; RFP Verifier — Phase 0 Diagnostics</strong>
          {data?.issueKey && (
            <div style={{ color: '#5E6C84', fontSize: '12px' }}>
              Issue: <code>{data.issueKey}</code>
              {data.jira.issueSummary ? ` — ${data.jira.issueSummary}` : ''}
            </div>
          )}
        </div>
        {data && <StatusBadge label={data.overallStatus} />}
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={() => void runDiagnostics()}
          disabled={loading}
          style={{
            padding: '6px 12px',
            borderRadius: '4px',
            border: 'none',
            backgroundColor: '#0052CC',
            color: '#FFFFFF',
            fontWeight: 600,
            cursor: loading ? 'not-allowed' : 'pointer'
          }}
        >
          {loading ? 'Running Checks...' : 'Re-run Diagnostics'}
        </button>

        <button
          type="button"
          onClick={() => void handleOpenRovo()}
          style={{
            padding: '6px 12px',
            borderRadius: '4px',
            border: '1px solid #DFE1E6',
            backgroundColor: '#F4F5F7',
            color: '#172B4D',
            fontWeight: 600,
            cursor: 'pointer'
          }}
        >
          Test Rovo Agent Handoff
        </button>
      </div>

      {errorMsg && (
        <div
          style={{
            padding: '10px',
            borderRadius: '4px',
            backgroundColor: '#FFEBE6',
            color: '#BF2600',
            marginBottom: '10px'
          }}
        >
          {errorMsg}
        </div>
      )}

      {rovoFeedback && (
        <div
          style={{
            padding: '10px',
            borderRadius: '4px',
            backgroundColor: '#FFFAE6',
            color: '#974F0C',
            marginBottom: '10px'
          }}
        >
          {rovoFeedback}
        </div>
      )}

      {data && (
        <div style={{ display: 'grid', gap: '8px' }}>
          <ProbeCard
            title="1. Jira REST API (api.asUser)"
            status={data.jira.status}
            latencyMs={data.jira.latencyMs}
            detail={data.jira.detail}
            errorCode={data.jira.errorCode}
          />
          <ProbeCard
            title="2. Teamwork Graph API (Curated GraphQL)"
            status={data.teamworkGraph.status}
            latencyMs={data.teamworkGraph.latencyMs}
            detail={data.teamworkGraph.detail}
            errorCode={data.teamworkGraph.errorCode}
          />
          <ProbeCard
            title="3. Forge SQL (TiDB/MySQL)"
            status={data.forgeSql.status}
            latencyMs={data.forgeSql.latencyMs}
            detail={data.forgeSql.detail}
            errorCode={data.forgeSql.errorCode}
          />
          <div style={{ color: '#6B778C', fontSize: '11px' }}>
            Last checked: {data.checkedAt}
          </div>
        </div>
      )}
    </div>
  );
}

function ProbeCard({
  title,
  status,
  latencyMs,
  detail,
  errorCode
}: {
  title: string;
  status: string;
  latencyMs: number;
  detail: string;
  errorCode: string | null;
}) {
  return (
    <div
      style={{
        border: '1px solid #DFE1E6',
        borderRadius: '6px',
        padding: '10px',
        backgroundColor: '#FFFFFF'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>{title}</strong>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ color: '#6B778C', fontSize: '11px' }}>{latencyMs} ms</span>
          <StatusBadge label={status} />
        </div>
      </div>
      <div style={{ marginTop: '4px', color: '#42526E' }}>{detail}</div>
      {errorCode && (
        <div style={{ marginTop: '4px', color: '#974F0C', fontSize: '11px' }}>
          Code: <code>{errorCode}</code>
        </div>
      )}
    </div>
  );
}
