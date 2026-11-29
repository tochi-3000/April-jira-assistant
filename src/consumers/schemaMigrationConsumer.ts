import {
  AsyncEvent,
  InvocationError,
  InvocationErrorCode,
  PushEvent,
  PushResult,
  Queue
} from '@forge/events';
import { logger } from '../config/logger';
import {
  ensureMigrated,
  MigrationRunnerLike,
  runSchemaMigrations,
  SCHEMA_MIGRATION_QUEUE_KEY
} from '../db/migrations';

export type SchemaMigrationEventBody = {
  triggerEvent: string;
  enqueuedAt: string;
};

export interface MigrationQueueLike {
  push(
    events:
      | PushEvent<SchemaMigrationEventBody>
      | PushEvent<SchemaMigrationEventBody>[]
  ): Promise<PushResult>;
}

export interface LifecycleTriggerEvent {
  eventType?: string;
  [key: string]: unknown;
}

export interface LifecycleTriggerOptions {
  queue?: MigrationQueueLike;
  runner?: MigrationRunnerLike;
}

export interface MigrationConsumerOptions {
  runner?: MigrationRunnerLike;
}

function createDefaultQueue(): MigrationQueueLike {
  return new Queue<SchemaMigrationEventBody>({ key: SCHEMA_MIGRATION_QUEUE_KEY });
}

/**
 * Enqueues a serialized schema migration job on `schema-migration-queue`.
 */
export async function enqueueSchemaMigration(
  triggerEvent: string,
  queue: MigrationQueueLike = createDefaultQueue()
): Promise<PushResult> {
  return queue.push({
    body: {
      triggerEvent,
      enqueuedAt: new Date().toISOString()
    },
    concurrency: {
      key: 'schema-migration',
      limit: 1
    }
  });
}

/**
 * Trigger handler for `avi:forge:installed:app` and `avi:forge:upgraded:app`.
 * Enqueues async migration execution and falls back to inline migration if queueing fails.
 */
export async function handleLifecycleMigrationTrigger(
  event: LifecycleTriggerEvent | unknown,
  options?: LifecycleTriggerOptions
): Promise<{ mode: 'queued' | 'inline_fallback'; jobId?: string; applied?: string[] }> {
  const startedAt = Date.now();
  const rawEventType =
    event && typeof event === 'object' && 'eventType' in event
      ? (event as LifecycleTriggerEvent).eventType
      : undefined;
  const triggerEvent =
    typeof rawEventType === 'string' && rawEventType.trim().length > 0
      ? rawEventType.trim()
      : 'lifecycle';

  try {
    const pushResult = await enqueueSchemaMigration(triggerEvent, options?.queue);
    logger.info('lifecycle_migration_enqueued', {
      triggerEvent,
      jobId: pushResult.jobId,
      durationMs: Date.now() - startedAt
    });
    return { mode: 'queued', jobId: pushResult.jobId };
  } catch (error) {
    logger.warn('lifecycle_migration_enqueue_failed_fallback', {
      triggerEvent,
      errorCode: 'MIGRATION_ENQUEUE_FAILED',
      durationMs: Date.now() - startedAt,
      error
    });

    const applied = await ensureMigrated(options?.runner);
    return { mode: 'inline_fallback', applied };
  }
}

/**
 * Async consumer for `schema-migration-queue` (timeoutSeconds: 900).
 * Runs idempotent DDL migrations and requests controlled retries on transient failures.
 */
export async function handleSchemaMigrationConsumer(
  event: AsyncEvent<SchemaMigrationEventBody>,
  options?: MigrationConsumerOptions
): Promise<void | InvocationError> {
  const startedAt = Date.now();
  const triggerEvent = event?.body?.triggerEvent ?? 'unknown';

  try {
    const result = await runSchemaMigrations(options?.runner);
    logger.info('schema_migration_consumer_succeeded', {
      jobId: event?.jobId ?? null,
      eventId: event?.eventId ?? null,
      triggerEvent,
      appliedCount: result.applied.length,
      durationMs: Date.now() - startedAt
    });
    return;
  } catch (error) {
    logger.error('schema_migration_consumer_retry_requested', {
      jobId: event?.jobId ?? null,
      eventId: event?.eventId ?? null,
      triggerEvent,
      errorCode: 'SQL_MIGRATION_RETRY',
      durationMs: Date.now() - startedAt,
      error
    });
    return new InvocationError({
      retryAfter: 15,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST
    });
  }
}
