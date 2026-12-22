-- 声记 · 录音卡工作台初始数据库结构

CREATE TABLE IF NOT EXISTS devices (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  serial         TEXT    NOT NULL UNIQUE,
  ble_address    TEXT,
  name           TEXT    NOT NULL DEFAULT 'AI PEN 录音卡',
  mac            TEXT,
  firmware       TEXT,
  pairing_mode   TEXT    NOT NULL DEFAULT 'legacy_compat',
  host_token     TEXT    NOT NULL,
  battery_pct    INTEGER,
  free_space_pct INTEGER,
  storage_format TEXT,
  paired_at      TEXT    NOT NULL,
  last_seen_at   TEXT,
  last_sync_at   TEXT,
  is_active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS recordings (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key               TEXT    NOT NULL UNIQUE,
  content_sha256           TEXT,
  device_serial            TEXT,
  device_filename          TEXT,
  device_timestamp         INTEGER,
  source                   TEXT    NOT NULL DEFAULT 'ble',
  title                    TEXT    NOT NULL,
  relative_path            TEXT    NOT NULL,
  format                   TEXT    NOT NULL DEFAULT 'mp3',
  size_bytes               INTEGER NOT NULL DEFAULT 0,
  duration_sec             INTEGER NOT NULL DEFAULT 0,
  recorded_at              TEXT    NOT NULL,
  status                   TEXT    NOT NULL DEFAULT 'pending',
  progress_pct             INTEGER NOT NULL DEFAULT 0,
  error_message            TEXT,
  transcript_text          TEXT,
  transcript_segments_json TEXT,
  summary_text             TEXT,
  key_points_json          TEXT,
  action_items_json        TEXT,
  tags_json                TEXT,
  created_at               TEXT    NOT NULL,
  updated_at               TEXT    NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_recordings_sha256
  ON recordings(content_sha256)
  WHERE content_sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_recordings_recorded_at
  ON recordings(recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_recordings_status
  ON recordings(status);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('auto_sync', '1', datetime('now')),
  ('auto_pipeline', '1', datetime('now')),
  ('sync_interval_min', '3', datetime('now')),
  ('speaker_diarization', '1', datetime('now'));
