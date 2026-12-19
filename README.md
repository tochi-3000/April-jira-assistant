# Deal Desk & RFP Verifier (`April`)

**Context-aware, zero-LLM-cost RFP verification built 100% on Atlassian Forge (Runs on Atlassian).**

Deal Desk & RFP Verifier helps Sales, Security, and Engineering teams turn messy enterprise RFP spreadsheets into grounded, citation-backed responses directly inside Jira — while deterministically catching impossible roadmap delivery promises before they become contractual commitments.

- **Hackathon:** Codegeist 2026
- **Primary Track:** Business Teams
- **Bonus Track:** Best Teamwork Graph Integration
- **Platform:** Atlassian Forge (`nodejs22.x`) · Forge SQL (TiDB/MySQL) · `@forge/events` · Atlassian Rovo (`rovo:agent`, `rovo:skill`, `rovo:mcp`) · Teamwork Graph · Loom

> **For Judges:** Go from a blank Atlassian site to a working 10-row demo in **under 2 minutes with zero CLI commands** using the 1-click **Load Sample Deal Desk Scenario** button. See [JUDGE_TESTING_GUIDE.md](JUDGE_TESTING_GUIDE.md).

---

## Key Capabilities

1. **Async RFP Ingestion (`@forge/events`)**: Upload `.csv` or `.xlsx` questionnaires directly from the Jira Issue Panel (or pick existing Jira attachments). Bounded parsing (5 MB, 250 rows), header auto-mapping, deterministic deadline extraction (`2027-01-18`, `Q1 2027`, etc.), and chunked Forge SQL inserts keep ingestion well below Forge timeouts.
2. **Resilient Context Provider (Teamwork Graph + Loom + REST Fallback)**: Queries curated Teamwork Graph GraphQL operations (`objects`, `jiraWorkItemHierarchy`, `jiraWorkItemGoals`, `atlassianUserContent`, `atlassianUserCreatedLoomVideos`, `confluencePageOwners`) with word-boundary relevance filtering. Automatically detects silent omissions and degrades cleanly to Jira JQL + Confluence CQL + v2 storage passage extraction (`GET /wiki/api/v2/pages/{id}?body-format=storage`) when preview graph scopes are restricted.
3. **Deterministic Guardrail Engine (Never Delegated to LLMs)**:
   - **Roadmap Conflict Engine** (`src/domain/conflictEngine.ts`): Compares buyer `requested_date` against `max(epic.dueDate, sprint.endDate, goal.targetDate)` and flags exact day overruns (`+90 days late`) and `UNSCHEDULED_ROADMAP_RISK` items.
   - **Objective Confidence Scorer** (`src/domain/confidenceScorer.ts`): Server-side 0–100 rubric factoring source type, corroboration, freshness decay (`>180d`, `>365d`), zero-citation forced `LOW`, and conflict caps (`max 59 / MEDIUM`).
4. **Zero-Cost AI Orchestration (`rovo:agent`, `rovo:skill`) & Read-Only MCP (`rovo:mcp`)**: Rovo drafts grounded answers in batches inside strict `<untrusted_rfp_row>` XML delimiters, validates every cited ARI against retrieved evidence, escalates ungrounded questions to domain SMEs with a 60-second Loom recording prompt, and closes the loop via **Re-sync Loom Answer**. Developers in Cursor, Claude Code, or Gemini CLI can query active deal commitments blocked by an Epic over `rovo:mcp`.
5. **Human Sign-Off & Formula-Sanitized Export**: Native Jira Custom UI (`@atlaskit/tokens`, Light/Dark mode) with inline editing, optimistic concurrency locking (`version`), full `approval_audit_log` drawer, and CWE-1236 CSV formula neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`).

---

## Architecture

```mermaid
flowchart TD
    UI["Jira Custom UI Panel (React + Vite + Atlaskit Tokens)"]
    ROVO["Atlassian Rovo Sidebar Agent (deal-desk-agent + rfp-triage skill)"]
    MCP["External IDE / CLI Clients (Cursor, Claude Code, Gemini CLI)"]

    RES["Forge UI-Only Resolvers (Approve, Export, Seed Demo, Scan, Resync)"]
    ACT["Forge Actions (get-rfp-batch, retrieve-grounded-context, save-rfp-draft, escalate-question-to-sme, check-deal-commitments)"]
    RMCP["rovo:mcp Read-Only Surface (GET actions only)"]
    EVT["@forge/events Queues (rfp-parse-queue, schema-migration-queue)"]

    SQL["Forge SQL (TiDB/MySQL) — 4 Tables + Evidence Store + Optimistic Locking"]
    PROV["Resilient Context Provider (api.asUser() + Relevance Filter)"]
    TWG["Primary: Teamwork Graph (Jira, Confluence, Goals, Loom Transcripts)"]
    REST["Fallback / Enrichment: Jira JQL + Confluence CQL + v2 Storage Passage Extractor"]
    GUARD["Deterministic Guardrails (Conflict Engine + Confidence Scorer)"]

    UI --> RES
    UI -. "rovo.open()" .-> ROVO
    ROVO --> ACT
    MCP --> RMCP
    RMCP --> ACT

    RES --> EVT
    RES --> SQL
    RES --> PROV
    RES --> GUARD

    ACT --> SQL
    ACT --> PROV
    ACT --> GUARD

    EVT --> SQL
    PROV --> TWG
    PROV --> REST
```

---

## Production Safeguards

| Safeguard | Implementation |
|---|---|
| **Runs on Atlassian** | 100% hosted on Forge (`nodejs22.x`, Forge SQL, Forge Events, Rovo) — zero external servers, zero egress, zero external LLM API spend. |
| **Strict `api.asUser()` ACLs** | Every Jira, Confluence, Loom, and Teamwork Graph call runs under the acting user's permissions (never `api.asApp()`). |
| **Hard AI Privilege Boundary** | `approveRow`, `bulkApproveRows`, `exportApprovedSpreadsheet`, and `seedDemoScenario` are UI-only resolvers — unreachable by Rovo or MCP. |
| **Prompt-Injection Isolation** | Untrusted spreadsheet text is wrapped in escaped `<untrusted_rfp_row>` XML delimiters; `save-rfp-draft` verifies every cited ARI against retrieved evidence. |
| **Confluence Scope Transparency** | `write:page:confluence` (with `read:space:confluence` / `read:page:confluence`) is used solely by the human-confirmed (`confirm: true`) 1-click Demo Seeder. |
| **SQL Injection & Concurrency Safety** | Parameterized `sql.prepare().bindParams()` exclusively; optimistic row locking (`WHERE id = ? AND version = ?`) blocks silent two-tab overwrites. |
| **CSV Formula Injection Defense** | Neutralizes cells beginning with `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading single quote (`'`). |
| **Structured Observability** | Single-line JSON logs with PII/email redaction and payload truncation to respect Forge log ceilings. |

---

## Documentation & Submission Artifacts

- **[JUDGE_TESTING_GUIDE.md](JUDGE_TESTING_GUIDE.md)** — <2-minute clean-site judge walkthrough, MCP query example, and degradation matrix.
- **[PRIVACY.md](PRIVACY.md)** — Runs on Atlassian privacy policy, Forge SQL data inventory, and `accountId` declaration.
- **[docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md)** — Timed `<5-minute` YouTube demo script mapped to all five Codegeist judging criteria.
- **[docs/DEVPOST_SUBMISSION.md](docs/DEVPOST_SUBMISSION.md)** — Copy-paste-ready Devpost submission draft and checklist.

---

## Local Verification

```bash
npm install
npm run typecheck       # Strict TypeScript (strict + noUncheckedIndexedAccess) — 0 errors
npm run build:ui        # Vite + React Custom UI production bundle
npm test                # 7 Vitest suites, 65 tests passing
npm run test:coverage   # 100% Stmts/Branch/Funcs/Lines on conflictEngine.ts & confidenceScorer.ts
npm run lint:forge      # Forge manifest & module validation — 0 errors
```

Current production deployment: **v`2.3.0`** (cross-context `jira: required: true`, `confluence: required: false`; eligible for **Runs on Atlassian**).
