// Drizzle 0.45 wraps driver failures in DrizzleQueryError, whose message and stack
// embed the SQL text and bound parameters. Anything that logs, returns or persists an
// error must not carry those. A failed query is reduced to a fixed message plus safe
// diagnostics about its cause: the cause class name and its short code (SQLSTATE or
// Node system code). Driver and wrapper messages and stacks are dropped.

import { DrizzleQueryError } from 'drizzle-orm/errors';

export const DATABASE_FAILURE_MESSAGE = 'Database query failed';

const SAFE_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const SAFE_CODE = /^[A-Z0-9_]{1,32}$/;
// Matches the text Drizzle puts in DrizzleQueryError.message, including when an outer
// Error copies it verbatim.
const FAILED_QUERY_MESSAGE = /^Failed query: [\s\S]*\nparams: /;
const MAX_DEPTH = 8;

export interface SafeDatabaseError {
  name: 'DatabaseQueryError';
  causeName?: string;
  causeCode?: string;
  message: typeof DATABASE_FAILURE_MESSAGE;
}

export function isDatabaseQueryError(value: unknown): boolean {
  return value instanceof DrizzleQueryError;
}

/**
 * Returns the first database failure found in the error, its cause chain or
 * AggregateError members. Prefers the Drizzle wrapper so diagnostics come from it.
 */
export function findDatabaseFailure(value: unknown, depth = 0): Error | undefined {
  if (depth > MAX_DEPTH || !(value instanceof Error)) return undefined;
  if (value instanceof DrizzleQueryError) return value;
  if (FAILED_QUERY_MESSAGE.test(value.message)) return value;
  const cause = findDatabaseFailure((value as { cause?: unknown }).cause, depth + 1);
  if (cause) return cause;
  if (value instanceof AggregateError) {
    for (const member of value.errors) {
      const found = findDatabaseFailure(member, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

export function safeDatabaseError(value: Error): SafeDatabaseError {
  const cause: unknown = (value as { cause?: unknown }).cause;
  const causeName = cause instanceof Error && SAFE_CLASS_NAME.test(cause.constructor.name)
    ? cause.constructor.name
    : undefined;
  const rawCode = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  const causeCode = typeof rawCode === 'string' && SAFE_CODE.test(rawCode) ? rawCode : undefined;
  return {
    name: 'DatabaseQueryError',
    ...(causeName ? { causeName } : {}),
    ...(causeCode ? { causeCode } : {}),
    message: DATABASE_FAILURE_MESSAGE,
  };
}

/** Message that is safe to return to clients or store in job records. */
export function safeErrorMessage(value: unknown, fallback: string): string {
  if (findDatabaseFailure(value)) return DATABASE_FAILURE_MESSAGE;
  return value instanceof Error ? value.message : fallback;
}
