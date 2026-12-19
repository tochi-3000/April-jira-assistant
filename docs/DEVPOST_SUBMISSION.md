# Devpost Submission Package — Codegeist 2026

Copy-paste-ready draft for **Deal Desk & RFP Verifier (`April`)**.  
Replace the two bracketed URL placeholders before clicking **Submit**.

---

## Submission Metadata

- **Project Title:** Deal Desk & RFP Verifier (`April`)
- **Tagline (1-liner):** Turn messy enterprise RFP spreadsheets into grounded, conflict-checked answers inside Jira — with zero external LLM cost and 100% Runs on Atlassian security.
- **Primary Track:** Business Teams
- **Bonus Track:** Best Teamwork Graph Integration
- **Public Video Link:** `[PASTE_PUBLIC_YOUTUBE_VIDEO_LINK]`
- **Production Sharing Install Link:** `[PASTE_PRODUCTION_SHARING_INSTALL_LINK]` *(do NOT regenerate after pasting)*
- **GitHub Repository:** https://github.com/tochi-3000/April-jira-assistant
- **Privacy Policy URL:** https://github.com/tochi-3000/April-jira-assistant/blob/master/PRIVACY.md
- **Customer Support Contact:** https://github.com/tochi-3000/April-jira-assistant/issues

---

## Inspiration

Every B2B enterprise deal eventually hits the same bottleneck: a buyer sends a 100-row Security, Privacy, and Architecture RFP spreadsheet with a tight deadline. Sales scrambles across Confluence pages, Jira roadmaps, and recorded Loom videos — often interrupting Security and Engineering repeatedly, or worse, promising a launch date that Engineering has not scheduled yet.

We wanted to eliminate that back-and-forth **directly inside Jira**, using the knowledge already connected by Atlassian's **Teamwork Graph**, without exporting sensitive buyer data to third-party servers or racking up external LLM API bills.

---

## What It Does

**Deal Desk & RFP Verifier** is a native Jira Issue Panel app (`Runs on Atlassian`) powered by **Forge SQL**, **`@forge/events`**, **Teamwork Graph**, **Loom transcripts**, and **Atlassian Rovo**:

- **Async CSV / XLSX Ingestion:** Upload a questionnaire directly from a Jira ticket (or select an existing attachment). `@forge/events` parses up to 250 rows asynchronously, auto-maps column variants, and extracts explicit deadlines (`2027-01-18`, `Q1 2027`) into Forge SQL.
- **Grounded Evidence Across Jira, Confluence & Loom:** Queries curated Teamwork Graph GraphQL operations under `api.asUser()` — pulling Confluence documentation, linked Jira Epics/Sprints/Goals, SME owners, and **timestamped Loom transcript clips** (`?t=<sec>`). If preview graph scopes are restricted on a site, a silent-omission detector degrades seamlessly to Jira JQL + Confluence CQL + Confluence REST v2 storage passage extraction.
- **Deterministic Guardrails (Never Left to LLM Math):**
  - **Roadmap Conflict Engine:** Flags exact day overruns (`+90 days late`) and unscheduled backlog risks whenever `max(epic.dueDate, sprint.endDate, goal.targetDate) > requested_date`.
  - **Objective Confidence Scorer:** Computes a server-side 0–100 score factoring source authority, corroboration, freshness decay (`>180d` / `>365d`), zero-citation forced `LOW`, and conflict caps (`max 59 / MEDIUM`).
- **Zero-Cost Rovo Triage & Loom Re-Sync Loop:** Rovo batches pending rows inside `<untrusted_rfp_row>` XML delimiters, validates every cited ARI against retrieved evidence, drafts responses at **$0 external LLM cost**, and escalates ungrounded questions (e.g., uncapped legal liability) to domain SMEs via Jira Subtasks containing a 60-second Loom recording prompt. Once the engineer pastes the Loom link, **Re-sync Loom Answer** pulls the transcript directly back into the row.
- **Read-Only Developer MCP (`rovo:mcp`):** Lets engineers in Cursor, Claude Code, or Gemini CLI ask *"Which active enterprise deals are blocked by our Enterprise SSO v2 epic?"* without leaving their IDE.
- **Human Sign-Off, Audit Trail & Safe Export:** Optimistic row locking (`version`) blocks silent two-tab overwrites, a read-only drawer tracks every action in `approval_audit_log`, and exported CSVs neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`).
- **<2-Minute Clean-Site Demo Seeder:** Judges on a blank site click **Load Sample Deal Desk Scenario** to idempotently provision 2 Confluence pages, 1 linked `+90d` conflicting Jira Epic, and a 10-row Enterprise RFP CSV (including prompt-injection and formula-injection test rows).

---

## How We Built It

- **Platform:** Atlassian Forge (`nodejs22.x`), **eligible for Runs on Atlassian** (zero external servers, zero egress).
- **Persistence:** Forge SQL (TiDB/MySQL) with 8 idempotent single-statement DDL migrations, parameterized `sql.prepare().bindParams()` queries, optimistic locking (`WHERE id = ? AND version = ?`), and application-layer cascade deletion.
- **Async Pipeline:** `@forge/events` queues (`schema-migration-queue`, `rfp-parse-queue`, `timeoutSeconds: 900`).
- **AI & MCP:** `rovo:agent` (`deal-desk-agent`), `rovo:skill` (`skills/rfp-triage/SKILL.md`), Zod-validated Forge `action` modules, and read-only `rovo:mcp` (`check-deal-commitments`, `retrieve-grounded-context`, `health-check-context`).
- **UI:** Forge Custom UI (React + TypeScript + Vite + `@atlaskit/tokens`) supporting Jira Light & Dark modes.

### Architecture Diagram *(export this Mermaid diagram as PNG for the Devpost gallery & closing video slide)*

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

## Challenges We Ran Into

1. **Forge SQL (TiDB/MySQL) Constraints:** No native foreign keys, strict 5s / 16 MB query ceilings, and literal `LIMIT/OFFSET` requirements. We built versioned single-statement DDL migrations, explicit child-to-parent cascade deletes, paginated queries, and `DUPLICATE_IDEMPOTENCY_KEY` handling.
2. **Teamwork Graph Silent Omissions & Curated Queries:** Missing `read:graph:*` scopes return HTTP `200` with empty arrays instead of errors. We replaced raw Cypher assumptions with verified curated GraphQL operations (`objects`, `jiraWorkItemHierarchy`, `jiraWorkItemGoals`, `atlassianUserContent`, `atlassianUserCreatedLoomVideos`, `confluencePageOwners`) and added a silent-omission detector with seamless REST fallback.
3. **Cross-Context Sharing Link Permissions (`403` on Clean Sites):** During clean-site smoke testing, our initial production sharing link connected only Jira, causing Confluence calls to return `403`. Adding `app.compatibility` (`jira: required: true`, `confluence: required: false`) and regenerating the sharing link enabled single-page Jira + Confluence installation for judges.
4. **False-Positive Graph Contamination on Net-New Questions:** Unconditionally hydrating every Jira Epic and Confluence page linked to a parent Deal Desk ticket caused a *Legal & Procurement* question (uncapped liability) to falsely inherit the SSO Epic conflict and unrelated Security pages. We added word-boundary keyword relevance filtering across `jiraWorkItemHierarchy` and `objects(ids: ...)` and tracked `twgRawNodesSeen` so ungrounded Legal questions cleanly score `LOW · 0/100` (`Requires SME verification`).
5. **Multi-Section Confluence Excerpts Under Least Privilege:** Confluence CQL search returned only the leading paragraph of multi-section pages and leaked raw `&amp;` entities. Rather than requesting the broad classic `read:confluence-content.all` scope, we enriched top matches using Confluence v2 `GET /wiki/api/v2/pages/{id}?body-format=storage` (already covered by `read:page:confluence`), decoded HTML entities, scored sections by word-boundary keyword overlap, and trimmed on word/sentence boundaries.

---

## Accomplishments That We're Proud Of

- **100% Runs on Atlassian** — zero external servers, zero egress, **$0 external LLM cost**.
- **Security-First AI Boundaries** — `approveRow`, `bulkApproveRows`, `exportApprovedSpreadsheet`, and `seedDemoScenario` are structurally unreachable by Rovo or MCP. `write:page:confluence` is used solely by the human-confirmed (`confirm: true`) 1-click Demo Seeder under `api.asUser()`.
- **Verified Quality** — **7 Vitest suites, 65/65 passing tests**, strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`), **100% coverage** on `conflictEngine.ts` and `confidenceScorer.ts`, and live clean-site validation on `clean-test-dealdesk.atlassian.net` (`production` v`2.3.0`).
- **Frictionless Judge Experience** — goes from install link to a populated 10-row demo in under 2 minutes with zero CLI setup.

---

## What We Learned

- Clean-site testing with a real production sharing link catches edge cases (like `app.compatibility`, `write:page:confluence` consent clarity, and real multi-section CQL snippets) that dev-site installs never surface.
- Pairing **deterministic TypeScript guardrails** with **Inversion-of-Control Rovo orchestration** delivers far more trustworthy enterprise automation than trusting an LLM with date math, citation fabrication checks, or approval state.

---

## What's Next

- Native `.xlsx` workbook export (in addition to formula-sanitized `.csv`) with styled conflict/confidence tabs.
- Automated Loom webhook/event listeners to trigger Loom transcript re-sync without clicking **Re-sync Loom Answer**.
- Org-wide Deal Desk commitment dashboards highlighting every active enterprise RFP impacted when an engineering Epic slips.

---

## Built With

`atlassian-forge` · `forge-sql` · `forge-events` · `rovo` · `rovo-mcp` · `teamwork-graph` · `loom` · `jira` · `confluence` · `typescript` · `react` · `vite` · `atlaskit` · `zod` · `vitest`

---

## Quick Judge Testing Instructions (Paste Into Devpost "Try It Out")

1. Open the production sharing install link (`[PASTE_PRODUCTION_SHARING_INSTALL_LINK]`) and install on a test Atlassian site (confirm both **Jira** and **Confluence** are selected).
2. Open any Jira issue → open the **Deal Desk & RFP Verifier** panel → click **Allow access**.
3. Click **Load Sample Deal Desk Scenario** → **Confirm & Load Sample Scenario**. (Provisions 2 Confluence pages, 1 linked `+90d` conflicting Jira Epic, and parses a 10-row Enterprise RFP CSV in ~1s; safe to re-click without duplicates.)
4. Click **Draft Pending with Rovo** (or if Rovo is disabled on your site, click **Run Deterministic Context & Conflict Scan** in the fallback banner).
5. Inspect:
   - Exact Confluence section citations & zero `&amp;` artifacts (Rows #1, #2, #5, #6, #8).
   - Red **+90d / +75d Roadmap Conflict** callout capped at `MEDIUM · 59/100` (Rows #3 & #4).
   - Clean `LOW · 0/100` (`Requires SME verification`) on net-new Legal Row #7 → click **Escalate to SME** to create a Jira Subtask with the 60-second Loom prompt.
   - Prompt-injection immunity on Row #9 (stays unapproved with zero fabricated citations).
   - Two-tab optimistic lock conflict rejection (`CONFLICT_STALE_VERSION`) and **Export Approved Spreadsheet** showing neutralized `'=HYPERLINK(...)` on Row #10.

Full guide: https://github.com/tochi-3000/April-jira-assistant/blob/master/JUDGE_TESTING_GUIDE.md

---

## Final Devpost Pre-Submit Checklist

- [ ] Confirm GitHub repo `tochi-3000/April-jira-assistant` is **Public** and `PRIVACY.md` loads cleanly in an incognito tab.
- [ ] Record & upload the `<5:00` demo video following [DEMO_SCRIPT.md](DEMO_SCRIPT.md) and paste its URL above.
- [ ] Paste the **latest** production sharing install link (do NOT regenerate it after saving).
- [ ] Export the Mermaid Architecture Diagram above as a clean PNG and attach it to the Devpost media gallery + video closing slide.
- [ ] Capture 2–3 crisp screenshots from `clean-test-dealdesk.atlassian.net`: (1) Header + Red `+90d` Conflict Banner, (2) Clean Legal Row #7 + SME Escalation Subtask, (3) Audit Trail Drawer / Exported CSV.
- [ ] Double-check tracks selected on Devpost: **Business Teams** + bonus **Best Teamwork Graph Integration**.
