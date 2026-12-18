-- Stop handoff writers and restore the previous API before removing this column.
BEGIN;
LOCK TABLE auth_sessions IN ACCESS EXCLUSIVE MODE;
-- Do not leave live independent copies behind after removing the relation.
UPDATE auth_sessions SET revoked_at = now() WHERE lineage_root IS NOT NULL AND revoked_at IS NULL;
ALTER TABLE auth_sessions DROP COLUMN lineage_root;
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1795435700000;
COMMIT;
