// Drizzle 0.45 wraps driver failures in DrizzleQueryError, whose message and stack
// embed the SQL text and bound parameters. Logs and CLI output must not carry those.
// A failed query is reduced to a fixed message plus safe diagnostics about its cause:
// the cause class name and its short code (SQLSTATE or Node system code). Driver
// messages and stacks are dropped because they can echo row or patch content.

import { DrizzleQueryError } from 'drizzle-orm/errors';

const SAFE_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const SAFE_CODE = /^[A-Z0-9_]{1,32}$/;

export interface SafeDatabaseError {
  name: 'DatabaseQueryError';
  causeName?: string;
  causeCode?: string;
  message: 'Database query failed';
}

export function isDatabaseQueryError(value: unknown): value is Error {
  return value instanceof DrizzleQueryError;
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
    message: 'Database query failed',
  };
}
