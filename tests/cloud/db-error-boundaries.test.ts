import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { DEFAULT_PAT_SCOPES, type AuthContext } from '../../src/contracts/auth.ts';
import { DATABASE_FAILURE_MESSAGE, findDatabaseFailure, safeErrorMessage } from '../../src/infra/db-error.ts';
import { createLogger } from '../../src/infra/logger.ts';
import { createExportRoutes } from '../../src/routes/exports.ts';

const SECRET = 'synthetic-bound-value-9d1e@example.test';
const SQL = 'select "email", "payload" from "project_files" where "email" = $1';

// Mirrors node-postgres DatabaseError: SQLSTATE in `code`, detail echoes row values.
class DatabaseError extends Error {}

function driverError(): Error {
  return Object.assign(new DatabaseError(`duplicate key value violates unique constraint "x" DETAIL: Key (email)=(${SECRET})`), {
    code: '23505',
  });
}

function queryError(): DrizzleQueryError {
  return new DrizzleQueryError(SQL, [SECRET], driverError());
}

// An outer Error that copies the Drizzle message verbatim, as a wrapper might.
function copiedQueryError(): Error {
  return new Error(queryError().message);
}

const AUTH: AuthContext = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  userId: '33333333-3333-4333-8333-333333333333',
  role: 'editor',
  scopes: [...DEFAULT_PAT_SCOPES],
  authMode: 'dev',
  authMethod: 'dev_bypass',
};

describe('database failure detection', () => {
  it('finds the Drizzle wrapper directly, in a cause chain and inside AggregateError', () => {
    const direct = queryError();
    assert.equal(findDatabaseFailure(direct), direct);
    assert.equal(findDatabaseFailure(new Error('outer', { cause: direct })), direct);
    assert.equal(findDatabaseFailure(new AggregateError([new Error('x'), direct])), direct);
  });

  it('detects an outer Error that copies the query message', () => {
    assert.ok(findDatabaseFailure(copiedQueryError()));
  });

  it('ignores ordinary errors and non-errors', () => {
    assert.equal(findDatabaseFailure(new Error('plain failure')), undefined);
    assert.equal(findDatabaseFailure('string'), undefined);
    assert.equal(findDatabaseFailure(undefined), undefined);
  });
});

describe('safeErrorMessage', () => {
  it('replaces database failures with the fixed message, whatever the wrapper', () => {
    for (const error of [queryError(), copiedQueryError(), new AggregateError([queryError()])]) {
      const message = safeErrorMessage(error, 'fallback');
      assert.equal(message, DATABASE_FAILURE_MESSAGE);
      assert.equal(message.includes(SECRET), false);
    }
  });

  it('keeps ordinary error messages and uses the fallback for non-errors', () => {
    assert.equal(safeErrorMessage(new Error('boom'), 'fallback'), 'boom');
    assert.equal(safeErrorMessage('not an error', 'fallback'), 'fallback');
  });
});

describe('logger serialization of wrapped database failures', () => {
  it('logs an outer Error copying the query message without the bound value', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'debug', sink: (_level, line) => lines.push(line) });
    log.error('Unhandled API error', { error: copiedQueryError() });
    const line = lines[0];
    assert.equal(line.includes(SECRET), false);
    assert.equal(line.includes('select "email"'), false);
    assert.deepEqual(JSON.parse(line).error, { name: 'DatabaseQueryError', message: DATABASE_FAILURE_MESSAGE });
  });
});

describe('export route error response', () => {
  it('returns the fixed message and no SQL or bound values for a failed query', async () => {
    const app = createExportRoutes({
      exportService: { getExport: async () => { throw queryError(); } } as never,
      getAuth: () => AUTH,
    });
    const res = await app.request('http://localhost/exports/88888888-8888-4888-8888-888888888888');
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes('select "email"'), false);
    assert.deepEqual(JSON.parse(text), { code: 'INTERNAL_ERROR', error: DATABASE_FAILURE_MESSAGE });
  });

  it('keeps the message of ordinary export errors', async () => {
    const app = createExportRoutes({
      exportService: { getExport: async () => { throw new Error('export file missing'); } } as never,
      getAuth: () => AUTH,
    });
    const res = await app.request('http://localhost/exports/88888888-8888-4888-8888-888888888888');
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(await res.text()), { code: 'INTERNAL_ERROR', error: 'export file missing' });
  });
});

describe('worker failure boundaries', () => {
  // Exact raw-message expressions at the persisted failure sites. Host-validation messages
  // in media-ingest are not database failures and are intentionally not in this list.
  const RAW_SITES: Record<string, string[]> = {
    'render-export.ts': ['error instanceof Error ? error.message : \'Export render failed\''],
    'media-generate.ts': ['error instanceof Error ? error.message : \'Media generation failed\''],
    'media-ingest.ts': [
      'error instanceof Error ? error.message : \'Upload commit failed\'',
      'error instanceof Error ? error.message : \'URL import failed\'',
    ],
  };
  it('stores the safe message instead of raw error.message at render, media and upload failure sites', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const [file, forbidden] of Object.entries(RAW_SITES)) {
      const source = await readFile(path.join(here, '../../src/workers', file), 'utf8');
      for (const expression of forbidden) {
        assert.equal(source.includes(expression), false, `${file} still persists a raw message: ${expression}`);
      }
      assert.ok(source.includes('safeErrorMessage('), `${file} must call safeErrorMessage`);
    }
  });
});
