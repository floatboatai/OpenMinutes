// ABOUTME: 工作台全部 HTTP API 路由，含蓝牙配对同步、分片本地上传去重、音频流与设置管理。

import { randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { WorkbenchServer } from '../../sdk/runtime.mjs';
import {
  asBoolean,
  asBoundedInt,
  asGreetingColumns,
  asTrimmedString,
  isRecord,
  type BootstrapPayload,
  type PairRequestMode,
  type PairResultPayload,
  type SyncTransportMode,
  type UploadResultPayload,
} from '../contracts/app';
import { checkBleEnv, isBleBusy, pairCardViaBle, provisionBleEnv, scanNearbyCards, unbindCardViaBle } from './ble-bridge';
import {
  deleteRecordingRow,
  findRecordingBySha256,
  getActiveDevice,
  getRecordingDetail,
  getRecordingRelativePath,
  hasActiveRecordingTasks,
  insertRecording,
  listRecordings,
  nowIso,
  readSettings,
  savePairedDevice,
  unbindActiveDevice,
  updateRecordingState,
  updateRecordingTitle,
  writeSettings,
} from './db';
import {
  attachQueueState,
  attachQueueStateToList,
  defaultTitleFromFile,
  enqueueRecording,
  getSyncState,
  isSyncRunning,
  prioritizeRecording,
  removeFromQueue,
  sha256OfFile,
  storeAudioInResource,
  triggerDeviceSync,
} from './pipeline';

interface UploadSession {
  id: string;
  filename: string;
  tempPath: string;
  createdAt: number;
}

const uploadSessions = new Map<string, UploadSession>();

const ALLOWED_EXTS = new Set(['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.webm']);

function contentTypeFor(format: string): string {
  switch (format.toLowerCase()) {
    case 'wav': return 'audio/wav';
    case 'm4a': return 'audio/mp4';
    case 'aac': return 'audio/aac';
    case 'ogg': return 'audio/ogg';
    case 'flac': return 'audio/flac';
    case 'webm': return 'audio/webm';
    default: return 'audio/mpeg';
  }
}

function parseByteRange(header: string, total: number): { start: number; end: number } | 'unsatisfiable' | null {
  const normalized = header.trim().replace(/\s+/g, '');
  if (!normalized.toLowerCase().startsWith('bytes=')) return null;
  const spec = normalized.slice('bytes='.length);
  if (spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || total === 0) return 'unsatisfiable';
    return { start: Math.max(total - suffix, 0), end: total - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (start >= total) return 'unsatisfiable';
  if (!rawEnd) return { start, end: total - 1 };
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end: Math.min(end, total - 1) };
}

function parseId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('无效的录音 ID');
  }
  return id;
}

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

function fail(error: unknown): { ok: false; error: string } {
  const message = error instanceof Error && error.message ? error.message : '操作失败，请稍后重试';
  return { ok: false, error: message };
}

export function registerRoutes(app: WorkbenchServer): void {
  app.route('GET', '/api/bootstrap', async () => {
    try {
      const active = getActiveDevice(app.database);
      const env = await checkBleEnv();
      const settings = readSettings(app.database);
      const recordings = attachQueueStateToList(listRecordings(app.database));
      const payload: BootstrapPayload = {
        app: {
          name: app.manifest.name,
          version: app.manifest.version,
          summary: '蓝牙配对录音卡，自动去重拉取音频并完成转写与总结。',
        },
        device: active?.device ?? null,
        env,
        syncState: getSyncState(),
        settings,
        recordings,
        hasActiveTasks: hasActiveRecordingTasks(app.database),
      };
      return ok(payload);
    } catch (error) {
      return fail(error);
    }
  });

  app.route('GET', '/api/recordings', ({ url }) => {
    try {
      const q = url.searchParams.get('q') ?? '';
      const rawFilter = url.searchParams.get('filter');
      const filter = rawFilter === 'processing' || rawFilter === 'ready' ? rawFilter : 'all';
      const recordings = attachQueueStateToList(listRecordings(app.database, { query: q, filter }));
      return ok({
        recordings,
        hasActiveTasks: hasActiveRecordingTasks(app.database),
        syncState: getSyncState(),
        device: getActiveDevice(app.database)?.device ?? null,
      });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('GET', '/api/recordings/:id', ({ params }) => {
    try {
      const detail = getRecordingDetail(app.database, parseId(params.id));
      if (!detail) return fail(new Error('录音不存在或已删除'));
      return ok(attachQueueState(detail));
    } catch (error) {
      return fail(error);
    }
  });

  app.route('PATCH', '/api/recordings/:id', ({ params, body }) => {
    try {
      const id = parseId(params.id);
      if (!isRecord(body)) return fail(new Error('请求体格式错误'));
      const title = asTrimmedString(body.title, 80);
      if (!title) return fail(new Error('标题不能为空且不超过 80 字'));
      const updated = updateRecordingTitle(app.database, id, title);
      if (!updated) return fail(new Error('录音不存在'));
      return ok(attachQueueState(updated));
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/recordings/:id/prioritize', ({ params }) => {
    try {
      const id = parseId(params.id);
      return ok(prioritizeRecording(app, id));
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/recordings/:id/retry', ({ params }) => {
    try {
      const id = parseId(params.id);
      const detail = getRecordingDetail(app.database, id);
      if (!detail) return fail(new Error('录音不存在'));
      if (detail.source === 'synthetic') return fail(new Error('场景演示不参与录音卡转写'));
      const keepTranscript =
        detail.status === 'failed' &&
        Boolean(detail.transcriptText) &&
        !detail.transcriptText!.includes('片段转写失败') &&
        !detail.errorMessage?.includes('转写');
      if (!keepTranscript) {
        app.database
          .prepare('UPDATE recordings SET transcript_text = NULL, transcript_segments_json = NULL WHERE id = ?')
          .run(id);
      }
      updateRecordingState(app.database, id, { status: 'pending', progressPct: 0, errorMessage: null });
      const prioritized = prioritizeRecording(app, id);
      return ok(prioritized.recording);
    } catch (error) {
      return fail(error);
    }
  });

  app.route('DELETE', '/api/recordings/:id', async ({ params }) => {
    try {
      const id = parseId(params.id);
      removeFromQueue(id);
      const relativePath = deleteRecordingRow(app.database, id);
      if (relativePath) {
        const srcAbs = await app.resources.path('audio', relativePath, 'read').catch(() => null);
        if (srcAbs && existsSync(srcAbs)) {
          const trashRel = `_trash/${Date.now()}-${path.basename(relativePath)}`;
          const trashAbs = await app.resources.path('audio', trashRel, 'write');
          await mkdir(path.dirname(trashAbs), { recursive: true });
          await rename(srcAbs, trashAbs).catch(() => {});
        }
      }
      return ok({ deleted: true });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('GET', '/api/recordings/:id/audio', async ({ params, request }) => {
    try {
      const id = parseId(params.id);
      const info = getRecordingRelativePath(app.database, id);
      if (!info) return new Response('录音不存在', { status: 404 });
      const absPath = await app.resources.path('audio', info.relativePath, 'read');
      if (!existsSync(absPath)) return new Response('音频文件不存在', { status: 404 });

      const fileStat = await stat(absPath);
      const total = fileStat.size;
      const rangeHeader = request.headers.range;
      const range = typeof rangeHeader === 'string' ? parseByteRange(rangeHeader, total) : null;
      if (range === 'unsatisfiable') {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : Math.max(0, total - 1);
      const length = total === 0 ? 0 : end - start + 1;
      // 让流独占文件描述符，取消回听或切换录音时与响应一同释放。
      const file = total ? createReadStream(absPath, { start, end, autoClose: true }) : null;
      const stream = file && (Readable.toWeb(file) as unknown as BodyInit);

      const headers: Record<string, string> = {
        'content-type': contentTypeFor(info.format),
        'accept-ranges': 'bytes',
        'content-length': String(length),
        'cache-control': 'private, no-store',
      };
      if (range) {
        headers['content-range'] = `bytes ${start}-${end}/${total}`;
      }
      return new Response(stream, { status: range ? 206 : 200, headers });
    } catch {
      return new Response('无法读取音频文件', { status: 500 });
    }
  });

  app.route('POST', '/api/uploads/start', async ({ body }) => {
    try {
      if (!isRecord(body)) return fail(new Error('请求体格式错误'));
      const filename = asTrimmedString(body.filename, 180);
      if (!filename) return fail(new Error('缺少文件名'));
      const ext = path.extname(filename).toLowerCase();
      if (!ALLOWED_EXTS.has(ext)) {
        return fail(new Error('仅支持 MP3、M4A、WAV、AAC、OGG、FLAC、WEBM 音频文件'));
      }
      const uploadId = randomUUID();
      const tempDir = await app.resources.path('audio', '_uploads', 'write');
      await mkdir(tempDir, { recursive: true });
      const tempPath = path.join(tempDir, `${uploadId}${ext}`);
      await writeFile(tempPath, Buffer.alloc(0));
      uploadSessions.set(uploadId, { id: uploadId, filename, tempPath, createdAt: Date.now() });
      return ok({ uploadId });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/uploads/:id/chunk', async ({ params, body }) => {
    try {
      const session = uploadSessions.get(params.id ?? '');
      if (!session) return fail(new Error('上传会话已失效，请重新选择文件'));
      if (!isRecord(body) || typeof body.dataBase64 !== 'string') return fail(new Error('无效的数据分片'));
      const chunk = Buffer.from(body.dataBase64, 'base64');
      await appendFile(session.tempPath, chunk);
      return ok({ receivedBytes: chunk.length });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/uploads/:id/finish', async ({ params }) => {
    const id = params.id ?? '';
    const session = uploadSessions.get(id);
    if (!session) return fail(new Error('上传会话不存在'));
    uploadSessions.delete(id);
    try {
      const info = await stat(session.tempPath);
      if (info.size === 0) {
        await unlink(session.tempPath).catch(() => {});
        return fail(new Error('音频文件内容为空'));
      }
      const sha256 = await sha256OfFile(session.tempPath);
      const existing = findRecordingBySha256(app.database, sha256);
      if (existing) {
        await unlink(session.tempPath).catch(() => {});
        const result: UploadResultPayload = {
          recording: attachQueueState(existing),
          duplicate: true,
          message: `检测到相同音频文件（已去重跳过）：${existing.title}`,
        };
        return ok(result);
      }
      const recordedAt = nowIso();
      const stored = await storeAudioInResource(app, session.tempPath, session.filename, recordedAt);
      const settings = readSettings(app.database);
      const created = insertRecording(app.database, {
        dedupeKey: `sha256:${sha256}`,
        contentSha256: sha256,
        deviceSerial: null,
        deviceFilename: session.filename,
        deviceTimestamp: null,
        source: 'upload',
        title: defaultTitleFromFile(session.filename, recordedAt),
        relativePath: stored.relativePath,
        format: stored.format,
        sizeBytes: stored.sizeBytes,
        durationSec: 0,
        recordedAt,
        initialStatus: settings.autoPipeline ? 'pending' : 'ready',
      });
      if (settings.autoPipeline) {
        enqueueRecording(app, created.id);
      }
      const latest = getRecordingDetail(app.database, created.id) ?? created;
      const result: UploadResultPayload = {
        recording: attachQueueState(latest),
        duplicate: false,
        message: settings.autoPipeline ? '导入成功，已开始自动转写与总结' : '导入成功',
      };
      return ok(result);
    } catch (error) {
      await unlink(session.tempPath).catch(() => {});
      return fail(error);
    }
  });

  app.route('GET', '/api/ble/env', async () => {
    try {
      return ok(await checkBleEnv());
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/ble/provision', async () => {
    try {
      return ok(await provisionBleEnv());
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/ble/scan', async () => {
    try {
      if (isSyncRunning()) return fail(new Error('正在同步，请稍后再扫描。'));
      const devices = await scanNearbyCards(5);
      return ok({ devices });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/ble/pair', async ({ body }) => {
    try {
      if (isSyncRunning()) return fail(new Error('正在同步，请稍后再配对。'));
      if (!isRecord(body)) return fail(new Error('请求体格式错误'));
      const address = asTrimmedString(body.address, 120);
      if (!address) return fail(new Error('请选择要配对的录音卡'));
      const name = asTrimmedString(body.name, 80) ?? 'AI PEN 录音卡';
      const settings = readSettings(app.database);
      const requestedMode: PairRequestMode =
        body.mode === 'legacy_verify' ? 'legacy_verify' : settings.strictSecurity ? 'strict' : 'legacy_verify';
      const hostToken = randomBytes(16).toString('hex');
      const paired = await pairCardViaBle({ address, name, hostToken, pairMode: requestedMode });

      if (paired.outcome === 'legacy_unprotected') {
        const blocked: PairResultPayload = {
          outcome: 'legacy_unprotected',
          firmware: paired.device.firmware,
          serial: paired.device.serial,
          name: paired.device.name || name,
          message: paired.message,
        };
        return ok(blocked);
      }

      const saved = savePairedDevice(app.database, {
        serial: paired.device.serial,
        bleAddress: paired.device.bleAddress || address,
        name: paired.device.name || name,
        mac: paired.device.mac,
        firmware: paired.device.firmware,
        pairingMode: paired.pairingMode,
        hostToken,
        batteryPct: paired.device.batteryPct,
        freeSpacePct: paired.device.freeSpacePct,
        storageFormat: paired.device.storageFormat,
      });

      void triggerDeviceSync(app, { silent: false });

      const result: PairResultPayload = {
        outcome: 'paired',
        device: saved,
        pairingMode: paired.pairingMode,
        syncStarted: true,
        message:
          paired.pairingMode === 'button_confirmed'
            ? '已完成录音卡硬件按键确认绑定（硬件门禁已生效），正在自动拉取录音…'
            : `已通过物理双击验卡完成过渡绑定（旧固件 ${saved.firmware ?? '1.0.9'} 尚未启用硬件门禁），正在自动拉取录音…`,
      };
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  });

  app.route('POST', '/api/ble/sync', async ({ body }) => {
    try {
      const active = getActiveDevice(app.database);
      if (!active) return fail(new Error('尚未配对录音卡，请先点击「蓝牙配对录音卡」'));
      if (isSyncRunning()) return ok({ started: false, syncState: getSyncState() });
      if (isBleBusy()) return fail(new Error('蓝牙正在执行其他操作，请稍后重试。'));
      let reconnectId: string | undefined;
      if (isRecord(body) && body.reconnectId !== undefined) {
        const id = asTrimmedString(body.reconnectId, 64);
        if (!id || getSyncState().reconnectId !== id) return fail(new Error('这次确认已过期，请重新同步。'));
        reconnectId = id;
      }
      let transport: SyncTransportMode | undefined;
      if (isRecord(body) && (body.transport === 'auto' || body.transport === 'wifi' || body.transport === 'ble')) {
        transport = body.transport;
      }
      void triggerDeviceSync(app, { silent: false, transport, reconnectId });
      return ok({ started: true, syncState: getSyncState() });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('GET', '/api/ble/sync-status', () => {
    return ok({
      syncState: getSyncState(),
      device: getActiveDevice(app.database)?.device ?? null,
      hasActiveTasks: hasActiveRecordingTasks(app.database),
    });
  });

  app.route('DELETE', '/api/ble/device', async () => {
    try {
      if (isSyncRunning() || isBleBusy()) return fail(new Error('蓝牙正在使用中，请稍后再解除配对。'));
      const active = getActiveDevice(app.database);
      let hardwareCleared = false;
      if (active && active.device.pairingMode === 'button_confirmed' && active.hostToken) {
        hardwareCleared = await unbindCardViaBle({
          address: active.device.bleAddress,
          prefer: active.device.name,
          hostToken: active.hostToken,
        });
      }
      unbindActiveDevice(app.database);
      return ok({ unbound: true, hardwareCleared });
    } catch (error) {
      return fail(error);
    }
  });

  app.route('PATCH', '/api/settings', ({ body }) => {
    try {
      if (!isRecord(body)) return fail(new Error('请求体格式错误'));
      const patch: Partial<ReturnType<typeof readSettings>> = {};
      if (body.autoSync !== undefined) {
        const v = asBoolean(body.autoSync);
        if (v === null) return fail(new Error('autoSync 必须为布尔值'));
        patch.autoSync = v;
      }
      if (body.autoPipeline !== undefined) {
        const v = asBoolean(body.autoPipeline);
        if (v === null) return fail(new Error('autoPipeline 必须为布尔值'));
        patch.autoPipeline = v;
      }
      if (body.speakerDiarization !== undefined) {
        const v = asBoolean(body.speakerDiarization);
        if (v === null) return fail(new Error('speakerDiarization 必须为布尔值'));
        patch.speakerDiarization = v;
      }
      if (body.strictSecurity !== undefined) {
        const v = asBoolean(body.strictSecurity);
        if (v === null) return fail(new Error('strictSecurity 必须为布尔值'));
        patch.strictSecurity = v;
      }
      if (body.wifiPreferred !== undefined) {
        const v = asBoolean(body.wifiPreferred);
        if (v === null) return fail(new Error('wifiPreferred 必须为布尔值'));
        patch.wifiPreferred = v;
      }
      if (body.syncIntervalMin !== undefined) {
        const v = asBoundedInt(body.syncIntervalMin, 1, 60);
        if (v === null) return fail(new Error('同步间隔需为 1~60 分钟'));
        patch.syncIntervalMin = v;
      }
      if (body.greetingColumns !== undefined) {
        const v = asGreetingColumns(body.greetingColumns);
        if (v === null) return fail(new Error('表格列配置格式无效'));
        patch.greetingColumns = v;
      }
      return ok(writeSettings(app.database, patch));
    } catch (error) {
      return fail(error);
    }
  });
}
