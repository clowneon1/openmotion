-- A NULL root denotes an independent login. Existing sessions need no backfill.
ALTER TABLE auth_sessions ADD COLUMN lineage_root uuid REFERENCES auth_sessions(id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX idx_auth_sessions_lineage ON auth_sessions(lineage_root)
  WHERE lineage_root IS NOT NULL;
