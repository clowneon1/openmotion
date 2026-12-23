// Drizzle 0.45 wraps driver failures in DrizzleQueryError, whose message and stack
// embed the SQL text and bound parameters. Logs and CLI output must not carry those,
// so database query failures are reduced to their SQLSTATE and a fixed message.

import { DrizzleQueryError } from 'drizzle-orm/errors';

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

export interface SafeDatabaseError {
  name: 'DatabaseQueryError';
  code?: string;
  message: 'Database query failed';
}

export function isDatabaseQueryError(value: unknown): value is Error {
  return value instanceof DrizzleQueryError;
}

// node-postgres reports SQLSTATE on its DatabaseError. Other errors with a 5-letter
// code (for example Node's EPERM) must not be reported as database codes.
function driverSqlState(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || cause.constructor.name !== 'DatabaseError') return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && SQLSTATE_PATTERN.test(code) ? code : undefined;
}

export function safeDatabaseError(value: Error): SafeDatabaseError {
  const code = driverSqlState((value as { cause?: unknown }).cause);
  return {
    name: 'DatabaseQueryError',
    ...(code ? { code } : {}),
    message: 'Database query failed',
  };
}
