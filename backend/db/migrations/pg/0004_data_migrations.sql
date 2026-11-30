-- FairLab 0004: record SQLite -> PostgreSQL data imports.
-- The migration tool writes one row inside its import transaction. The API's
-- cutover guard refuses to serve PostgreSQL while unmigrated SQLite data exists
-- and no import has been recorded (prevents a silent switch to an empty DB).
CREATE TABLE IF NOT EXISTS data_migrations (
  migration_id VARCHAR(64) PRIMARY KEY,
  source_path TEXT NOT NULL,
  source_sha256 CHAR(64) NOT NULL,
  source_wal_sha256 CHAR(64) NOT NULL,
  total_rows BIGINT NOT NULL,
  table_counts JSONB NOT NULL,
  tool_version INT NOT NULL,
  migrated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
