-- FairLab Phase 6: GPU telemetry samples + connected-device inventory.
-- Idempotent; safe to run against an already-initialised PostgreSQL volume:
--   docker exec -i fairlab-postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" < db/migrations/002_hardware_integrity.sql

CREATE TABLE IF NOT EXISTS gpu_telemetry_samples (
  sample_id VARCHAR(64) PRIMARY KEY,
  workstation_id VARCHAR(64) NOT NULL,
  gpu_index INT NOT NULL DEFAULT 0,
  gpu_uuid VARCHAR(128),
  name VARCHAR(128),
  utilization_pct NUMERIC(6, 2),
  memory_used_mb NUMERIC(12, 2),
  memory_total_mb NUMERIC(12, 2),
  temperature_c NUMERIC(6, 2),
  source VARCHAR(32) NOT NULL DEFAULT 'NVIDIA_SMI',
  sampled_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS endpoint_devices (
  workstation_id VARCHAR(64) NOT NULL,
  device_key VARCHAR(160) NOT NULL,
  device_class VARCHAR(32) NOT NULL,
  description VARCHAR(256),
  present INT NOT NULL DEFAULT 1,
  in_baseline INT NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workstation_id, device_key)
);

CREATE INDEX IF NOT EXISTS idx_gpu_samples_ws ON gpu_telemetry_samples(workstation_id, sampled_at);
CREATE INDEX IF NOT EXISTS idx_endpoint_devices_ws ON endpoint_devices(workstation_id, present);
