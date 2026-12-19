# Privacy Policy — Deal Desk & RFP Verifier (`April`)

**Effective Date:** December 19, 2026  
**Publisher / Maintainer:** Tochukwu Francis Obieze  
**App Name:** Deal Desk & RFP Verifier (Atlassian Forge app: `April`)  
**Source & Support:** https://github.com/tochi-3000/April-jira-assistant/issues

---

## 1. Runs on Atlassian — Zero External Data Egress

Deal Desk & RFP Verifier is built **100% on Atlassian Forge** (`nodejs22.x`, Forge SQL, Forge Events, and Atlassian Rovo) and is eligible for the **Runs on Atlassian** program.

- **No external servers:** All application code and data processing run exclusively within Atlassian's cloud infrastructure.
- **No external LLM APIs:** AI drafting runs solely through Atlassian Rovo within your Atlassian site boundary.
- **No third-party egress or tracking:** No data is transmitted outside Atlassian Cloud, sold, shared with advertisers, or used to train external models.

---

## 2. Data Collected & Stored

All persistent app data is stored inside your site's tenant-isolated **Forge SQL** database (TiDB/MySQL hosted by Atlassian):

| Table | Purpose | Data Stored |
|---|---|---|
| `rfp_runs` | Questionnaire processing metadata | Issue key, attachment ID, file name, status, Teamwork Graph health state, row counts, creator `accountId`, timestamps |
| `rfp_questions` | Parsed RFP rows and drafts | Question text, category, requested date, draft answer, deterministic conflict details, objective confidence score, escalation issue key, assigned SME `accountId`, version |
| `rfp_citations` & `rfp_retrieved_evidence` | Verifiable source grounding | Atlassian ARIs, URLs, titles, short excerpts, Loom transcript timestamps, and source update timestamps |
| `approval_audit_log` | Human review & accountability trail | Run/question IDs, acting user `accountId`, action type, previous/new status, short audit note, timestamps |

### Personal Data Declaration
- The app stores **Atlassian `accountId` identifiers** (`created_by`, `escalation_sme_id`, `actor_account_id`) solely for workflow attribution, SME escalation, and audit logging.
- The app does **not** store passwords, payment details, email addresses, or external credentials.
- Structured application logs explicitly redact sensitive keys and inline email addresses and truncate oversized payloads.
- Because `accountId` values are retained in Forge SQL for longer than 24 hours, this app declares **Yes** for Atlassian's personal data storage declaration.

---

## 3. Permissions, Security & Access Controls

- **Strict `api.asUser()` Enforcement:** All Jira, Confluence, Loom, and Teamwork Graph API calls execute strictly under the currently authenticated user's permissions (`api.asUser()`), never `api.asApp()`. The app cannot read or modify content the invoking user cannot already access.
- **Hard AI Privilege Boundary:** Approval (`approveRow`, `bulkApproveRows`), spreadsheet export (`exportApprovedSpreadsheet`), and demo provisioning (`seedDemoScenario`) are **UI-only resolvers** — they are never registered as Rovo actions or MCP tools. Read-only MCP tools (`rovo:mcp`) cannot mutate site data.
- **Confluence Scope Transparency:** Granular Confluence scopes (`read:space:confluence`, `read:page:confluence`, `write:page:confluence`) are used solely by the **human-confirmed** (`confirm: true`) 1-click **Load Sample Deal Desk Scenario** helper to create two sample evaluation pages in an accessible space under the invoking user's permissions. Rovo and MCP have zero write access to Confluence.
- **Input & Output Hardening:** Uploaded RFP rows are bounded, parsed asynchronously, isolated with XML delimiters (`<untrusted_rfp_row>`) to mitigate prompt injection, stored exclusively via parameterized SQL queries, and escaped against spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) on export.

---

## 4. Data Retention, Deletion & Contact

- **Retention:** RFP runs, questions, citations, and audit logs remain in your tenant's Forge SQL database while the app is installed to preserve review history and auditability.
- **Deletion:**
  - Application-layer cascade deletion removes child citations, retrieved evidence, audit logs, and questions together with their parent run.
  - Uninstalling the app from your Atlassian site deletes Forge-hosted app storage in accordance with Atlassian Forge's data lifecycle policies.
- **Privacy Questions & Deletion Requests:** Open an issue at https://github.com/tochi-3000/April-jira-assistant/issues and include your site domain and approximate request date (do not post confidential RFP contents or credentials in public issues).
