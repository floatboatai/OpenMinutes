// ABOUTME: 前端类型安全 API 客户端，通过 Host 提供的 pageConnection.fetch 访问服务端路由。

import type {
  AppSettings,
  BleEnvStatus,
  BootstrapPayload,
  PairRequestMode,
  PairResultPayload,
  PairedDevice,
  PrioritizeResultPayload,
  RecordingDetail,
  RecordingSummaryItem,
  ScannedDevice,
  SyncState,
  SyncTransportMode,
  UploadResultPayload,
} from '../contracts/app';
import { pageConnection } from './connection';

type Envelope<T> = { ok: true; data: T } | { ok: false; error: string };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const page = await pageConnection;
  const response = await page.fetch(path, {
    cache: 'no-store',
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const payload = (await response.json()) as Envelope<T>;
  if (!payload || typeof payload !== 'object' || !('ok' in payload)) {
    throw new Error('服务端返回格式异常');
  }
  if (!payload.ok) {
    throw new Error(payload.error || '请求失败');
  }
  return payload.data;
}

export function fetchBootstrap(): Promise<BootstrapPayload> {
  return request<BootstrapPayload>('/api/bootstrap', { method: 'GET' });
}

export function fetchRecordings(params: { q?: string; filter?: 'all' | 'processing' | 'ready' } = {}): Promise<{
  recordings: RecordingSummaryItem[];
  hasActiveTasks: boolean;
  syncState: SyncState;
  device: PairedDevice | null;
}> {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.filter && params.filter !== 'all') qs.set('filter', params.filter);
  const query = qs.toString();
  return request(`/api/recordings${query ? `?${query}` : ''}`, { method: 'GET' });
}

export function fetchRecordingDetail(id: number): Promise<RecordingDetail> {
  return request<RecordingDetail>(`/api/recordings/${id}`, { method: 'GET' });
}

export function renameRecording(id: number, title: string): Promise<RecordingDetail> {
  return request<RecordingDetail>(`/api/recordings/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
}

export function prioritizeRecording(id: number): Promise<PrioritizeResultPayload> {
  return request<PrioritizeResultPayload>(`/api/recordings/${id}/prioritize`, { method: 'POST', body: '{}' });
}

export function retryRecording(id: number): Promise<RecordingDetail> {
  return request<RecordingDetail>(`/api/recordings/${id}/retry`, { method: 'POST', body: '{}' });
}

export function deleteRecording(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/recordings/${id}`, { method: 'DELETE' });
}

export function provisionBleRuntime(): Promise<BleEnvStatus> {
  return request<BleEnvStatus>('/api/ble/provision', { method: 'POST', body: '{}' });
}

export function scanBleCards(): Promise<{ devices: ScannedDevice[] }> {
  return request<{ devices: ScannedDevice[] }>('/api/ble/scan', { method: 'POST', body: '{}' });
}

export function pairBleCard(address: string, name: string, mode: PairRequestMode = 'strict'): Promise<PairResultPayload> {
  return request<PairResultPayload>('/api/ble/pair', {
    method: 'POST',
    body: JSON.stringify({ address, name, mode }),
  });
}

export function triggerBleSync(transport?: SyncTransportMode, reconnectId?: string): Promise<{ started: boolean; syncState: SyncState }> {
  return request<{ started: boolean; syncState: SyncState }>('/api/ble/sync', {
    method: 'POST',
    body: JSON.stringify({ transport, reconnectId }),
  });
}

export function fetchSyncStatus(): Promise<{ syncState: SyncState; device: PairedDevice | null; hasActiveTasks: boolean }> {
  return request('/api/ble/sync-status', { method: 'GET' });
}

export function unbindBleDevice(): Promise<{ unbound: boolean; hardwareCleared?: boolean }> {
  return request<{ unbound: boolean; hardwareCleared?: boolean }>('/api/ble/device', { method: 'DELETE' });
}

export function updateAppSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  return request<AppSettings>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/** 分片上传本地音频，单片 900KB 原始字节（Base64 后约 1.2MB，安全低于 2MB 限制）。 */
export async function uploadAudioFile(
  file: File,
  onProgress?: (pct: number) => void,
): Promise<UploadResultPayload> {
  const { uploadId } = await request<{ uploadId: string }>('/api/uploads/start', {
    method: 'POST',
    body: JSON.stringify({ filename: file.name, sizeBytes: file.size }),
  });
  const chunkSize = 900 * 1024;
  const total = Math.max(1, file.size);
  let offset = 0;
  while (offset < file.size) {
    const slice = file.slice(offset, offset + chunkSize);
    const buf = new Uint8Array(await slice.arrayBuffer());
    await request<{ receivedBytes: number }>(`/api/uploads/${uploadId}/chunk`, {
      method: 'POST',
      body: JSON.stringify({ dataBase64: uint8ToBase64(buf) }),
    });
    offset += buf.length;
    onProgress?.(Math.min(95, Math.round((offset / total) * 95)));
  }
  const result = await request<UploadResultPayload>(`/api/uploads/${uploadId}/finish`, {
    method: 'POST',
    body: '{}',
  });
  onProgress?.(100);
  return result;
}
