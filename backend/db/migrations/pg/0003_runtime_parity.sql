-- FairLab 0003: PostgreSQL runtime parity with the SQLite schema the application
-- actually uses. Every statement is idempotent so this converges both a clean
-- database and an older, partially-initialised one.

-- 1. Tables that existed only in SQLite (schedule management) -------------------
CREATE TABLE IF NOT EXISTS lab_timetable (
  entry_id VARCHAR(64) PRIMARY KEY,
  lab_id VARCHAR(64) NOT NULL DEFAULT 'lab-l106' REFERENCES labs(lab_id),
  day_of_week INT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  start_time VARCHAR(16) NOT NULL,
  end_time VARCHAR(16) NOT NULL,
  title VARCHAR(256) NOT NULL,
  course_code VARCHAR(64) DEFAULT '',
  instructor VARCHAR(128) DEFAULT '',
  is_active INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS lab_date_overrides (
  override_id VARCHAR(64) PRIMARY KEY,
  lab_id VARCHAR(64) NOT NULL DEFAULT 'lab-l106' REFERENCES labs(lab_id),
  override_date VARCHAR(16) NOT NULL UNIQUE,
  override_type VARCHAR(20) NOT NULL CHECK (override_type IN ('HOLIDAY', 'EXTRA_DAY', 'CUSTOM_HOURS')),
  is_open INT NOT NULL DEFAULT 0,
  open_time VARCHAR(16),
  close_time VARCHAR(16),
  ignore_timetable INT NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  created_by VARCHAR(64) DEFAULT 'usr-admin-sharma',
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ticket_releases (
  release_id VARCHAR(64) PRIMARY KEY,
  lab_id VARCHAR(64) NOT NULL DEFAULT 'lab-l106' REFERENCES labs(lab_id),
  release_date VARCHAR(16) NOT NULL,
  start_time VARCHAR(16) NOT NULL DEFAULT '09:00',
  end_time VARCHAR(16) NOT NULL DEFAULT '18:00',
  title VARCHAR(256) NOT NULL,
  total_tickets INT NOT NULL DEFAULT 84,
  status VARCHAR(20) NOT NULL DEFAULT 'RELEASED' CHECK (status IN ('DRAFT', 'RELEASED', 'PAUSED', 'CLOSED')),
  released_by VARCHAR(64) DEFAULT 'usr-admin-sharma',
  released_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_timetable_lab_day ON lab_timetable(lab_id, day_of_week, is_active);
CREATE INDEX IF NOT EXISTS idx_overrides_date ON lab_date_overrides(lab_id, override_date);
CREATE INDEX IF NOT EXISTS idx_tickets_date ON ticket_releases(lab_id, release_date, status);

-- 2. Columns that existed only in SQLite --------------------------------------
-- Columns added to CREATE TABLE in 0001 after early databases were initialised
-- (CREATE TABLE IF NOT EXISTS never adds columns to an existing table).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS start_time VARCHAR(16);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS end_time VARCHAR(16);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS priority_snapshot NUMERIC(8, 2);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS policy_version VARCHAR(32) NOT NULL DEFAULT 'fairlab-v2';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS allocation_mode VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS round_id VARCHAR(64) REFERENCES allocation_rounds(round_id);
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS start_time VARCHAR(16);
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS end_time VARCHAR(16);
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS policy_version VARCHAR(32) NOT NULL DEFAULT 'fairlab-v2';
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS allocation_mode VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED';
ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT DEFAULT NULL;
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS start_time VARCHAR(16);
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS end_time VARCHAR(16);
ALTER TABLE allocation_history ADD COLUMN IF NOT EXISTS policy_version VARCHAR(32) NOT NULL DEFAULT 'fairlab-v2';
ALTER TABLE policy_config ADD COLUMN IF NOT EXISTS policy_version VARCHAR(32) NOT NULL DEFAULT 'fairlab-v2';
ALTER TABLE policy_config ADD COLUMN IF NOT EXISTS min_duration_minutes INT NOT NULL DEFAULT 30;
ALTER TABLE policy_config ADD COLUMN IF NOT EXISTS max_duration_minutes INT NOT NULL DEFAULT 120;
ALTER TABLE policy_config ADD COLUMN IF NOT EXISTS cutoff_minutes_before_start INT NOT NULL DEFAULT 15;
ALTER TABLE policy_config ADD COLUMN IF NOT EXISTS max_preferences_per_request INT NOT NULL DEFAULT 3;
ALTER TABLE policy_config ADD COLUMN IF NOT EXISTS require_ticket_release INT NOT NULL DEFAULT 0;

-- Custom-interval requests have no slot; SQLite allows NULL here, PostgreSQL did not.
ALTER TABLE waitlist_entries ALTER COLUMN slot_id DROP NOT NULL;

-- 3. Boolean columns -> INTEGER 0/1 -------------------------------------------
-- The application (shared with SQLite) compares these with "= 1" / "= 0" in SQL;
-- PostgreSQL rejects boolean = integer, so store them exactly as SQLite does.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = current_schema() AND data_type = 'boolean'
             AND (table_name, column_name) IN (('allocation_history','completed'),
                                               ('notifications','is_read'),
                                               ('workstations','is_hardware_verified'))
  LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP DEFAULT', r.table_name, r.column_name);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN %I TYPE INT USING (CASE WHEN %I THEN 1 ELSE 0 END)',
                   r.table_name, r.column_name, r.column_name);
  END LOOP;
END $$;
ALTER TABLE allocation_history ALTER COLUMN completed SET DEFAULT 1;
ALTER TABLE notifications ALTER COLUMN is_read SET DEFAULT 0;
ALTER TABLE workstations ALTER COLUMN is_hardware_verified SET DEFAULT 0;

-- 4. Outbox: monotonic, sequence-backed keyset cursor (replaces SQLite rowid) ---
-- Writers are serialised by a transaction-scoped advisory lock taken by the
-- runtime driver, so seq allocation order == commit order and a reader polling
-- "seq > cursor" can never observe seq N+1 before a still-open seq N commits.
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY;
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_seq ON outbox_events(seq);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events(status, created_at) WHERE status = 'PENDING';

-- 5. Make the half-open overlap exclusion constraints actually enforce ---------
-- booking_window was never populated by the application, so both EXCLUDE
-- constraints (which skip NULL windows) silently never fired. Derive it from
-- booking_date + [start_time, end_time) on every insert/update.
CREATE OR REPLACE FUNCTION fairlab_set_booking_window() RETURNS trigger AS $$
BEGIN
  IF NEW.start_time IS NOT NULL AND NEW.end_time IS NOT NULL
     AND NEW.start_time ~ '^\d{2}:\d{2}$' AND NEW.end_time ~ '^\d{2}:\d{2}$' THEN
    NEW.booking_window := tstzrange(
      (NEW.booking_date + NEW.start_time::time)::timestamp AT TIME ZONE 'UTC',
      (NEW.booking_date + NEW.end_time::time)::timestamp AT TIME ZONE 'UTC',
      '[)');
  ELSE
    NEW.booking_window := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_booking_window ON bookings;
CREATE TRIGGER trg_set_booking_window
  BEFORE INSERT OR UPDATE OF booking_date, start_time, end_time ON bookings
  FOR EACH ROW EXECUTE FUNCTION fairlab_set_booking_window();

-- Backfill windows for rows written before this migration.
UPDATE bookings SET start_time = start_time WHERE booking_window IS NULL AND start_time IS NOT NULL;
