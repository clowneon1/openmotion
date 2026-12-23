import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { isDatabaseQueryError, safeDatabaseError } from '../../src/infra/db-error.ts';
import { createLogger } from '../../src/infra/logger.ts';

const SECRET_VALUE = 'synthetic-secret-value@example.test';
const SQL_TEXT = 'insert into "project_files" ("email") values ($1)';

// Mirrors the class node-postgres uses for driver errors (constructor name is what the logger checks).
class DatabaseError extends Error {}

function driverError(): Error {
  // SQLSTATE in `code`; the detail embeds row values.
  return Object.assign(new DatabaseError(`duplicate key value violates unique constraint "x" DETAIL: Key (email)=(${SECRET_VALUE})`), {
    code: '23505',
  });
}

function queryError(): DrizzleQueryError {
  return new DrizzleQueryError(SQL_TEXT, [SECRET_VALUE], driverError());
}

function captureLogLine(run: (log: ReturnType<typeof createLogger>) => void): string {
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', sink: (_level, line) => lines.push(line) });
  run(log);
  assert.equal(lines.length, 1);
  return lines[0];
}

describe('database query error formatting', () => {
  it('recognises Drizzle query errors and ignores other errors', () => {
    assert.equal(isDatabaseQueryError(queryError()), true);
    assert.equal(isDatabaseQueryError(new Error('plain failure')), false);
    assert.equal(isDatabaseQueryError('not an error'), false);
  });

  it('keeps only the SQLSTATE from the underlying driver error', () => {
    assert.deepEqual(safeDatabaseError(queryError()), { name: 'DatabaseQueryError', code: '23505', message: 'Database query failed' });
  });

  it('omits the code when no SQLSTATE is present', () => {
    const error = new DrizzleQueryError(SQL_TEXT, [SECRET_VALUE], new Error('connection reset'));
    assert.deepEqual(safeDatabaseError(error), { name: 'DatabaseQueryError', message: 'Database query failed' });
  });

  it('does not treat a non-SQLSTATE code such as EPERM as a database code', () => {
    const cause = Object.assign(new Error('x'), { code: 'EPERM' });
    const error = new DrizzleQueryError(SQL_TEXT, [SECRET_VALUE], cause);
    assert.equal(safeDatabaseError(error).code, undefined);
  });
});

describe('logger serialization of database query errors', () => {
  it('logs SQLSTATE without query text, bound values, stack or driver message', () => {
    const line = captureLogLine((log) => log.error('Unhandled API error', { error: queryError() }));
    const record = JSON.parse(line) as { error: unknown };
    assert.deepEqual(record.error, { name: 'DatabaseQueryError', code: '23505', message: 'Database query failed' });
    for (const forbidden of [SECRET_VALUE, 'project_files', 'insert into', 'Failed query', 'params:', 'stack', 'duplicate key']) {
      assert.equal(line.includes(forbidden), false, `serialized log must not contain ${forbidden}`);
    }
  });

  it('keeps existing name, message and stack output for non-database errors', () => {
    const line = captureLogLine((log) => log.error('boom', { error: new Error('plain failure') }));
    const record = JSON.parse(line) as { error: { name: string; message: string; stack?: string } };
    assert.equal(record.error.name, 'Error');
    assert.equal(record.error.message, 'plain failure');
    assert.equal(typeof record.error.stack, 'string');
  });
});
