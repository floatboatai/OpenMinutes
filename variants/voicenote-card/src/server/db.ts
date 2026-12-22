// ABOUTME: SQLite 数据访问层，负责设备绑定、双层去重录音入库、设置读写与中断任务恢复。

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  AppSettings,
  GreetingColumnKey,
  GreetingEntry,
  PairedDevice,
  PairingMode,
  RecordingDetail,
  RecordingSource,
  RecordingStatus,
  RecordingSummaryItem,
  TranscriptSegment,
} from '../contracts/app';

type Row = Record<string, unknown>;

export function nowIso(): string {
  return new Date().toISOString();
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function strOr(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function parseSegments(raw: unknown): TranscriptSegment[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: TranscriptSegment[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') continue;
      const rec = item as Row;
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      if (!text) continue;
      result.push({
        speaker: typeof rec.speaker === 'string' && rec.speaker.trim() ? rec.speaker.trim() : null,
        text,
        startMs: typeof rec.startMs === 'number' && Number.isFinite(rec.startMs) ? Math.max(0, Math.round(rec.startMs)) : 0,
        endMs: typeof rec.endMs === 'number' && Number.isFinite(rec.endMs) ? Math.max(0, Math.round(rec.endMs)) : 0,
      });
    }
    return result;
  } catch {
    return [];
  }
}

function parseGreetingEntries(raw: unknown): GreetingEntry[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: GreetingEntry[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') continue;
      const rec = item as Row;
      const person = typeof rec.person === 'string' ? rec.person.trim() : '';
      if (!person) continue;
      const companyRole = typeof rec.companyRole === 'string' ? rec.companyRole.trim() : '';
      const timestamp = typeof rec.timestamp === 'string' ? rec.timestamp.trim() : '';
      const timestampMs =
        typeof rec.timestampMs === 'number' && Number.isFinite(rec.timestampMs) && rec.timestampMs >= 0
          ? Math.round(rec.timestampMs)
          : null;
      const greeting = typeof rec.greeting === 'string' ? rec.greeting.trim() : '';
      const note = typeof rec.note === 'string' ? rec.note.trim() : '';
      result.push({ person, companyRole, timestamp, timestampMs, greeting, note });
    }
    return result;
  } catch {
    return [];
  }
}

function toStatus(v: unknown): RecordingStatus {
  if (v === 'pending' || v === 'transcribing' || v === 'summarizing' || v === 'ready' || v === 'failed') return v;
  return 'pending';
}

function toSource(v: unknown): RecordingSource {
  return v === 'synthetic' || v === 'upload' ? v : 'ble';
}

function toPairingMode(v: unknown): PairingMode {
  if (v === 'button_confirmed' || v === 'legacy_verified') return v;
  return 'legacy_compat';
}

function queryOne(db: DatabaseSync, sql: string, params: SQLInputValue[] = []): Row | null {
  const found = db.prepare(sql).get(...params);
  return found && typeof found === 'object' ? (found as Row) : null;
}

function queryAll(db: DatabaseSync, sql: string, params: SQLInputValue[] = []): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

function mapDevice(r: Row): PairedDevice {
  return {
    id: numOr(r.id, 0),
    serial: strOr(r.serial, ''),
    bleAddress: str(r.ble_address),
    name: strOr(r.name, 'AI PEN 录音卡'),
    mac: str(r.mac),
    firmware: str(r.firmware),
    pairingMode: toPairingMode(r.pairing_mode),
    batteryPct: num(r.battery_pct),
    freeSpacePct: num(r.free_space_pct),
    storageFormat: str(r.storage_format),
    pairedAt: strOr(r.paired_at, nowIso()),
    lastSeenAt: str(r.last_seen_at),
    lastSyncAt: str(r.last_sync_at),
  };
}

function mapSummary(r: Row): RecordingSummaryItem {
  const summary = str(r.summary_text);
  const greetingEntries = parseGreetingEntries(r.greeting_entries_json);
  const isGreetingScene = numOr(r.is_greeting_scene, 0) === 1 || greetingEntries.length > 0;
  return {
    id: numOr(r.id, 0),
    title: strOr(r.title, '未命名录音'),
    source: toSource(r.source),
    deviceFilename: str(r.device_filename),
    format: strOr(r.format, 'mp3'),
    sizeBytes: numOr(r.size_bytes, 0),
    durationSec: numOr(r.duration_sec, 0),
    recordedAt: strOr(r.recorded_at, nowIso()),
    status: toStatus(r.status),
    progressPct: numOr(r.progress_pct, 0),
    errorMessage: str(r.error_message),
    summaryPreview: summary ? (summary.length > 96 ? `${summary.slice(0, 96)}…` : summary) : null,
    tags: parseStringArray(r.tags_json),
    isGreetingScene,
    createdAt: strOr(r.created_at, nowIso()),
    updatedAt: str(r.updated_at) ?? undefined,
  };
}

function mapDetail(r: Row): RecordingDetail {
  return {
    ...mapSummary(r),
    deviceSerial: str(r.device_serial),
    transcriptText: str(r.transcript_text),
    transcriptSegments: parseSegments(r.transcript_segments_json),
    summaryText: str(r.summary_text),
    keyPoints: parseStringArray(r.key_points_json),
    actionItems: parseStringArray(r.action_items_json),
    greetingEntries: parseGreetingEntries(r.greeting_entries_json),
    updatedAt: strOr(r.updated_at, nowIso()),
  };
}

export interface ActiveDeviceRecord {
  device: PairedDevice;
  hostToken: string;
}

export function getActiveDevice(db: DatabaseSync): ActiveDeviceRecord | null {
  const found = queryOne(db, 'SELECT * FROM devices WHERE is_active = 1 ORDER BY id DESC LIMIT 1');
  if (!found) return null;
  return {
    device: mapDevice(found),
    hostToken: strOr(found.host_token, ''),
  };
}

export interface UpsertDeviceInput {
  serial: string;
  bleAddress: string | null;
  name: string;
  mac: string | null;
  firmware: string | null;
  pairingMode: PairingMode;
  hostToken: string;
  batteryPct: number | null;
  freeSpacePct: number | null;
  storageFormat: string | null;
}

export function savePairedDevice(db: DatabaseSync, input: UpsertDeviceInput): PairedDevice {
  const now = nowIso();
  db.prepare('UPDATE devices SET is_active = 0').run();
  const existing = queryOne(db, 'SELECT id FROM devices WHERE serial = ?', [input.serial]);
  if (existing) {
    db.prepare(
      `UPDATE devices
       SET ble_address = ?, name = ?, mac = ?, firmware = ?, pairing_mode = ?, host_token = ?,
           battery_pct = ?, free_space_pct = ?, storage_format = ?, paired_at = ?, last_seen_at = ?, is_active = 1
       WHERE serial = ?`,
    ).run(
      input.bleAddress,
      input.name,
      input.mac,
      input.firmware,
      input.pairingMode,
      input.hostToken,
      input.batteryPct,
      input.freeSpacePct,
      input.storageFormat,
      now,
      now,
      input.serial,
    );
  } else {
    db.prepare(
      `INSERT INTO devices
        (serial, ble_address, name, mac, firmware, pairing_mode, host_token, battery_pct, free_space_pct, storage_format, paired_at, last_seen_at, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      input.serial,
      input.bleAddress,
      input.name,
      input.mac,
      input.firmware,
      input.pairingMode,
      input.hostToken,
      input.batteryPct,
      input.freeSpacePct,
      input.storageFormat,
      now,
      now,
    );
  }
  const updated = queryOne(db, 'SELECT * FROM devices WHERE serial = ?', [input.serial]);
  if (!updated) throw new Error('保存已配对设备失败');
  return mapDevice(updated);
}

export function updateDeviceTelemetry(
  db: DatabaseSync,
  serial: string,
  patch: {
    bleAddress?: string | null;
    firmware?: string | null;
    batteryPct?: number | null;
    freeSpacePct?: number | null;
    storageFormat?: string | null;
    markSynced?: boolean;
  },
): void {
  const now = nowIso();
  db.prepare(
    `UPDATE devices
     SET ble_address = COALESCE(?, ble_address),
         firmware = COALESCE(?, firmware),
         battery_pct = COALESCE(?, battery_pct),
         free_space_pct = COALESCE(?, free_space_pct),
         storage_format = COALESCE(?, storage_format),
         last_seen_at = ?,
         last_sync_at = CASE WHEN ? = 1 THEN ? ELSE last_sync_at END
     WHERE serial = ?`,
  ).run(
    patch.bleAddress ?? null,
    patch.firmware ?? null,
    patch.batteryPct ?? null,
    patch.freeSpacePct ?? null,
    patch.storageFormat ?? null,
    now,
    patch.markSynced ? 1 : 0,
    now,
    serial,
  );
}

export function unbindActiveDevice(db: DatabaseSync): void {
  db.prepare('UPDATE devices SET is_active = 0').run();
}

export interface KnownDeviceFile {
  filename: string;
  sizeBytes: number;
  timestamp: number | null;
}

export function listKnownDeviceFiles(db: DatabaseSync, serial: string): KnownDeviceFile[] {
  const found = queryAll(
    db,
    `SELECT device_filename, size_bytes, device_timestamp FROM recordings
     WHERE device_serial = ? AND device_filename IS NOT NULL AND source <> 'synthetic'`,
    [serial],
  );
  return found
    .map((r) => ({
      filename: strOr(r.device_filename, ''),
      sizeBytes: numOr(r.size_bytes, 0),
      timestamp: num(r.device_timestamp),
    }))
    .filter((item) => item.filename.length > 0);
}

export function buildBleDedupeKey(serial: string, filename: string, sizeBytes: number): string {
  return `ble:${serial}:${filename}:${sizeBytes}`;
}

export function findRecordingByDedupeKey(db: DatabaseSync, dedupeKey: string): RecordingDetail | null {
  const found = queryOne(db, 'SELECT * FROM recordings WHERE dedupe_key = ?', [dedupeKey]);
  return found ? mapDetail(found) : null;
}

export function findRecordingBySha256(db: DatabaseSync, sha256: string): RecordingDetail | null {
  const found = queryOne(db, 'SELECT * FROM recordings WHERE content_sha256 = ?', [sha256]);
  return found ? mapDetail(found) : null;
}

export function attachDeviceMetaToExisting(
  db: DatabaseSync,
  recordingId: number,
  deviceSerial: string,
  deviceFilename: string,
  deviceTimestamp: number | null,
): void {
  db.prepare(
    `UPDATE recordings
     SET device_serial = ?,
         device_filename = ?,
         device_timestamp = COALESCE(?, device_timestamp),
         updated_at = ?
     WHERE id = ?`,
  ).run(deviceSerial, deviceFilename, deviceTimestamp, nowIso(), recordingId);
}

export interface CreateRecordingInput {
  dedupeKey: string;
  contentSha256: string;
  deviceSerial: string | null;
  deviceFilename: string | null;
  deviceTimestamp: number | null;
  source: RecordingSource;
  title: string;
  relativePath: string;
  format: string;
  sizeBytes: number;
  durationSec: number;
  recordedAt: string;
  initialStatus?: RecordingStatus;
}

export function insertRecording(db: DatabaseSync, input: CreateRecordingInput): RecordingDetail {
  const now = nowIso();
  const info = db.prepare(
    `INSERT INTO recordings (
      dedupe_key, content_sha256, device_serial, device_filename, device_timestamp,
      source, title, relative_path, format, size_bytes, duration_sec, recorded_at,
      status, progress_pct, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    input.dedupeKey,
    input.contentSha256,
    input.deviceSerial,
    input.deviceFilename,
    input.deviceTimestamp,
    input.source,
    input.title,
    input.relativePath,
    input.format,
    input.sizeBytes,
    input.durationSec,
    input.recordedAt,
    input.initialStatus ?? 'pending',
    now,
    now,
  );
  const id = Number(info.lastInsertRowid);
  const created = getRecordingDetail(db, id);
  if (!created) throw new Error('写入录音记录失败');
  return created;
}

export function listRecordings(
  db: DatabaseSync,
  filters: { query?: string; filter?: 'all' | 'processing' | 'ready' } = {},
): RecordingSummaryItem[] {
  const where: string[] = [];
  const params: SQLInputValue[] = [];

  if (filters.filter === 'processing') {
    where.push(`status IN ('pending', 'transcribing', 'summarizing', 'failed')`);
  } else if (filters.filter === 'ready') {
    where.push(`status = 'ready'`);
  }

  const q = filters.query?.trim();
  if (q) {
    const like = `%${q}%`;
    where.push(`(title LIKE ? OR COALESCE(summary_text, '') LIKE ? OR COALESCE(transcript_text, '') LIKE ? OR COALESCE(tags_json, '') LIKE ?)`);
    params.push(like, like, like, like);
  }

  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  // 定期刷新列表时不读取长录音的完整逐字稿和分段 JSON。
  const found = queryAll(db, `SELECT id,title,source,device_filename,format,size_bytes,duration_sec,
      recorded_at,status,progress_pct,error_message,substr(summary_text,1,97) AS summary_text,
      tags_json,is_greeting_scene,greeting_entries_json,created_at,updated_at
      FROM recordings ${clause} ORDER BY recorded_at DESC, id DESC`, params);
  return found.map(mapSummary);
}

export function hasActiveRecordingTasks(db: DatabaseSync): boolean {
  const found = queryOne(db, `SELECT 1 AS ok FROM recordings WHERE status IN ('pending', 'transcribing', 'summarizing') LIMIT 1`);
  return found !== null;
}

export function getRecordingDetail(db: DatabaseSync, id: number): RecordingDetail | null {
  const found = queryOne(db, 'SELECT * FROM recordings WHERE id = ?', [id]);
  return found ? mapDetail(found) : null;
}

export function getRecordingRelativePath(db: DatabaseSync, id: number): { relativePath: string; format: string } | null {
  const found = queryOne(db, 'SELECT relative_path, format FROM recordings WHERE id = ?', [id]);
  if (!found) return null;
  const relativePath = str(found.relative_path);
  if (!relativePath) return null;
  return { relativePath, format: strOr(found.format, 'mp3') };
}

export function updateRecordingTitle(db: DatabaseSync, id: number, title: string): RecordingDetail | null {
  db.prepare('UPDATE recordings SET title = ?, updated_at = ? WHERE id = ?').run(title, nowIso(), id);
  return getRecordingDetail(db, id);
}

export function updateRecordingState(
  db: DatabaseSync,
  id: number,
  patch: {
    status?: RecordingStatus;
    progressPct?: number;
    errorMessage?: string | null;
    durationSec?: number;
  },
): void {
  db.prepare(
    `UPDATE recordings
     SET status = COALESCE(?, status),
         progress_pct = COALESCE(?, progress_pct),
         error_message = ?,
         duration_sec = CASE WHEN ? IS NOT NULL AND ? > 0 THEN ? ELSE duration_sec END,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.status ?? null,
    patch.progressPct ?? null,
    patch.errorMessage === undefined ? null : patch.errorMessage,
    patch.durationSec ?? null,
    patch.durationSec ?? null,
    patch.durationSec ?? null,
    nowIso(),
    id,
  );
}

export function saveTranscript(
  db: DatabaseSync,
  id: number,
  text: string,
  segments: TranscriptSegment[],
  durationSec?: number,
): void {
  db.prepare(
    `UPDATE recordings
     SET transcript_text = ?,
         transcript_segments_json = ?,
         duration_sec = CASE WHEN ? IS NOT NULL AND ? > 0 THEN ? ELSE duration_sec END,
         progress_pct = 75,
         error_message = NULL,
         updated_at = ?
     WHERE id = ?`,
  ).run(text, JSON.stringify(segments), durationSec ?? null, durationSec ?? null, durationSec ?? null, nowIso(), id);
}

export function saveSummary(
  db: DatabaseSync,
  id: number,
  data: {
    title?: string;
    summaryText: string;
    keyPoints: string[];
    actionItems: string[];
    tags: string[];
    isGreetingScene?: boolean;
    greetingEntries?: GreetingEntry[];
  },
): void {
  const entries = (data.greetingEntries ?? []).filter((e) => e.person.trim().length > 0);
  const isGreeting = Boolean(data.isGreetingScene) || entries.length > 0;
  db.prepare(
    `UPDATE recordings
     SET title = COALESCE(?, title),
         summary_text = ?,
         key_points_json = ?,
         action_items_json = ?,
         tags_json = ?,
         is_greeting_scene = ?,
         greeting_entries_json = ?,
         status = 'ready',
         progress_pct = 100,
         error_message = NULL,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    data.title ?? null,
    data.summaryText,
    JSON.stringify(data.keyPoints),
    JSON.stringify(data.actionItems),
    JSON.stringify(data.tags),
    isGreeting ? 1 : 0,
    isGreeting ? JSON.stringify(entries) : null,
    nowIso(),
    id,
  );
}

export function deleteRecordingRow(db: DatabaseSync, id: number): string | null {
  const found = queryOne(db, 'SELECT relative_path FROM recordings WHERE id = ?', [id]);
  const relativePath = found ? str(found.relative_path) : null;
  db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
  return relativePath;
}

export function recoverInterruptedRecordings(db: DatabaseSync): number[] {
  const stuck = queryAll(db, `SELECT id FROM recordings WHERE status IN ('pending', 'transcribing', 'summarizing') ORDER BY id ASC`);
  if (stuck.length === 0) return [];
  db.prepare(
    `UPDATE recordings SET status = 'pending', progress_pct = 0, error_message = NULL, updated_at = ?
     WHERE status IN ('transcribing', 'summarizing')`,
  ).run(nowIso());
  return stuck.map((r) => numOr(r.id, 0)).filter((id) => id > 0);
}

const DEFAULT_GREETING_COLS: GreetingColumnKey[] = ['timestamp', 'companyRole', 'greeting', 'note'];
const VALID_GREETING_COL_SET = new Set<string>(DEFAULT_GREETING_COLS);

function parseGreetingColumnsSetting(raw: string | undefined): GreetingColumnKey[] {
  if (!raw) return [...DEFAULT_GREETING_COLS];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_GREETING_COLS];
    const out: GreetingColumnKey[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && VALID_GREETING_COL_SET.has(item)) {
        const key = item as GreetingColumnKey;
        if (!out.includes(key)) out.push(key);
      }
    }
    return out;
  } catch {
    return [...DEFAULT_GREETING_COLS];
  }
}

export function readSettings(db: DatabaseSync): AppSettings {
  const all = queryAll(db, 'SELECT key, value FROM settings');
  const map = new Map<string, string>();
  for (const r of all) {
    const k = str(r.key);
    const v = typeof r.value === 'string' ? r.value : null;
    if (k && v !== null) map.set(k, v);
  }
  const interval = Number(map.get('sync_interval_min') ?? '3');
  return {
    autoSync: (map.get('auto_sync') ?? '1') === '1',
    autoPipeline: (map.get('auto_pipeline') ?? '1') === '1',
    syncIntervalMin: Number.isInteger(interval) && interval >= 1 && interval <= 60 ? interval : 3,
    speakerDiarization: (map.get('speaker_diarization') ?? '1') === '1',
    strictSecurity: (map.get('strict_security') ?? '1') === '1',
    wifiPreferred: (map.get('wifi_preferred') ?? '1') === '1',
    greetingColumns: parseGreetingColumnsSetting(map.get('greeting_columns')),
  };
}

export function writeSettings(db: DatabaseSync, patch: Partial<AppSettings>): AppSettings {
  const now = nowIso();
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  if (patch.autoSync !== undefined) upsert.run('auto_sync', patch.autoSync ? '1' : '0', now);
  if (patch.autoPipeline !== undefined) upsert.run('auto_pipeline', patch.autoPipeline ? '1' : '0', now);
  if (patch.syncIntervalMin !== undefined) upsert.run('sync_interval_min', String(patch.syncIntervalMin), now);
  if (patch.speakerDiarization !== undefined) upsert.run('speaker_diarization', patch.speakerDiarization ? '1' : '0', now);
  if (patch.strictSecurity !== undefined) upsert.run('strict_security', patch.strictSecurity ? '1' : '0', now);
  if (patch.wifiPreferred !== undefined) upsert.run('wifi_preferred', patch.wifiPreferred ? '1' : '0', now);
  if (patch.greetingColumns !== undefined) upsert.run('greeting_columns', JSON.stringify(patch.greetingColumns), now);
  return readSettings(db);
}
