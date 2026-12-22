// ABOUTME: 后台自动流水线（Host Audio 转写 → Host LLM 总结）与蓝牙增量去重同步调度器。

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WorkbenchServer } from '../../sdk/runtime.mjs';
import type {
  GreetingEntry,
  PrioritizeResultPayload,
  RecordingSummaryItem,
  SyncState,
  SyncTransportMode,
  TranscriptSegment,
} from '../contracts/app';
import { isBleBusy, ReconnectCandidate, syncCardViaBle, type BridgeTransportArg, type DownloadedBleFile } from './ble-bridge';
import {
  attachDeviceMetaToExisting,
  buildBleDedupeKey,
  findRecordingByDedupeKey,
  findRecordingBySha256,
  getActiveDevice,
  getRecordingDetail,
  getRecordingRelativePath,
  insertRecording,
  listKnownDeviceFiles,
  nowIso,
  readSettings,
  saveSummary,
  saveTranscript,
  updateDeviceTelemetry,
  updateRecordingState,
} from './db';
import { createPipelineScheduler } from './scheduler';

let boundApp: WorkbenchServer | null = null;
let syncTimer: ReturnType<typeof setInterval> | null = null;
let nextAutoSyncAt = 0;
let syncRunning = false;
let pendingReconnect: { id: string; serial: string; pairedAt: string; address: string; expires: number; transport: BridgeTransportArg } | null = null;

export function isSyncRunning(): boolean {
  return syncRunning;
}

function markRecordingStarting(app: WorkbenchServer, id: number): void {
  const detail = getRecordingDetail(app.database, id);
  if (!detail || detail.status !== 'pending') return;
  if (!detail.transcriptText) {
    updateRecordingState(app.database, id, {
      status: 'transcribing',
      progressPct: Math.max(detail.progressPct, 2),
      errorMessage: null,
    });
  } else {
    updateRecordingState(app.database, id, {
      status: 'summarizing',
      progressPct: Math.max(detail.progressPct, 80),
      errorMessage: null,
    });
  }
}

const scheduler = createPipelineScheduler({
  onStartSync: (id) => {
    if (boundApp) markRecordingStarting(boundApp, id);
  },
  runTask: async (id) => {
    if (boundApp) await processRecording(boundApp, id);
  },
});

let currentSyncState: SyncState = {
  phase: 'idle',
  transport: null,
  message: '',
  totalOnDevice: 0,
  totalNew: 0,
  downloadedCount: 0,
  skippedCount: 0,
  currentFile: null,
  bytesDone: 0,
  bytesTotal: 0,
  wifiSsid: null,
  updatedAt: null,
};

export function getSyncState(): SyncState {
  if (pendingReconnect && pendingReconnect.expires <= Date.now()) {
    pendingReconnect = null;
    setSyncState({ message: '上次发现的录音卡已过期，请唤醒卡片后重新同步。' });
  }
  return { ...currentSyncState, reconnectId: pendingReconnect?.id ?? null };
}

function setSyncState(patch: Partial<SyncState>): void {
  currentSyncState = {
    ...currentSyncState,
    ...patch,
    updatedAt: nowIso(),
  };
}

export function enqueueRecording(app: WorkbenchServer, recordingId: number, options?: { defer?: boolean }): void {
  boundApp = app;
  scheduler.enqueue(recordingId, options);
}

export function removeFromQueue(recordingId: number): void {
  scheduler.remove(recordingId);
}

export function attachQueueState<T extends RecordingSummaryItem>(item: T): T {
  const meta = scheduler.getQueueMeta(item.id);
  return {
    ...item,
    queuePosition: item.status === 'pending' ? meta.queuePosition : null,
    queueTotal: meta.queueTotal,
    isPrioritized: item.status === 'pending' || item.status === 'transcribing' || item.status === 'summarizing' ? meta.isPrioritized : false,
  };
}

export function attachQueueStateToList<T extends RecordingSummaryItem>(items: T[]): T[] {
  return items.map((item) => attachQueueState(item));
}

export function prioritizeRecording(app: WorkbenchServer, recordingId: number): PrioritizeResultPayload {
  boundApp = app;
  const detail = getRecordingDetail(app.database, recordingId);
  if (!detail) {
    throw new Error('录音不存在或已删除');
  }

  if (detail.status === 'ready') {
    return {
      action: 'already_done',
      message: '该录音已完成转写与总结',
      recording: attachQueueState(detail),
    };
  }

  if (detail.status === 'failed') {
    const keepTranscript =
      Boolean(detail.transcriptText) &&
      !detail.transcriptText!.includes('片段转写失败') &&
      !detail.errorMessage?.includes('转写');
    if (!keepTranscript) {
      app.database
        .prepare('UPDATE recordings SET transcript_text = NULL, transcript_segments_json = NULL WHERE id = ?')
        .run(recordingId);
    }
    updateRecordingState(app.database, recordingId, { status: 'pending', progressPct: 0, errorMessage: null });
  }

  const action = scheduler.prioritize(recordingId);
  const updated = getRecordingDetail(app.database, recordingId);
  if (!updated) {
    throw new Error('录音不存在或已删除');
  }

  let message: string;
  switch (action) {
    case 'started_immediately':
      message = '已插队，正在立即开始转写与总结';
      break;
    case 'queued_front':
      message = '已插队至队首，当前处理任务完成后将第一时间开始';
      break;
    case 'deferred_wifi':
      message = '已置顶优先，卡片 Wi-Fi 同步完成恢复网络后将最先处理';
      break;
    case 'already_running':
      message = '该录音已在处理中';
      break;
  }

  return {
    action,
    message,
    recording: attachQueueState(updated),
  };
}

function formatSpeaker(raw: string | number | undefined): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (text.startsWith('说话人') || text.startsWith('Speaker')) return text;
  return `说话人 ${text}`;
}

const MAX_TRANSCRIBE_ATTEMPTS = 3;
const MAX_SUMMARIZE_ATTEMPTS = 3;
const CBR_MP3_FRAME_BYTES = 144; // MemoTalk S1: MPEG-2 Layer III, 16kHz Mono 32kbps CBR (36ms/帧)
const CBR_MP3_FRAME_MS = 36;
const CBR_MP3_CHUNK_FRAMES = 3_333; // 3,333 帧 ≈ 精确 2 分钟 (120 秒, 479,952 B)，显著降低长音频上游 ASR 断流率

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.code === 'string' && rec.code) return rec.code;
  }
  if (error instanceof Error) {
    const m = /（([A-Z0-9_]+)）|\b(AUDIO_[A-Z0-9_]+|LLM_[A-Z0-9_]+|HOST_[A-Z0-9_]+)\b/.exec(error.message);
    if (m) return m[1] ?? m[2] ?? '';
  }
  return '';
}

function isCreditsExhausted(code: string, message: string): boolean {
  return /HOST_CREDITS_EXHAUSTED|INSUFFICIENT_CREDITS/i.test(`${code} ${message}`);
}

function isRetryableAsrError(code: string, message: string): boolean {
  const hay = `${code} ${message}`;
  if (isCreditsExhausted(code, message)) return false;
  if (/AUDIO_NOT_FOUND|AUDIO_FORMAT_UNSUPPORTED|AUDIO_METADATA_INVALID|PERMISSION|FORBIDDEN/i.test(hay)) return false;
  return /AUDIO_ASR_FAILED|AUDIO_PROCESS_FAILED|HOST_TRANSPORT_FAILED|TIMEOUT|502|503|504|429|ECONNRESET|ETIMEDOUT|NETWORK|FETCH|STREAM|SOCKET/i.test(
    hay,
  );
}

function isRetryableLlmError(code: string, message: string): boolean {
  const hay = `${code} ${message}`;
  if (isCreditsExhausted(code, message)) return false;
  return /LLM_HTTP_5\d\d|LLM_HTTP_429|HOST_TRANSPORT_FAILED|TIMEOUT|502|503|504|429|ECONNRESET|ETIMEDOUT|NETWORK|SOCKET/i.test(
    hay,
  );
}

interface SingleTranscribeResult {
  text: string;
  segments: TranscriptSegment[];
  durationSec: number;
}

async function transcribeResourceOnce(
  app: WorkbenchServer,
  idTag: string,
  relativePath: string,
  speakerDiarization: boolean,
  denoise: boolean,
  onProgressRatio?: (ratio: number) => void,
): Promise<SingleTranscribeResult> {
  const { jobId } = await app.host.audio.transcribeFile({
    input: { resourceId: 'audio', relativePath },
    idempotencyKey: `rec-${idTag}-${randomUUID()}`,
    speakerDiarizationEnabled: speakerDiarization,
    ...(denoise ? { preprocess: { denoise: true } } : {}),
  });

  let finalText = '';
  let finalSegments: TranscriptSegment[] = [];
  let finalDurationSec = 0;
  let failedCode: string | null = null;

  try {
    for await (const frame of app.host.audio.events({ jobId })) {
      if (frame.type === 'event') {
        const evt = frame.event;
        if (evt.type === 'progress' && evt.durationMs > 0 && onProgressRatio) {
          onProgressRatio(Math.min(1, Math.max(0, evt.processedMs / evt.durationMs)));
        } else if (evt.type === 'error') {
          failedCode = evt.errorCode;
        }
      } else if (frame.type === 'result') {
        const job = frame.job;
        if (job.status === 'failed' || job.status === 'cancelled') {
          failedCode = job.errorCode ?? job.status;
        } else {
          finalText = job.text.trim();
          if (job.durationMs > 0) finalDurationSec = Math.round(job.durationMs / 1000);
          finalSegments = job.utterances
            .map((u) => ({
              speaker: formatSpeaker(u.speaker?.displayName ?? u.speakerId),
              text: u.text.trim(),
              startMs: typeof u.startTimeMs === 'number' ? Math.max(0, Math.round(u.startTimeMs)) : 0,
              endMs: typeof u.endTimeMs === 'number' ? Math.max(0, Math.round(u.endTimeMs)) : 0,
            }))
            .filter((s) => s.text.length > 0);
        }
      }
    }
  } catch (streamError) {
    // 事件流瞬时中断时先向 Host 查询最终作业结果，避免误判已完成任务
    try {
      const latest = await app.host.audio.get({ jobId });
      if (latest.status === 'succeeded') {
        finalText = latest.text.trim();
        if (latest.durationMs > 0) finalDurationSec = Math.round(latest.durationMs / 1000);
        finalSegments = latest.utterances
          .map((u) => ({
            speaker: formatSpeaker(u.speaker?.displayName ?? u.speakerId),
            text: u.text.trim(),
            startMs: typeof u.startTimeMs === 'number' ? Math.max(0, Math.round(u.startTimeMs)) : 0,
            endMs: typeof u.endTimeMs === 'number' ? Math.max(0, Math.round(u.endTimeMs)) : 0,
          }))
          .filter((s) => s.text.length > 0);
      } else if (latest.status === 'failed' || latest.status === 'cancelled') {
        failedCode = latest.errorCode ?? latest.status;
      } else {
        throw streamError;
      }
    } catch {
      throw streamError;
    }
  }

  if (!finalText && !failedCode) {
    const latest = await app.host.audio.get({ jobId });
    if (latest.status === 'failed' || latest.status === 'cancelled') {
      failedCode = latest.errorCode ?? latest.status;
    } else if (latest.text.trim()) {
      finalText = latest.text.trim();
      if (latest.durationMs > 0) finalDurationSec = Math.round(latest.durationMs / 1000);
      finalSegments = latest.utterances
        .map((u) => ({
          speaker: formatSpeaker(u.speaker?.displayName ?? u.speakerId),
          text: u.text.trim(),
          startMs: typeof u.startTimeMs === 'number' ? Math.max(0, Math.round(u.startTimeMs)) : 0,
          endMs: typeof u.endTimeMs === 'number' ? Math.max(0, Math.round(u.endTimeMs)) : 0,
        }))
        .filter((s) => s.text.length > 0);
    }
  }

  if (failedCode) {
    throw Object.assign(new Error(`语音转写失败（${failedCode}）`), { code: failedCode });
  }
  return { text: finalText, segments: finalSegments, durationSec: finalDurationSec };
}

async function transcribeResourceWithRetry(
  app: WorkbenchServer,
  idTag: string,
  relativePath: string,
  speakerDiarization: boolean,
  maxAttempts: number,
  onProgressRatio?: (ratio: number) => void,
): Promise<SingleTranscribeResult> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // 渐进式自愈梯队：第 1 次原声，第 2 次开启降噪预处理，第 3 次关闭发言人聚类+降噪
    const useDenoise = attempt >= 2;
    const useDiarization = attempt >= 3 ? false : speakerDiarization;
    try {
      return await transcribeResourceOnce(
        app,
        `${idTag}-a${attempt}`,
        relativePath,
        useDiarization,
        useDenoise,
        onProgressRatio,
      );
    } catch (error) {
      lastError = error;
      const code = extractErrorCode(error);
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt >= maxAttempts || !isRetryableAsrError(code, msg)) {
        throw error;
      }
      await sleepMs(attempt === 1 ? 3000 : 6000);
    }
  }
  throw lastError;
}

/** 校验是否为 MemoTalk S1 16kHz 32kbps CBR 144B 帧对齐 MP3。 */
function isAlignedCbr144Mp3(buf: Buffer): boolean {
  if (buf.length < CBR_MP3_FRAME_BYTES * 20) return false;
  let aligned = 0;
  const checkFrames = Math.min(60, Math.floor(buf.length / CBR_MP3_FRAME_BYTES));
  for (let i = 0; i < checkFrames; i += 1) {
    const off = i * CBR_MP3_FRAME_BYTES;
    if (buf[off] === 0xff && (buf[off + 1] & 0xfe) === 0xf2) aligned += 1;
  }
  return aligned >= Math.floor(checkFrames * 0.9);
}

function fmtMmSs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

/** 将长 CBR MP3 按 5 分钟精确帧边界切分并逐段带渐进重试转写，再拼接时间轴。 */
async function transcribeLongMp3InChunks(
  app: WorkbenchServer,
  id: number,
  relativePath: string,
  speakerDiarization: boolean,
): Promise<SingleTranscribeResult | null> {
  const absPath = await app.resources.path('audio', relativePath, 'read');
  if (!existsSync(absPath)) return null;
  const buf = await readFile(absPath);
  if (!isAlignedCbr144Mp3(buf)) return null;

  const totalFrames = Math.floor(buf.length / CBR_MP3_FRAME_BYTES);
  if (totalFrames <= CBR_MP3_CHUNK_FRAMES) return null;

  const chunkCount = Math.ceil(totalFrames / CBR_MP3_CHUNK_FRAMES);
  const tempRelPaths: string[] = [];
  const allTexts: string[] = [];
  const allSegments: TranscriptSegment[] = [];
  let succeededChunks = 0;
  let lastChunkError: unknown = null;

  try {
    for (let idx = 0; idx < chunkCount; idx += 1) {
      const startFrame = idx * CBR_MP3_CHUNK_FRAMES;
      const endFrame = Math.min(totalFrames, startFrame + CBR_MP3_CHUNK_FRAMES);
      const slice = buf.subarray(startFrame * CBR_MP3_FRAME_BYTES, endFrame * CBR_MP3_FRAME_BYTES);
      const chunkRel = `_chunks/rec-${id}-p${idx + 1}-${Date.now().toString(36)}.mp3`;
      const chunkAbs = await app.resources.path('audio', chunkRel, 'write');
      await mkdir(path.dirname(chunkAbs), { recursive: true });
      await writeFile(chunkAbs, slice);
      tempRelPaths.push(chunkRel);

      const offsetMs = startFrame * CBR_MP3_FRAME_MS;
      const endMs = endFrame * CBR_MP3_FRAME_MS;
      try {
        const chunkRes = await transcribeResourceWithRetry(
          app,
          `${id}-c${idx + 1}`,
          chunkRel,
          speakerDiarization,
          MAX_TRANSCRIBE_ATTEMPTS,
          (ratio) => {
            const overall = (idx + ratio) / chunkCount;
            const pct = Math.min(72, Math.max(15, Math.round(15 + overall * 57)));
            updateRecordingState(app.database, id, { status: 'transcribing', progressPct: pct });
          },
        );
        succeededChunks += 1;
        if (chunkRes.text) allTexts.push(chunkRes.text);
        for (const seg of chunkRes.segments) {
          allSegments.push({
            speaker: seg.speaker,
            text: seg.text,
            startMs: seg.startMs + offsetMs,
            endMs: seg.endMs > 0 ? seg.endMs + offsetMs : seg.startMs + offsetMs,
          });
        }
      } catch (chunkErr) {
        lastChunkError = chunkErr;
        const code = extractErrorCode(chunkErr);
        const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
        if (isCreditsExhausted(code, msg)) throw chunkErr;
        const note = `[${fmtMmSs(offsetMs)}-${fmtMmSs(endMs)} 片段转写失败，已自动跳过]`;
        allTexts.push(note);
        allSegments.push({ speaker: null, text: note, startMs: offsetMs, endMs });
      }
      const donePct = Math.min(72, Math.round(15 + ((idx + 1) / chunkCount) * 57));
      updateRecordingState(app.database, id, { status: 'transcribing', progressPct: donePct });
    }

    if (succeededChunks === 0) {
      throw lastChunkError ?? new Error('语音转写失败（所有分段均未能识别）');
    }

    return {
      text: allTexts.join('\n').trim(),
      segments: allSegments,
      durationSec: Math.round((totalFrames * CBR_MP3_FRAME_MS) / 1000),
    };
  } finally {
    for (const rel of tempRelPaths) {
      const abs = await app.resources.path('audio', rel, 'write').catch(() => null);
      if (abs) await unlink(abs).catch(() => {});
    }
  }
}

async function runTranscribe(
  app: WorkbenchServer,
  id: number,
): Promise<{ text: string; segments: TranscriptSegment[]; durationSec: number }> {
  const fileInfo = getRecordingRelativePath(app.database, id);
  if (!fileInfo) throw new Error('录音文件记录不存在');

  const settings = readSettings(app.database);
  updateRecordingState(app.database, id, { status: 'transcribing', progressPct: 5, errorMessage: null });

  let probedDurationSec = 0;
  try {
    const probe = await app.host.audio.probe({ resourceId: 'audio', relativePath: fileInfo.relativePath });
    probedDurationSec = Math.max(0, Math.round(probe.durationMs / 1000));
    if (probedDurationSec > 0) {
      updateRecordingState(app.database, id, { status: 'transcribing', progressPct: 12, durationSec: probedDurationSec });
    }
  } catch {
    // probe 失败时继续尝试直接转写或分片转写
  }

  let result: SingleTranscribeResult | null = null;
  const isMp3 = fileInfo.format.toLowerCase() === 'mp3';

  // 超长 MP3（> 90 分钟）直接走 5 分钟帧对齐分片转写，规避单任务时长上限（AUDIO_METADATA_INVALID）
  if (isMp3 && probedDurationSec > 5400) {
    result = await transcribeLongMp3InChunks(app, id, fileInfo.relativePath, settings.speakerDiarization);
  }

  if (!result) {
    try {
      // 长录音（> 10 分钟）整文件最多尝试 1 次，失败立即切换 5 分钟分片渐进重试，避免整文件反复耗时
      const directAttempts = isMp3 && probedDurationSec > 600 ? 1 : MAX_TRANSCRIBE_ATTEMPTS;
      result = await transcribeResourceWithRetry(
        app,
        String(id),
        fileInfo.relativePath,
        settings.speakerDiarization,
        directAttempts,
        (ratio) => {
          const pct = Math.min(72, Math.max(15, Math.round(15 + ratio * 57)));
          updateRecordingState(app.database, id, { status: 'transcribing', progressPct: pct });
        },
      );
    } catch (directError) {
      const code = extractErrorCode(directError);
      const msg = directError instanceof Error ? directError.message : String(directError);
      if (isMp3 && !isCreditsExhausted(code, msg)) {
        const chunked = await transcribeLongMp3InChunks(app, id, fileInfo.relativePath, settings.speakerDiarization);
        if (chunked) {
          result = chunked;
        } else {
          throw directError;
        }
      } else {
        throw directError;
      }
    }
  }

  const finalText = result.text.trim() || '（录音中未识别到清晰人声内容）';
  const finalDurationSec = result.durationSec > 0 ? result.durationSec : probedDurationSec;
  return { text: finalText, segments: result.segments, durationSec: finalDurationSec };
}

const SUMMARY_SYSTEM_PROMPT = [
  '你是精炼、客观的中文录音总结助手。',
  '严格基于提供的录音转写文本提炼内容，不要编造转写中未出现的人名、公司、职务、数字、日期或结论。',
  'title 不超过 20 个汉字，准确概括主题。',
  'summary 用 2~4 句流畅中文概括核心内容与结论。',
  'keyPoints 提取 3~6 条精炼要点；如果文本很短可少于 3 条。',
  'actionItems 只提取文本中明确提到的待办、跟进事项或承诺，没有则返回空数组。',
  'tags 给出 2~4 个简短中文标签（2~5 个字，不带 #）。',
  '【打招呼场景识别与逐人表格提取】',
  '判断这段录音是否属于“与他人打招呼 / 问好 / 寒暄 / 逐一见面问候”的场景（例如向某人或多位同事/朋友/嘉宾说你好、嗨、早安、打个招呼、好久不见、自我介绍问好等）。',
  '若符合打招呼场景：',
  '  1) 将 isGreetingScene 设为 true；',
  '  2) 在 greetingEntries 中为“每一位”被打招呼或互相问候的人单独输出一条记录 { person, companyRole, timestamp, greeting, note }（每人必须独立占一行，不要把多个人合并在同一行）；',
  '     - person：打招呼对象的姓名、称呼或身份（严格来自转写文本，如「张三」「李总」「王老师」「大家」）；',
  '     - companyRole：对方的公司、团队或身份职务（严格来自转写文本中提及的信息，如「字节跳动 · 产品总监」「客户方采购负责人」「同事」；若转写中未提及任何公司或身份信息则填空字符串 ""，严禁猜测或编造）；',
  '     - timestamp：该次打招呼在音频中发生的时间点（格式如 "00:18" 或 "01:02:15"，严格取自上方转写片段对应的 [MM:SS] 时间戳；若转写无时间戳或无法定位则填空字符串 ""）；',
  '     - greeting：具体的打招呼内容或简短互动要点；',
  '     - note：对方的回应或补充备注（如无则填空字符串 ""）；',
  '  3) 若只是对集体打招呼（如「大家好」「各位朋友」），也请至少提取一行（如 person 为「大家」）。',
  '若不符合打招呼场景（如普通工作会议、技术讨论、个人口述备忘或无有效人声；即使会议开头随口说了一句“大家好今天我们开会”也不算打招呼场景）：必须将 isGreetingScene 设为 false，且 greetingEntries 返回空数组 []。',
].join('\n');

const SUMMARY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'summary', 'keyPoints', 'actionItems', 'tags', 'isGreetingScene', 'greetingEntries'],
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    keyPoints: { type: 'array', items: { type: 'string' } },
    actionItems: { type: 'array', items: { type: 'string' } },
    tags: { type: 'array', items: { type: 'string' } },
    isGreetingScene: { type: 'boolean' },
    greetingEntries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['person', 'companyRole', 'timestamp', 'greeting', 'note'],
        properties: {
          person: { type: 'string' },
          companyRole: { type: 'string' },
          timestamp: { type: 'string' },
          greeting: { type: 'string' },
          note: { type: 'string' },
        },
      },
    },
  },
};

function extractJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function toStringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, max);
}

function formatTimestampMsLabel(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function parseTimestampLabel(raw: string): { timestamp: string; timestampMs: number | null } {
  const cleaned = raw.trim().replace(/^\[|\]$/g, '').split(/[–—~-]/)[0]?.trim() ?? '';
  if (!cleaned) return { timestamp: '', timestampMs: null };
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(cleaned);
  if (!match) return { timestamp: '', timestampMs: null };
  let totalSec = 0;
  if (match[3] !== undefined) {
    const h = Number(match[1]);
    const m = Number(match[2]);
    const s = Number(match[3]);
    if (m >= 60 || s >= 60) return { timestamp: '', timestampMs: null };
    totalSec = h * 3600 + m * 60 + s;
  } else {
    const m = Number(match[1]);
    const s = Number(match[2]);
    if (s >= 60) return { timestamp: '', timestampMs: null };
    totalSec = m * 60 + s;
  }
  const timestampMs = totalSec * 1000;
  return { timestamp: formatTimestampMsLabel(timestampMs), timestampMs };
}

function findMentionTimestampMs(person: string, segments: TranscriptSegment[]): number | null {
  const needle = person.trim();
  if (needle.length < 2 || /^(?:大家|各位|现场朋友|一位同事|同事|朋友)$/.test(needle)) return null;
  const hit = segments.find((seg) => seg.text.includes(needle));
  return hit ? Math.max(0, Math.round(hit.startMs)) : null;
}

function toGreetingEntries(value: unknown, segments: TranscriptSegment[], max = 50): GreetingEntry[] {
  if (!Array.isArray(value)) return [];
  const rows: GreetingEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const person = typeof rec.person === 'string' ? rec.person.trim() : '';
    if (!person) continue;
    const companyRole = typeof rec.companyRole === 'string' ? rec.companyRole.trim() : '';
    const rawTs = typeof rec.timestamp === 'string' ? rec.timestamp : '';
    let parsedTs = parseTimestampLabel(rawTs);
    if (parsedTs.timestampMs === null && segments.length > 0) {
      const inferredMs = findMentionTimestampMs(person, segments);
      if (inferredMs !== null) {
        parsedTs = { timestamp: formatTimestampMsLabel(inferredMs), timestampMs: inferredMs };
      }
    }
    const greeting = typeof rec.greeting === 'string' ? rec.greeting.trim() : '';
    const note = typeof rec.note === 'string' ? rec.note.trim() : '';
    rows.push({
      person: person.slice(0, 60),
      companyRole: companyRole.slice(0, 100),
      timestamp: parsedTs.timestamp,
      timestampMs: parsedTs.timestampMs,
      greeting: (greeting || '打招呼问好').slice(0, 200),
      note: note.slice(0, 200),
    });
    if (rows.length >= max) break;
  }
  return rows;
}

function formatTranscriptForSummary(transcriptText: string, segments: TranscriptSegment[]): string {
  if (segments.length === 0) return transcriptText;
  return segments
    .map((seg) => {
      const ts = formatTimestampMsLabel(seg.startMs);
      const speaker = seg.speaker ? `${seg.speaker}：` : '';
      return `[${ts}] ${speaker}${seg.text}`;
    })
    .join('\n');
}

async function runSummarize(
  app: WorkbenchServer,
  id: number,
  transcriptText: string,
  segments: TranscriptSegment[],
  currentTitle: string,
): Promise<void> {
  updateRecordingState(app.database, id, { status: 'summarizing', progressPct: 82, errorMessage: null });

  const formattedTranscript = formatTranscriptForSummary(transcriptText, segments);
  const clipped =
    formattedTranscript.length > 48000
      ? `${formattedTranscript.slice(0, 48000)}\n[后续内容因超长已截断]`
      : formattedTranscript;
  const prompt = `以下是录音转写全文（原文件名/标题：${currentTitle}）：\n\n${clipped}`;

  let raw: Record<string, unknown> | null = null;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= MAX_SUMMARIZE_ATTEMPTS; attempt += 1) {
    try {
      try {
        const res = await app.host.llm.generateObject({
          prompt,
          system: SUMMARY_SYSTEM_PROMPT,
          temperature: 0.2,
          schema: SUMMARY_SCHEMA,
        });
        if (res.object && typeof res.object === 'object' && !Array.isArray(res.object)) {
          raw = res.object as Record<string, unknown>;
        }
      } catch (objErr) {
        const code = extractErrorCode(objErr);
        const msg = objErr instanceof Error ? objErr.message : String(objErr);
        if (isCreditsExhausted(code, msg) || isRetryableLlmError(code, msg)) {
          throw objErr;
        }
        // 非瞬时网络/限流错时才退回文本 JSON 抽取
      }

      if (!raw) {
        const fallback = await app.host.llm.generateText({
          prompt: `${prompt}\n\n请仅输出 JSON 对象，包含 title、summary、keyPoints、actionItems、tags、isGreetingScene（布尔值）、greetingEntries（数组，元素为 {person, companyRole, timestamp, greeting, note}）字段，不要包含 Markdown 代码块或多余解释。`,
          system: SUMMARY_SYSTEM_PROMPT,
          temperature: 0.2,
        });
        raw = extractJsonObject(fallback.text);
      }
      if (raw) break;
    } catch (err) {
      lastError = err;
      const code = extractErrorCode(err);
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt >= MAX_SUMMARIZE_ATTEMPTS || !isRetryableLlmError(code, msg)) {
        throw err;
      }
      await sleepMs(attempt === 1 ? 3000 : 8000);
    }
  }

  if (!raw) {
    if (lastError) throw lastError;
    throw new Error('AI 总结返回格式无法解析，请点击重试');
  }

  const aiTitle = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 40) : undefined;
  const summaryText = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : transcriptText.slice(0, 140);
  const keyPoints = toStringList(raw.keyPoints, 8);
  const actionItems = toStringList(raw.actionItems, 10);
  const tags = toStringList(raw.tags, 4);
  const greetingEntries = toGreetingEntries(raw.greetingEntries, segments);
  const isGreetingScene = raw.isGreetingScene === true || greetingEntries.length > 0;

  const shouldReplaceTitle =
    aiTitle !== undefined &&
    (/^(?:[0-9A-F]{8,}_20\d{10}|录音\s*\d|\d{4}-\d{2}-\d{2})/.test(currentTitle) ||
      currentTitle.endsWith('.mp3') ||
      currentTitle.endsWith('.m4a') ||
      currentTitle.endsWith('.wav'));

  saveSummary(app.database, id, {
    title: shouldReplaceTitle ? aiTitle : undefined,
    summaryText,
    keyPoints,
    actionItems,
    tags,
    isGreetingScene,
    greetingEntries: isGreetingScene ? greetingEntries : [],
  });
}

async function processRecording(app: WorkbenchServer, id: number): Promise<void> {
  const detail = getRecordingDetail(app.database, id);
  if (!detail) return;
  try {
    let transcriptText = detail.transcriptText;
    let transcriptSegments = detail.transcriptSegments;
    if (!transcriptText) {
      const result = await runTranscribe(app, id);
      saveTranscript(app.database, id, result.text, result.segments, result.durationSec);
      transcriptText = result.text;
      transcriptSegments = result.segments;
    }
    await runSummarize(app, id, transcriptText, transcriptSegments, detail.title);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateRecordingState(app.database, id, { status: 'failed', errorMessage: message });
  }
}

export function parseRecordedAt(filename: string, timestampSec: number | null): string {
  if (timestampSec && timestampSec > 1_500_000_000 && timestampSec < 4_102_444_800) {
    return new Date(timestampSec * 1000).toISOString();
  }
  const matched = /_(20\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/.exec(filename);
  if (matched) {
    const [, y, m, d, hh, mm, ss] = matched;
    const parsed = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss ?? '00'}`);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return nowIso();
}

export function defaultTitleFromFile(filename: string, recordedAtIso: string): string {
  const base = path.basename(filename, path.extname(filename));
  if (/^[0-9A-Fa-f]{8,}_20\d{10,12}$/.test(base)) {
    const dt = new Date(recordedAtIso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `录音 ${dt.getMonth() + 1}月${dt.getDate()}日 ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  }
  return base.slice(0, 60) || '未命名录音';
}

export async function sha256OfFile(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

export async function storeAudioInResource(
  app: WorkbenchServer,
  tempPath: string,
  originalFilename: string,
  recordedAtIso: string,
): Promise<{ relativePath: string; sizeBytes: number; format: string }> {
  const ext = path.extname(originalFilename).toLowerCase().replace(/^\./, '') || 'mp3';
  const safeFormat = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'webm'].includes(ext) ? ext : 'mp3';
  const monthFolder = recordedAtIso.slice(0, 7);
  const safeStem = path.basename(originalFilename, path.extname(originalFilename)).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 48) || 'recording';
  const relativePath = `${monthFolder}/${safeStem}_${Date.now().toString(36)}.${safeFormat}`;
  const targetAbs = await app.resources.path('audio', relativePath, 'write');
  await mkdir(path.dirname(targetAbs), { recursive: true });
  await rename(tempPath, targetAbs);
  const info = await stat(targetAbs);
  return { relativePath, sizeBytes: info.size, format: safeFormat };
}

async function ingestDownloadedBleFile(
  app: WorkbenchServer,
  deviceSerial: string,
  file: DownloadedBleFile,
  autoPipeline: boolean,
  enqueueNow: boolean,
): Promise<{ status: 'added'; id: number } | { status: 'duplicate' }> {
  if (!existsSync(file.localPath)) return { status: 'duplicate' };
  const fileStat = await stat(file.localPath);
  const actualSize = file.sizeBytes > 0 ? file.sizeBytes : fileStat.size;
  if (actualSize <= 0) {
    await unlink(file.localPath).catch(() => {});
    return { status: 'duplicate' };
  }
  const dedupeKey = buildBleDedupeKey(deviceSerial, file.filename, actualSize);
  if (findRecordingByDedupeKey(app.database, dedupeKey)) {
    await unlink(file.localPath).catch(() => {});
    return { status: 'duplicate' };
  }
  const sha256 = await sha256OfFile(file.localPath);
  const existingByHash = findRecordingBySha256(app.database, sha256);
  if (existingByHash) {
    attachDeviceMetaToExisting(app.database, existingByHash.id, deviceSerial, file.filename, file.timestamp);
    await unlink(file.localPath).catch(() => {});
    return { status: 'duplicate' };
  }

  const recordedAt = parseRecordedAt(file.filename, file.timestamp);
  const stored = await storeAudioInResource(app, file.localPath, file.filename, recordedAt);
  const created = insertRecording(app.database, {
    dedupeKey,
    contentSha256: sha256,
    deviceSerial,
    deviceFilename: file.filename,
    deviceTimestamp: file.timestamp,
    source: 'ble',
    title: defaultTitleFromFile(file.filename, recordedAt),
    relativePath: stored.relativePath,
    format: stored.format,
    sizeBytes: stored.sizeBytes,
    durationSec: file.durationSec,
    recordedAt,
    initialStatus: autoPipeline ? 'pending' : 'ready',
  });
  if (autoPipeline && enqueueNow) {
    enqueueRecording(app, created.id);
  }
  return { status: 'added', id: created.id };
}

/** 启动时接管上次同步中途中断而遗留在 _incoming 中的已完整下载音频（自动双层去重）。 */
export async function recoverIncomingFiles(app: WorkbenchServer): Promise<number> {
  const incomingDir = await app.resources.path('audio', '_incoming', 'write');
  if (!existsSync(incomingDir)) return 0;
  const entries = await readdir(incomingDir, { withFileTypes: true }).catch(() => []);
  const active = getActiveDevice(app.database);
  const serial = active?.device.serial ?? 'MemoTalk-S1';
  const settings = readSettings(app.database);
  let recovered = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac', '.webm'].includes(ext)) continue;
    const abs = path.join(incomingDir, entry.name);
    const info = await stat(abs).catch(() => null);
    if (!info || info.size <= 0) continue;
    const outcome = await ingestDownloadedBleFile(
      app,
      serial,
      {
        filename: entry.name,
        localPath: abs,
        sizeBytes: info.size,
        durationSec: Math.max(0, Math.round(info.size / 4000)),
        timestamp: null,
        format: ext.replace(/^\./, ''),
      },
      settings.autoPipeline,
      true,
    ).catch(() => ({ status: 'duplicate' as const }));
    if (outcome.status === 'added') recovered += 1;
  }
  return recovered;
}

export async function triggerDeviceSync(
  app: WorkbenchServer,
  options: { silent?: boolean; transport?: SyncTransportMode; reconnectId?: string } = {},
): Promise<SyncState> {
  const active = getActiveDevice(app.database);
  if (!active) {
    if (!options.silent) {
      setSyncState({ phase: 'error', transport: null, message: '请先配对绑定录音卡' });
    }
    return getSyncState();
  }
  if (syncRunning || isBleBusy()) {
    return getSyncState();
  }

  const { device, hostToken } = active;
  const candidate = options.reconnectId ? pendingReconnect : null;
  if (options.reconnectId && (!candidate || candidate.id !== options.reconnectId || candidate.expires <= Date.now() ||
      candidate.serial !== device.serial || candidate.pairedAt !== device.pairedAt || options.silent)) {
    return getSyncState();
  }
  if (options.silent && pendingReconnect && pendingReconnect.expires > Date.now()) return getSyncState();
  pendingReconnect = null;
  const settings = readSettings(app.database);
  const bridgeTransport: BridgeTransportArg = options.silent
    ? 'ble_small_only'
    : candidate?.transport ?? options.transport ?? (settings.wifiPreferred ? 'auto' : 'ble');

  let streamedAdded = 0;
  let streamedDuplicate = 0;
  const handledFilenames = new Set<string>();
  const deferredIds: number[] = [];

  syncRunning = true;
  setSyncState({
    phase: 'connecting',
    transport: bridgeTransport === 'wifi' ? 'wifi' : null,
    message: candidate ? '正在重新查找并核对这张卡…' : '正在查找已配对的录音卡…',
    totalOnDevice: 0,
    totalNew: 0,
    downloadedCount: 0,
    skippedCount: 0,
    currentFile: null,
    bytesDone: 0,
    bytesTotal: 0,
    wifiSsid: null,
  });

  try {
    const incomingDir = await app.resources.path('audio', '_incoming', 'write');
    await mkdir(incomingDir, { recursive: true });
    const knownFiles = listKnownDeviceFiles(app.database, device.serial);
    const outcome = await syncCardViaBle({
      address: device.bleAddress,
      serial: device.serial,
      mac: device.mac,
      confirmedAddress: candidate?.address,
      prefer: device.name,
      hostToken,
      pairingMode: device.pairingMode,
      transport: bridgeTransport,
      outDir: incomingDir,
      knownFiles,
      onProgress: (evt) => {
        const isWifiOfflinePhase =
          evt.phase === 'wifi_enabling' ||
          evt.phase === 'wifi_joining' ||
          evt.phase === 'wifi_restoring' ||
          (evt.transport === 'wifi' && evt.phase === 'downloading');
        if (isWifiOfflinePhase) {
          scheduler.setWifiOfflineGuard(true);
        }
        setSyncState({
          phase: evt.phase,
          transport: evt.transport,
          message: evt.message,
          totalOnDevice: evt.totalOnDevice,
          totalNew: evt.totalNew,
          downloadedCount: evt.downloadedCount,
          skippedCount: evt.skippedCount,
          currentFile: evt.currentFile,
          bytesDone: evt.bytesDone,
          bytesTotal: evt.bytesTotal,
          wifiSsid: evt.wifiSsid,
        });
      },
      onFileDownloaded: async (file, snap, deferPipeline) => {
        handledFilenames.add(file.filename);
        updateDeviceTelemetry(app.database, device.serial, {
          bleAddress: snap.bleAddress || device.bleAddress,
          firmware: snap.firmware,
          batteryPct: snap.batteryPct,
          freeSpacePct: snap.freeSpacePct,
          storageFormat: snap.storageFormat,
        });
        const res = await ingestDownloadedBleFile(app, device.serial, file, settings.autoPipeline, !deferPipeline);
        if (res.status === 'added') {
          streamedAdded += 1;
          if (deferPipeline && settings.autoPipeline) {
            enqueueRecording(app, res.id, { defer: true });
            deferredIds.push(res.id);
          }
        } else {
          streamedDuplicate += 1;
        }
      },
    });

    updateDeviceTelemetry(app.database, device.serial, {
      bleAddress: outcome.device.bleAddress || device.bleAddress,
      firmware: outcome.device.firmware,
      batteryPct: outcome.device.batteryPct,
      freeSpacePct: outcome.device.freeSpacePct,
      storageFormat: outcome.device.storageFormat,
      markSynced: true,
    });

    let addedCount = streamedAdded;
    let duplicateContentCount = streamedDuplicate;

    for (const file of outcome.downloaded) {
      if (handledFilenames.has(file.filename)) continue;
      const res = await ingestDownloadedBleFile(app, device.serial, file, settings.autoPipeline, false);
      if (res.status === 'added') {
        addedCount += 1;
        if (settings.autoPipeline) deferredIds.push(res.id);
      } else {
        duplicateContentCount += 1;
      }
    }

    // 热点已关闭、原 Wi-Fi 已恢复，解除离线保护并按优先级统一启动云端转写与 AI 总结
    for (const id of deferredIds) {
      enqueueRecording(app, id, { defer: true });
    }
    scheduler.setWifiOfflineGuard(false);

    const totalSkipped = outcome.skippedCount + duplicateContentCount;
    const channelLabel = outcome.transport === 'wifi' ? 'Wi-Fi 高速导出' : '蓝牙同步';
    const wifiRestoredNote = outcome.transport === 'wifi' && outcome.restoredWifi ? `，已切回 ${outcome.restoredWifi}` : '';

    let summaryMessage: string;
    if (addedCount > 0) {
      summaryMessage = `${channelLabel}完成：新增 ${addedCount} 条录音（跳过 ${totalSkipped} 条重复）${wifiRestoredNote}，已开始自动转写与总结`;
    } else if (outcome.largeFilesPending > 0) {
      summaryMessage = `检测到卡内有 ${outcome.largeFilesPending} 条长录音，点击「立即同步」将自动通过卡片 Wi-Fi 高速导出`;
    } else if (outcome.totalOnDevice === 0) {
      summaryMessage = '录音卡暂无录音文件';
    } else {
      summaryMessage = `全部 ${outcome.totalOnDevice} 条录音均已同步，无需重复拉取`;
    }

    setSyncState({
      phase: 'done',
      transport: outcome.transport,
      message: summaryMessage,
      totalOnDevice: outcome.totalOnDevice,
      totalNew: outcome.totalNew,
      downloadedCount: addedCount,
      skippedCount: totalSkipped,
      currentFile: null,
      bytesDone: 0,
      bytesTotal: 0,
      wifiSsid: null,
    });
    return getSyncState();
  } catch (error) {
    // 即使中途失败，外网已由 finally 恢复，解除离线保护并把中断前已安全落盘的录音送入转写队列
    for (const id of deferredIds) {
      enqueueRecording(app, id, { defer: true });
    }
    scheduler.setWifiOfflineGuard(false);
    const message = error instanceof Error ? error.message : String(error);
    if (!options.silent && error instanceof ReconnectCandidate) {
      pendingReconnect = { id: randomUUID(), serial: device.serial, pairedAt: device.pairedAt,
        address: error.address, expires: Date.now() + 120_000, transport: bridgeTransport };
    }
    const partialNote = streamedAdded > 0 ? `（本次中断前已安全入库 ${streamedAdded} 条，下次同步将自动断点续拉）` : '';
    if (options.silent && streamedAdded === 0) {
      setSyncState({ phase: 'idle', transport: null, message: '', currentFile: null, bytesDone: 0, bytesTotal: 0, wifiSsid: null });
    } else {
      setSyncState({ phase: 'error', message: `${message}${partialNote}`, currentFile: null, bytesDone: 0, bytesTotal: 0, wifiSsid: null });
    }
    return getSyncState();
  } finally {
    syncRunning = false;
    nextAutoSyncAt = Date.now() + settings.syncIntervalMin * 60_000;
  }
}

export function startAutoSyncScheduler(app: WorkbenchServer): void {
  if (syncTimer) return;
  syncTimer = setInterval(() => {
    const settings = readSettings(app.database);
    if (!settings.autoSync) return;
    if (!getActiveDevice(app.database)) return;
    if (syncRunning || isBleBusy() || Date.now() < nextAutoSyncAt) return;
    nextAutoSyncAt = Date.now() + settings.syncIntervalMin * 60_000;
    void triggerDeviceSync(app, { silent: true });
  }, 20_000);
  syncTimer.unref?.();
}

export function stopAutoSyncScheduler(): void {
  if (!syncTimer) return;
  clearInterval(syncTimer);
  syncTimer = null;
}
