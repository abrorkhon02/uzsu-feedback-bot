import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger };

// Logging rules: no update objects, user ids, chat ids, usernames or
// message text are ever passed to the logger. The redaction list below is a
// second line of defence for a field that slips through by mistake.
export const REDACT_PATHS = [
  'update',
  'ctx',
  'message',
  'msg_text',
  'text',
  'from',
  'chat',
  'user',
  'userId',
  'chatId',
  'telegramUserId',
  'username',
  'displayName',
  'first_name',
  'last_name',
  'payload',
  'description',
  'err.message',
  'err.stack',
  'err.description',
  'err.payload',
  'error.message',
  'error.stack',
  '*.update',
  '*.message',
  '*.text',
  '*.from',
  '*.chat',
  '*.user',
  '*.userId',
  '*.chatId',
  '*.telegramUserId',
  '*.username',
  '*.displayName',
  '*.first_name',
  '*.last_name',
  '*.payload',
  '*.description',
];

export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: undefined,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    serializers: { err: errorSummary, error: errorSummary },
  };
  return destination ? pino(options, destination) : pino(options);
}

export interface ErrorSummary {
  name: string;
  code?: string | number;
}

/**
 * Name and code of an error, and nothing else. Error messages are dropped
 * because Telegram and database errors can quote chat ids or values.
 */
export function errorSummary(error: unknown): ErrorSummary {
  if (!error || typeof error !== 'object') return { name: typeof error };
  const record = error as Record<string, unknown>;
  const name =
    typeof record.name === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(record.name)
      ? record.name
      : 'Error';
  const rawCode = record.error_code ?? record.code;
  const summary: ErrorSummary = { name };
  if (typeof rawCode === 'number') summary.code = rawCode;
  else if (typeof rawCode === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(rawCode)) {
    summary.code = rawCode;
  }
  return summary;
}

/** Logs an error by name and code only. */
export function logError(logger: Logger, error: unknown, event: string): void {
  logger.error({ err: errorSummary(error) }, event);
}
