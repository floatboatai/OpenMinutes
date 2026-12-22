// ABOUTME: 校验数据库双层去重、设备绑定持久化与 workbench.preview.json 契约一致性。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachDeviceMetaToExisting,
  buildBleDedupeKey,
  findRecordingByDedupeKey,
  findRecordingBySha256,
  getActiveDevice,
  getRecordingDetail,
  insertRecording,
  listKnownDeviceFiles,
  listRecordings,
  readSettings,
  recoverInterruptedRecordings,
  savePairedDevice,
  saveSummary,
  saveTranscript,
  unbindActiveDevice,
  updateRecordingState,
  writeSettings,
} from '../src/server/db.ts';
import { createPipelineScheduler } from '../src/server/scheduler.ts';
import { buildSummaryMarkdown, recordingAudioPath } from '../src/ui/format.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function openTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(path.join(ROOT, 'migrations', '0001_initial.sql'), 'utf8'));
  db.exec(readFileSync(path.join(ROOT, 'migrations', '0002_strict_security.sql'), 'utf8'));
  db.exec(readFileSync(path.join(ROOT, 'migrations', '0003_wifi_sync.sql'), 'utf8'));
  db.exec(readFileSync(path.join(ROOT, 'migrations', '0004_greeting_summary.sql'), 'utf8'));
  return db;
}

test('双层去重（设备文件签名 + 内容 SHA-256）与中断恢复', () => {
  const db = openTestDb();

  const dev = savePairedDevice(db, {
    serial: 'SN-TEST-001',
    bleAddress: 'AA:BB:CC:DD:EE:FF',
    name: 'AI PEN 录音卡',
    mac: '66:33:44:55:55:66',
    firmware: '1.0.9',
    pairingMode: 'button_confirmed',
    hostToken: '0123456789abcdef0123456789abcdef',
    batteryPct: 88,
    freeSpacePct: 70,
    storageFormat: 'MP3',
  });
  assert.equal(dev.serial, 'SN-TEST-001');
  assert.equal(getActiveDevice(db)?.device.pairingMode, 'button_confirmed');

  // 1) 通过本地上传入库一条录音
  const uploaded = insertRecording(db, {
    dedupeKey: 'sha256:hash-aaa',
    contentSha256: 'hash-aaa',
    deviceSerial: null,
    deviceFilename: 'meeting.mp3',
    deviceTimestamp: null,
    source: 'upload',
    title: '产品讨论会',
    relativePath: '2026-12/meeting.mp3',
    format: 'mp3',
    sizeBytes: 204800,
    durationSec: 60,
    recordedAt: '2026-12-07T02:00:00.000Z',
    initialStatus: 'transcribing',
  });
  assert.equal(findRecordingBySha256(db, 'hash-aaa')?.id, uploaded.id);

  // 2) 后续蓝牙拉取到同一音频内容时，通过 SHA-256 命中去重并补挂设备元数据
  attachDeviceMetaToExisting(db, uploaded.id, 'SN-TEST-001', '665555443366_20261207100000.mp3', 1796637600);
  const known = listKnownDeviceFiles(db, 'SN-TEST-001');
  assert.equal(known.length, 1);
  assert.equal(known[0].filename, '665555443366_20261207100000.mp3');

  // 3) BLE 正常拉取一条新录音并校验设备级去重键
  const bleKey = buildBleDedupeKey('SN-TEST-001', '665555443366_20261207110000.mp3', 512000);
  const pulled = insertRecording(db, {
    dedupeKey: bleKey,
    contentSha256: 'hash-bbb',
    deviceSerial: 'SN-TEST-001',
    deviceFilename: '665555443366_20261207110000.mp3',
    deviceTimestamp: 1796641200,
    source: 'ble',
    title: '录音 12月7日 11:00',
    relativePath: '2026-12/pulled.mp3',
    format: 'mp3',
    sizeBytes: 512000,
    durationSec: 128,
    recordedAt: '2026-12-07T03:00:00.000Z',
    initialStatus: 'pending',
  });
  assert.equal(findRecordingByDedupeKey(db, bleKey)?.id, pulled.id);

  // 4) 中断恢复会把 transcribing 复位为 pending
  const recovered = recoverInterruptedRecordings(db);
  assert.deepEqual(recovered, [uploaded.id, pulled.id]);

  // 5) 转写与总结落库 + 全文搜索
  saveTranscript(db, pulled.id, '讨论了蓝牙三击配对和自动去重方案。', [
    { speaker: '说话人 1', text: '讨论了蓝牙三击配对和自动去重方案。', startMs: 0, endMs: 5000 },
  ]);
  saveSummary(db, pulled.id, {
    title: '蓝牙三击配对评审',
    summaryText: '敲定了录音卡三击配对与自动去重方案。',
    keyPoints: ['三击进入配对模式'],
    actionItems: ['修改 PY32 连击窗口'],
    tags: ['蓝牙配对'],
  });
  const searchHits = listRecordings(db, { query: '三击配对', filter: 'ready' });
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0].title, '蓝牙三击配对评审');

  // 6) 设置与解绑
  const nextSettings = writeSettings(db, { autoSync: false, syncIntervalMin: 5 });
  assert.equal(nextSettings.autoSync, false);
  assert.equal(readSettings(db).syncIntervalMin, 5);
  updateRecordingState(db, uploaded.id, { status: 'failed', errorMessage: '网络超时' });
  unbindActiveDevice(db);
  assert.equal(getActiveDevice(db), null);
});

test('workbench.preview.json 结构与首屏接口契约匹配', () => {
  const preview = JSON.parse(readFileSync(path.join(ROOT, 'workbench.preview.json'), 'utf8')) as {
    schemaVersion: number;
    path: string;
    readyTestId: string;
    responses: Array<{ method: string; path: string; body: { ok: boolean; data: Record<string, unknown> } }>;
  };
  assert.equal(preview.schemaVersion, 1);
  assert.equal(preview.path, '/');
  assert.equal(preview.readyTestId, 'recorder-workbench-ready');

  const bootstrap = preview.responses.find((r) => r.method === 'GET' && r.path === '/api/bootstrap');
  assert.ok(bootstrap?.body.ok);
  const data = bootstrap.body.data;
  assert.ok(Array.isArray(data.recordings) && data.recordings.length >= 1);
  assert.ok(data.device && typeof data.device === 'object');

  const detail = preview.responses.find((r) => r.method === 'GET' && r.path === '/api/recordings/1');
  assert.ok(detail?.body.ok);
  assert.equal(typeof detail.body.data.summaryText, 'string');
  assert.ok(Array.isArray(detail.body.data.transcriptSegments));
  const listing = preview.responses.find(r => r.path === '/api/recordings');
  assert.deepEqual(listing?.body.data.recordings, data.recordings);
  assert.ok(data.recordings.some(r=>r.source==='synthetic' && r.deviceFilename===null));
  assert.equal(data.recordings[0].id,detail.body.data.id);
  for (const r of data.recordings) {
    assert.ok(['ble','upload','synthetic'].includes(r.source));
    assert.ok(r.title && r.durationSec > 0 && r.sizeBytes > 0 && Array.isArray(r.tags));
  }
});

test('合成来源与录音卡去重隔离，列表修订号、回听版本与导出标记一致', () => {
  const db = openTestDb();
  const rec = insertRecording(db, {dedupeKey:'synthetic:audio1',contentSha256:'audio1',deviceSerial:'card',
    deviceFilename:'oops.mp3',deviceTimestamp:null,source:'synthetic',title:'回听片段',relativePath:'demo/1.mp3',
    format:'mp3',sizeBytes:1500,durationSec:80,recordedAt:new Date().toISOString()});
  saveSummary(db,rec.id,{title:'回听片段',summaryText:'试点'.repeat(65),keyPoints:['对比两个录音'],actionItems:[],tags:[]});
  const row=listRecordings(db)[0];const item=getRecordingDetail(db,rec.id)!;
  assert.equal(row.source,'synthetic');assert.equal(row.updatedAt,item.updatedAt);
  assert.equal(row.summaryPreview,item.summaryPreview);assert.equal(listKnownDeviceFiles(db,'card').length,0);
  assert.match(buildSummaryMarkdown(item),/合成语音/);
  assert.notEqual(recordingAudioPath(item),recordingAudioPath({...item,sizeBytes:1501}));
  assert.notEqual(recordingAudioPath(item),recordingAudioPath({...item,createdAt:'2026-01-20'}));
  db.close();
});

test('双通道调度器：插队立即并行启动、双通道满载置顶队首、删除清理与 Wi-Fi 离线保护', async () => {
  const resolvers = new Map<number, () => void>();
  const startedOrder: Array<{ id: number; prioritized: boolean }> = [];

  const scheduler = createPipelineScheduler({
    onStartSync: (id, prioritized) => {
      startedOrder.push({ id, prioritized });
    },
    runTask: (id) =>
      new Promise<void>((resolve) => {
        resolvers.set(id, resolve);
      }),
  });

  // 1) 普通入队 1、2、3、4：仅 1 立即启动，2/3/4 依次排队
  scheduler.enqueue(1);
  scheduler.enqueue(2);
  scheduler.enqueue(3);
  scheduler.enqueue(4);

  assert.equal(scheduler.getSnapshot().activeNormalId, 1);
  assert.equal(scheduler.getSnapshot().activeExpressId, null);
  assert.deepEqual(scheduler.getQueueMeta(2), { queuePosition: 1, queueTotal: 3, isPrioritized: false });
  assert.deepEqual(scheduler.getQueueMeta(4), { queuePosition: 3, queueTotal: 3, isPrioritized: false });

  // 2) 插队 4：express 快车道空闲，4 零等待立即并行启动，不打断 1
  const act4 = scheduler.prioritize(4);
  assert.equal(act4, 'started_immediately');
  assert.equal(scheduler.getSnapshot().activeNormalId, 1);
  assert.equal(scheduler.getSnapshot().activeExpressId, 4);
  assert.deepEqual(scheduler.getQueueMeta(4), { queuePosition: null, queueTotal: 2, isPrioritized: true });
  assert.deepEqual(scheduler.getQueueMeta(2), { queuePosition: 1, queueTotal: 2, isPrioritized: false });
  assert.deepEqual(scheduler.getQueueMeta(3), { queuePosition: 2, queueTotal: 2, isPrioritized: false });

  // 3) 双通道满载时插队 3：置顶到优先队列队首（第 1 位）
  const act3 = scheduler.prioritize(3);
  assert.equal(act3, 'queued_front');
  assert.deepEqual(scheduler.getQueueMeta(3), { queuePosition: 1, queueTotal: 2, isPrioritized: true });
  assert.deepEqual(scheduler.getQueueMeta(2), { queuePosition: 2, queueTotal: 2, isPrioritized: false });

  // 4) 再入队 5 并删除 2：队列排位自动紧凑更新
  scheduler.enqueue(5);
  scheduler.remove(2);
  assert.deepEqual(scheduler.getQueueMeta(3), { queuePosition: 1, queueTotal: 2, isPrioritized: true });
  assert.deepEqual(scheduler.getQueueMeta(5), { queuePosition: 2, queueTotal: 2, isPrioritized: false });

  // 5) 4 完成后，express 通道第一时间接手优先队列的 3
  resolvers.get(4)?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.getSnapshot().activeExpressId, 3);
  assert.deepEqual(scheduler.getQueueMeta(5), { queuePosition: 1, queueTotal: 1, isPrioritized: false });

  // 6) 3 完成后优先队列为空，express 通道自动回落空闲，不会抢普通队列的 5
  resolvers.get(3)?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.getSnapshot().activeExpressId, null);
  assert.equal(scheduler.getSnapshot().activeNormalId, 1);

  // 7) 1 完成后 normal 通道接手 5，最后 5 完成全部清空
  resolvers.get(1)?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.getSnapshot().activeNormalId, 5);
  resolvers.get(5)?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.getSnapshot().activeNormalId, null);
  assert.equal(scheduler.getSnapshot().activeExpressId, null);

  assert.deepEqual(startedOrder, [
    { id: 1, prioritized: false },
    { id: 4, prioritized: true },
    { id: 3, prioritized: true },
    { id: 5, prioritized: false },
  ]);

  // 8) Wi-Fi 热点同步期间启用离线保护：允许提前插队置顶，但恢复外网后才按优先级启动
  scheduler.setWifiOfflineGuard(true);
  scheduler.enqueue(10, { defer: true });
  scheduler.enqueue(11, { defer: true });
  const deferredAct = scheduler.prioritize(11);
  assert.equal(deferredAct, 'deferred_wifi');
  assert.equal(scheduler.getSnapshot().activeNormalId, null);
  assert.deepEqual(scheduler.getQueueMeta(11), { queuePosition: 1, queueTotal: 2, isPrioritized: true });
  assert.deepEqual(scheduler.getQueueMeta(10), { queuePosition: 2, queueTotal: 2, isPrioritized: false });

  scheduler.setWifiOfflineGuard(false);
  assert.equal(scheduler.getSnapshot().activeNormalId, 11);
  assert.equal(scheduler.getSnapshot().activeExpressId, null);
  resolvers.get(11)?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.getSnapshot().activeNormalId, 10);
  resolvers.get(10)?.();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.getSnapshot().activeNormalId, null);
});

test('打招呼场景识别持久化与 Floatboat AI智能总结 逐人表格导出', () => {
  const db = openTestDb();

  const rec = insertRecording(db, {
    dedupeKey: 'sha256:greeting-test-1',
    contentSha256: 'greeting-test-1',
    deviceSerial: null,
    deviceFilename: 'greeting_demo.mp3',
    deviceTimestamp: null,
    source: 'upload',
    title: '录音 12月12日 10:00',
    relativePath: '2026-12/greeting_demo.mp3',
    format: 'mp3',
    sizeBytes: 64000,
    durationSec: 28,
    recordedAt: '2026-12-12T02:00:00.000Z',
    initialStatus: 'summarizing',
  });

  saveSummary(db, rec.id, {
    title: '办公室同事问候记录',
    summaryText: '依次与办公室三位同事打招呼寒暄，确认了下午一起吃饭。',
    keyPoints: ['与三位同事分别打招呼'],
    actionItems: ['下午和王老师一起沟通原型'],
    tags: ['打招呼', '同事问候'],
    isGreetingScene: true,
    greetingEntries: [
      { person: '张总', companyRole: '星辰科技 · CEO', timestamp: '00:05', timestampMs: 5000, greeting: '问好早安并寒暄近况', note: '对方回应刚开完早会' },
      { person: '李明', companyRole: '产品部 · 负责人', timestamp: '00:14', timestampMs: 14000, greeting: '打招呼并聊了两句项目进度', note: '' },
      { person: '王老师', companyRole: '', timestamp: '00:22', timestampMs: 22000, greeting: '问候并约定下午碰面', note: '下午讨论原型' },
    ],
  });

  const detail = getRecordingDetail(db, rec.id);
  assert.ok(detail);
  assert.equal(detail.isGreetingScene, true);
  assert.equal(detail.greetingEntries?.length, 3);
  assert.equal(detail.greetingEntries?.[0].person, '张总');
  assert.equal(detail.greetingEntries?.[0].companyRole, '星辰科技 · CEO');
  assert.equal(detail.greetingEntries?.[0].timestamp, '00:05');
  assert.equal(detail.greetingEntries?.[0].timestampMs, 5000);
  assert.equal(detail.greetingEntries?.[2].person, '王老师');

  // 默认列（含时间点与对方公司及身份）
  const mdFull = buildSummaryMarkdown(detail);
  assert.ok(mdFull.includes('## Floatboat AI智能总结'));
  assert.ok(mdFull.includes('| 序号 | 时间点 | 打招呼对象 | 对方公司及身份 | 打招呼内容 | 备注 |'));
  assert.ok(mdFull.includes('| 1 | 00:05 | 张总 | 星辰科技 · CEO | 问好早安并寒暄近况 | 对方回应刚开完早会 |'));
  assert.ok(mdFull.includes('| 2 | 00:14 | 李明 | 产品部 · 负责人 | 打招呼并聊了两句项目进度 | — |'));
  assert.ok(mdFull.includes('| 3 | 00:22 | 王老师 | — | 问候并约定下午碰面 | 下午讨论原型 |'));

  // 自定义列设置持久化与 Markdown 同步裁剪
  const updatedSettings = writeSettings(db, { greetingColumns: ['timestamp', 'companyRole'] });
  assert.deepEqual(updatedSettings.greetingColumns, ['timestamp', 'companyRole']);
  assert.deepEqual(readSettings(db).greetingColumns, ['timestamp', 'companyRole']);

  const mdCustom = buildSummaryMarkdown(detail, updatedSettings.greetingColumns);
  assert.ok(mdCustom.includes('| 序号 | 时间点 | 打招呼对象 | 对方公司及身份 |'));
  assert.ok(!mdCustom.includes('打招呼内容'));
  assert.ok(mdCustom.includes('| 1 | 00:05 | 张总 | 星辰科技 · CEO |'));
});
