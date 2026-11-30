import { migrationRunner } from '@forge/sql';
import { logger } from '../config/logger';
import { SqlExecutor } from './types';

export const SCHEMA_MIGRATION_QUEUE_KEY = 'schema-migration-queue';

export interface MigrationVersionRecord {
  id: number;
  name: string;
  migratedAt: Date;
}

export interface MigrationRunnerLike {
  enqueue(name: string, statement: string): MigrationRunnerLike;
  list(): Promise<MigrationVersionRecord[]>;
  run(): Promise<string[]>;
}

export interface SchemaMigrationDefinition {
  readonly name: string;
  readonly statement: string;
}

/**
 * Single-statement Forge SQL (TiDB/MySQL) DDL definitions.
 * Foreign keys are intentionally omitted because Forge SQL does not support native FKs;
 * referential cleanup is enforced by RfpRepository.deleteRunCascade().
 */
export const SCHEMA_MIGRATIONS: ReadonlyArray<SchemaMigrationDefinition> = [
  {
    name: 'v001_create_rfp_runs',
    statement: `
      CREATE TABLE IF NOT EXISTS rfp_runs (
        id VARCHAR(36) PRIMARY KEY,
        issue_key VARCHAR(32) NOT NULL,
        idempotency_key VARCHAR(128) NOT NULL,
        attachment_id VARCHAR(64) NULL,
        file_name VARCHAR(255) NOT NULL,
        status ENUM('PARSING','READY','DRAFTING','APPROVED','FAILED') NOT NULL DEFAULT 'PARSING',
        twg_health ENUM('GRAPH_ACTIVE','GRAPH_PARTIAL','FALLBACK_MODE') NOT NULL DEFAULT 'FALLBACK_MODE',
        total_rows INT NOT NULL DEFAULT 0,
        error_message VARCHAR(512) NULL,
        created_by VARCHAR(128) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_rfp_runs_idempotency (idempotency_key),
        INDEX idx_rfp_runs_issue_created (issue_key, created_at)
      )
    `.trim()
  },
  {
    name: 'v002_create_rfp_questions',
    statement: `
      CREATE TABLE IF NOT EXISTS rfp_questions (
        id VARCHAR(36) PRIMARY KEY,
        run_id VARCHAR(36) NOT NULL,
        row_index INT NOT NULL,
        category VARCHAR(128) NULL,
        question_text TEXT NOT NULL,
        requested_date DATE NULL,
        draft_answer TEXT NULL,
        confidence_level ENUM('HIGH','MEDIUM','LOW') NULL,
        confidence_score TINYINT UNSIGNED NULL,
        conflict_flag BOOLEAN NOT NULL DEFAULT FALSE,
        conflict_detail TEXT NULL,
        status ENUM('PENDING','DRAFTED','ESCALATED','APPROVED') NOT NULL DEFAULT 'PENDING',
        escalation_issue_key VARCHAR(32) NULL,
        escalation_sme_id VARCHAR(128) NULL,
        version INT NOT NULL DEFAULT 1,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_rfp_questions_run_row (run_id, row_index),
        INDEX idx_rfp_questions_run_status_row (run_id, status, row_index)
      )
    `.trim()
  },
  {
    name: 'v003_create_rfp_citations',
    statement: `
      CREATE TABLE IF NOT EXISTS rfp_citations (
        id VARCHAR(36) PRIMARY KEY,
        question_id VARCHAR(36) NOT NULL,
        run_id VARCHAR(36) NOT NULL,
        source_type ENUM('CONFLUENCE','LOOM','JIRA','GOAL') NOT NULL,
        source_ari VARCHAR(255) NOT NULL,
        source_url VARCHAR(512) NOT NULL,
        title VARCHAR(255) NOT NULL,
        excerpt TEXT NULL,
        timestamp_sec INT NULL,
        source_updated_at TIMESTAMP NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_rfp_citations_question (question_id),
        INDEX idx_rfp_citations_run (run_id)
      )
    `.trim()
  },
  {
    name: 'v004_create_approval_audit_log',
    statement: `
      CREATE TABLE IF NOT EXISTS approval_audit_log (
        id VARCHAR(36) PRIMARY KEY,
        run_id VARCHAR(36) NOT NULL,
        question_id VARCHAR(36) NOT NULL,
        actor_account_id VARCHAR(128) NOT NULL,
        action VARCHAR(64) NOT NULL,
        previous_status VARCHAR(32) NULL,
        new_status VARCHAR(32) NOT NULL,
        note VARCHAR(512) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_approval_audit_run_created (run_id, created_at),
        INDEX idx_approval_audit_question_created (question_id, created_at)
      )
    `.trim()
  },
  {
    name: 'v005_add_blocking_item_key_to_questions',
    statement: 'ALTER TABLE rfp_questions ADD COLUMN blocking_item_key VARCHAR(32) NULL'
  },
  {
    name: 'v006_add_blocking_item_key_index',
    statement: 'CREATE INDEX idx_rfp_questions_blocking_item ON rfp_questions (blocking_item_key)'
  },
  {
    name: 'v007_add_citations_source_ari_index',
    statement: 'CREATE INDEX idx_rfp_citations_source_ari ON rfp_citations (source_ari)'
  },
  {
    name: 'v008_create_rfp_retrieved_evidence',
    statement: `
      CREATE TABLE IF NOT EXISTS rfp_retrieved_evidence (
        id VARCHAR(36) PRIMARY KEY,
        question_id VARCHAR(36) NOT NULL,
        run_id VARCHAR(36) NOT NULL,
        source_type ENUM('CONFLUENCE','LOOM','JIRA','GOAL') NOT NULL,
        source_ari VARCHAR(255) NOT NULL,
        source_url VARCHAR(512) NOT NULL,
        title VARCHAR(255) NOT NULL,
        excerpt TEXT NULL,
        timestamp_sec INT NULL,
        source_updated_at TIMESTAMP NULL,
        retrieved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_retrieved_evidence_question_ari (question_id, source_ari),
        INDEX idx_retrieved_evidence_run (run_id)
      )
    `.trim()
  }
];

const SCHEMA_VERSION_TABLE_CREATE_QUERY =
  'CREATE TABLE IF NOT EXISTS __migrations (id BIGINT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(255) NOT NULL, migratedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);';
const LIST_MIGRATIONS_QUERY = 'SELECT id, name, migratedAt FROM __migrations;';
const INSERT_SCHEMA_VERSION_QUERY = 'INSERT INTO __migrations (name) VALUES (?);';

/**
 * Creates a MigrationRunnerLike backed by any SqlExecutor using the same
 * `__migrations` checkpoint protocol as `@forge/sql`'s `migrationRunner`.
 */
export function createSqlMigrationRunner(executor: SqlExecutor): MigrationRunnerLike {
  const enqueued: SchemaMigrationDefinition[] = [];

  const runner: MigrationRunnerLike = {
    enqueue(name: string, statement: string): MigrationRunnerLike {
      if (!enqueued.some((migration) => migration.name === name)) {
        enqueued.push({ name, statement });
      }
      return runner;
    },

    async list(): Promise<MigrationVersionRecord[]> {
      const result = await executor.executeDDL<{
        id: number;
        name: string;
        migratedAt: string | Date;
      }>(LIST_MIGRATIONS_QUERY);

      return result.rows.map((row) => ({
        id: Number(row.id),
        name: String(row.name),
        migratedAt: row.migratedAt instanceof Date ? row.migratedAt : new Date(row.migratedAt)
      }));
    },

    async run(): Promise<string[]> {
      await executor.executeDDL(SCHEMA_VERSION_TABLE_CREATE_QUERY);
      const previous = await runner.list();
      const appliedSet = new Set(previous.map((item) => item.name));
      const applied: string[] = [];

      for (const migration of enqueued) {
        if (appliedSet.has(migration.name)) {
          continue;
        }
        await executor.executeDDL(migration.statement);
        await executor.prepare(INSERT_SCHEMA_VERSION_QUERY).bindParams(migration.name).execute();
        applied.push(migration.name);
        appliedSet.add(migration.name);
      }

      return applied;
    }
  };

  return runner;
}

/**
 * Registers all Phase 1 DDL migrations onto the provided runner idempotently.
 */
export function registerMigrations(
  runner: MigrationRunnerLike = migrationRunner
): MigrationRunnerLike {
  for (const migration of SCHEMA_MIGRATIONS) {
    runner.enqueue(migration.name, migration.statement);
  }
  return runner;
}

/**
 * Executes pending schema migrations and emits structured telemetry.
 */
export async function runSchemaMigrations(
  runner: MigrationRunnerLike = migrationRunner
): Promise<{ applied: string[]; durationMs: number }> {
  const startedAt = Date.now();
  logger.info('forge_sql_migrations_started', {
    totalRegistered: SCHEMA_MIGRATIONS.length
  });

  try {
    registerMigrations(runner);
    const applied = await runner.run();
    const durationMs = Date.now() - startedAt;

    logger.info('forge_sql_migrations_completed', {
      appliedCount: applied.length,
      applied,
      durationMs
    });

    return { applied, durationMs };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    logger.error('forge_sql_migrations_failed', {
      errorCode: 'SQL_MIGRATION_FAILED',
      durationMs,
      error
    });
    throw error;
  }
}

let activeMigrations = new WeakMap<MigrationRunnerLike, Promise<string[]>>();

/**
 * Ensures schema migrations have run at least once per warm container lifecycle.
 * Concurrent callers share a single in-flight promise; transient failures reset
 * the guard so subsequent invocations can recover.
 */
export async function ensureMigrated(
  runner: MigrationRunnerLike = migrationRunner
): Promise<string[]> {
  const existing = activeMigrations.get(runner);
  if (existing) {
    return existing;
  }

  const migrationPromise = runSchemaMigrations(runner)
    .then((result) => result.applied)
    .catch((error) => {
      activeMigrations.delete(runner);
      throw error;
    });

  activeMigrations.set(runner, migrationPromise);
  return migrationPromise;
}

/**
 * Clears the warm-container migration cache. Intended solely for unit tests.
 */
export function resetMigrationGuardForTesting(): void {
  activeMigrations = new WeakMap<MigrationRunnerLike, Promise<string[]>>();
}
