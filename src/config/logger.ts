export type LogLevel = 'info' | 'warn' | 'error';

export interface LogContext {
  issueKey?: string | null;
  runId?: string | null;
  durationMs?: number;
  errorCode?: string | null;
  [key: string]: unknown;
}

const MAX_STRING_LENGTH = 512;
const MAX_KEYS = 20;
const MAX_LINE_BYTES = 4096;

const SENSITIVE_KEY_PATTERN = /(password|secret|token|authorization|cookie|apikey|api_key|email)/i;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function sanitizeString(value: string): string {
  const masked = value.replace(EMAIL_PATTERN, '[redacted-email]');
  return masked.length > MAX_STRING_LENGTH
    ? `${masked.slice(0, MAX_STRING_LENGTH)}...[truncated]`
    : masked;
}

function extractSqlDebugForLog(contextValue: unknown): Record<string, unknown> | null {
  if (!contextValue || typeof contextValue !== 'object') {
    return null;
  }

  const ctx = contextValue as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof ctx.queryType === 'string' && ctx.queryType.length > 0) {
    out.queryType = sanitizeString(ctx.queryType);
  }

  if (ctx.debug && typeof ctx.debug === 'object') {
    const debug = ctx.debug as Record<string, unknown>;
    if (typeof debug.code === 'string' || typeof debug.code === 'number') {
      out.code = typeof debug.code === 'string' ? sanitizeString(debug.code) : debug.code;
    }
    if (typeof debug.errno === 'number' || typeof debug.errno === 'string') {
      out.errno = typeof debug.errno === 'string' ? sanitizeString(debug.errno) : debug.errno;
    }
    if (typeof debug.sqlState === 'string' && debug.sqlState.length > 0) {
      out.sqlState = sanitizeString(debug.sqlState);
    }
    if (typeof debug.sqlMessage === 'string' && debug.sqlMessage.length > 0) {
      out.sqlMessage = sanitizeString(debug.sqlMessage);
    }
    if (typeof debug.message === 'string' && debug.message.length > 0) {
      out.message = sanitizeString(debug.message);
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

function serializeErrorForLog(error: Error, depth = 0): Record<string, unknown> {
  const serialized: Record<string, unknown> = {
    name: error.name,
    message: sanitizeString(error.message)
  };

  const rec = error as unknown as Record<string, unknown>;

  if (typeof rec.code === 'string' && rec.code.length > 0) {
    serialized.code = sanitizeString(rec.code);
  } else if (typeof rec.code === 'number') {
    serialized.code = rec.code;
  }

  if (rec.responseDetails && typeof rec.responseDetails === 'object') {
    const details = rec.responseDetails as Record<string, unknown>;
    const sanitizedDetails: Record<string, unknown> = {};
    if (typeof details.status === 'number' || typeof details.status === 'string') {
      sanitizedDetails.status =
        typeof details.status === 'string' ? sanitizeString(details.status) : details.status;
    }
    if (typeof details.statusText === 'string' && details.statusText.length > 0) {
      sanitizedDetails.statusText = sanitizeString(details.statusText);
    }
    if (details.traceId === null || typeof details.traceId === 'string') {
      sanitizedDetails.traceId =
        typeof details.traceId === 'string' ? sanitizeString(details.traceId) : null;
    }
    if (Object.keys(sanitizedDetails).length > 0) {
      serialized.responseDetails = sanitizedDetails;
    }
  }

  const sqlDebug = extractSqlDebugForLog(rec.context);
  if (sqlDebug) {
    serialized.sqlDebug = sqlDebug;
  }

  if (depth < 2 && rec.cause instanceof Error) {
    serialized.cause = serializeErrorForLog(rec.cause, depth + 1);
  }

  return serialized;
}

/**
 * Redacts sensitive fields/emails, truncates long strings, and bounds context
 * keys so structured logs stay well within Forge's 100-line / 200 KB limits.
 */
export function sanitizeLogContext(context?: LogContext): Record<string, unknown> {
  if (!context) {
    return {};
  }

  const sanitized: Record<string, unknown> = {};
  const entries = Object.entries(context).slice(0, MAX_KEYS);

  for (const [key, value] of entries) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = '[redacted]';
    } else if (typeof value === 'string') {
      sanitized[key] = sanitizeString(value);
    } else if (value instanceof Error) {
      sanitized[key] = serializeErrorForLog(value);
    } else if (
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value === null
    ) {
      sanitized[key] = value;
    } else if (value === undefined) {
      continue;
    } else {
      try {
        const serialized = JSON.stringify(value);
        if (!serialized) {
          sanitized[key] = value;
        } else {
          const masked = serialized.replace(EMAIL_PATTERN, '[redacted-email]');
          if (masked.length > MAX_STRING_LENGTH) {
            sanitized[key] = `${masked.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
          } else if (masked !== serialized) {
            sanitized[key] = JSON.parse(masked);
          } else {
            sanitized[key] = value;
          }
        }
      } catch {
        sanitized[key] = '[unserializable]';
      }
    }
  }

  return sanitized;
}

/**
 * Formats a compact single-line JSON log record and enforces a hard 4 KB byte cap.
 */
export function formatLogLine(
  level: LogLevel,
  event: string,
  context?: LogContext
): string {
  const timestamp = new Date().toISOString();
  const sanitized = sanitizeLogContext(context);
  const line = JSON.stringify({
    timestamp,
    level,
    event,
    ...sanitized
  });

  if (Buffer.byteLength(line, 'utf8') <= MAX_LINE_BYTES) {
    return line;
  }

  const fallbackEnvelope: Record<string, unknown> = {
    timestamp,
    level,
    event: sanitizeString(event),
    truncated: true
  };

  if ('issueKey' in sanitized) {
    fallbackEnvelope.issueKey = sanitized.issueKey;
  }
  if ('runId' in sanitized) {
    fallbackEnvelope.runId = sanitized.runId;
  }
  if ('durationMs' in sanitized) {
    fallbackEnvelope.durationMs = sanitized.durationMs;
  }
  if ('errorCode' in sanitized) {
    fallbackEnvelope.errorCode = sanitized.errorCode;
  }

  return JSON.stringify(fallbackEnvelope);
}

function emit(level: LogLevel, event: string, context?: LogContext): void {
  const line = formatLogLine(level, event, context);

  // Route through console.* so Forge's Node 22 runtime wrapper captures logs for `forge logs`.
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.info(line);
  }
}

export const logger = {
  info: (event: string, context?: LogContext): void => emit('info', event, context),
  warn: (event: string, context?: LogContext): void => emit('warn', event, context),
  error: (event: string, context?: LogContext): void => emit('error', event, context)
};
