import { and, eq, gt, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Database, DbTransaction } from "../db/client.ts";
import { asInsert, asUpdate } from "../db/helpers.ts";
import { authSessions as sessions } from "../db/schema/auth.ts";

export interface SessionCopy {
  sourceId: string;
  userId: string;
  workspaceId: string;
  tokenHash: string;
  csrfTokenHash: string;
}

// Lock the same root for every sibling, including a login that predates migration.
// The next statement gets a fresh READ COMMITTED snapshot after waiting for the lock.
// A single UPDATE with a subquery could miss a concurrent uncommitted child.
async function lockRoot(tx: DbTransaction, condition: SQL) {
  const source = tx
    .select({ root: sql<string>`coalesce(${sessions.lineageRoot}, ${sessions.id})` })
    .from(sessions)
    .where(condition);
  const [root] = await tx
    .select({ id: sessions.id, userId: sessions.userId, revokedAt: sessions.revokedAt })
    .from(sessions)
    .where(eq(sessions.id, source))
    .for("update");
  return root;
}

export function copyPgSession(db: Database, input: SessionCopy) {
  return db.transaction(async (tx) => {
    const root = await lockRoot(tx, eq(sessions.id, input.sourceId));
    if (!root || root.revokedAt || root.userId !== input.userId) return null;
    const [source] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, input.sourceId),
          eq(sessions.userId, input.userId),
          eq(sessions.workspaceId, input.workspaceId),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .for("update");
    if (!source) return null;
    const [child] = await tx
      .insert(sessions)
      .values(
        asInsert(sessions, {
          lineageRoot: root.id,
          userId: source.userId,
          workspaceId: source.workspaceId,
          tokenHash: input.tokenHash,
          csrfTokenHash: input.csrfTokenHash,
          expiresAt: source.expiresAt,
        }),
      )
      .returning();
    return child;
  });
}

export function revokePgLineage(db: Database, condition: SQL) {
  return db.transaction(async (tx) => {
    const root = await lockRoot(tx, condition);
    if (!root) return false;
    const rows = await tx
      .update(sessions)
      .set(asUpdate(sessions, { revokedAt: sql`now()` }))
      .where(
        and(
          eq(sessions.userId, root.userId),
          isNull(sessions.revokedAt),
          or(eq(sessions.id, root.id), eq(sessions.lineageRoot, root.id)),
        ),
      )
      .returning({ id: sessions.id });
    return rows.length > 0;
  });
}
