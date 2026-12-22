// ABOUTME: 前后端共享的数据模型、安全配对状态定义与运行时输入校验。

export type RecordingStatus = 'pending' | 'transcribing' | 'summarizing' | 'ready' | 'failed';
export type RecordingSource = 'ble' | 'upload' | 'synthetic';
export type PairingMode = 'button_confirmed' | 'legacy_verified' | 'legacy_compat';
export type PairRequestMode = 'strict' | 'legacy_verify';
export type SyncTransportMode = 'auto' | 'wifi' | 'ble';
export type SyncPhase =
  | 'idle'
  | 'connecting'
  | 'listing'
  | 'wifi_enabling'
  | 'wifi_joining'
  | 'downloading'
  | 'wifi_restoring'
  | 'done'
  | 'error';

export interface AppInfo {
  name: string;
  version: string;
  summary: string;
}

export interface PairedDevice {
  id: number;
  serial: string;
  bleAddress: string | null;
  name: string;
  mac: string | null;
  firmware: string | null;
  pairingMode: PairingMode;
  batteryPct: number | null;
  freeSpacePct: number | null;
  storageFormat: string | null;
  pairedAt: string;
  lastSeenAt: string | null;
  lastSyncAt: string | null;
}

export interface ScannedDevice {
  address: string;
  name: string;
  rssi: number | null;
  serialHint: string | null;
  pairingModeHint: boolean;
  boundHint: boolean;
  serviceUuids: string[];
}

export interface BleEnvStatus {
  ready: boolean;
  pythonPath: string | null;
  uvAvailable: boolean;
  bleakInstalled: boolean;
  memotalkInstalled: boolean;
  detail: string;
}

export interface SyncState {
  phase: SyncPhase;
  reconnectId?: string | null;
  transport: 'ble' | 'wifi' | null;
  message: string;
  totalOnDevice: number;
  totalNew: number;
  downloadedCount: number;
  skippedCount: number;
  currentFile: string | null;
  bytesDone: number;
  bytesTotal: number;
  wifiSsid: string | null;
  updatedAt: string | null;
}

export interface TranscriptSegment {
  speaker: string | null;
  text: string;
  startMs: number;
  endMs: number;
}

export type GreetingColumnKey = 'timestamp' | 'companyRole' | 'greeting' | 'note';

export const DEFAULT_GREETING_COLUMNS: GreetingColumnKey[] = [
  'timestamp',
  'companyRole',
  'greeting',
  'note',
];

export interface GreetingEntry {
  person: string;
  companyRole?: string;
  timestamp?: string;
  timestampMs?: number | null;
  greeting: string;
  note: string;
}

export interface RecordingSummaryItem {
  id: number;
  title: string;
  source: RecordingSource;
  deviceFilename: string | null;
  format: string;
  sizeBytes: number;
  durationSec: number;
  recordedAt: string;
  status: RecordingStatus;
  progressPct: number;
  errorMessage: string | null;
  summaryPreview: string | null;
  tags: string[];
  isGreetingScene?: boolean;
  createdAt: string;
  updatedAt?: string;
  queuePosition?: number | null;
  queueTotal?: number;
  isPrioritized?: boolean;
}

export interface RecordingDetail extends RecordingSummaryItem {
  deviceSerial: string | null;
  transcriptText: string | null;
  transcriptSegments: TranscriptSegment[];
  summaryText: string | null;
  keyPoints: string[];
  actionItems: string[];
  greetingEntries?: GreetingEntry[];
  updatedAt: string;
}

export interface AppSettings {
  autoSync: boolean;
  autoPipeline: boolean;
  syncIntervalMin: number;
  speakerDiarization: boolean;
  strictSecurity: boolean;
  wifiPreferred: boolean;
  greetingColumns?: GreetingColumnKey[];
}

export interface BootstrapPayload {
  app: AppInfo;
  device: PairedDevice | null;
  env: BleEnvStatus;
  syncState: SyncState;
  settings: AppSettings;
  recordings: RecordingSummaryItem[];
  hasActiveTasks: boolean;
}

export type PairResultPayload =
  | {
      outcome: 'paired';
      device: PairedDevice;
      pairingMode: PairingMode;
      syncStarted: boolean;
      message: string;
    }
  | {
      outcome: 'legacy_unprotected';
      firmware: string | null;
      serial: string;
      name: string;
      message: string;
    };

export interface UploadResultPayload {
  recording: RecordingDetail;
  duplicate: boolean;
  message: string;
}

export type PrioritizeAction =
  | 'started_immediately'
  | 'queued_front'
  | 'deferred_wifi'
  | 'already_running'
  | 'already_done';

export interface PrioritizeResultPayload {
  action: PrioritizeAction;
  message: string;
  recording: RecordingDetail;
}

export function isBusyStatus(status: RecordingStatus): boolean {
  return status === 'pending' || status === 'transcribing' || status === 'summarizing';
}

export function isHardwareProtected(device: PairedDevice | null): boolean {
  return device?.pairingMode === 'button_confirmed';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function asTrimmedString(value: unknown, maxLen = 500): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function asBoundedInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

const VALID_GREETING_COLUMN_SET = new Set<string>(DEFAULT_GREETING_COLUMNS);

export function asGreetingColumns(value: unknown): GreetingColumnKey[] | null {
  if (!Array.isArray(value)) return null;
  const out: GreetingColumnKey[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_GREETING_COLUMN_SET.has(item)) return null;
    const key = item as GreetingColumnKey;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}
