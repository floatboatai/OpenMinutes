// ABOUTME: 声记 · 录音卡工作台主界面：极简双栏布局，串联蓝牙配对、去重同步、本地导入与总结转写复盘。

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BatteryMedium,
  Bluetooth,
  CheckCircle2,
  Clock,
  HardDrive,
  Loader2,
  Mic,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Wifi,
  Zap,
} from 'lucide-react';
import type {
  AppSettings,
  BleEnvStatus,
  GreetingColumnKey,
  PairResultPayload,
  PairedDevice,
  RecordingDetail,
  RecordingSummaryItem,
  SyncState,
  SyncTransportMode,
} from '../contracts/app';
import { DEFAULT_GREETING_COLUMNS, isBusyStatus, isHardwareProtected } from '../contracts/app';
import {
  fetchBootstrap,
  fetchRecordingDetail,
  fetchRecordings,
  prioritizeRecording,
  triggerBleSync,
  updateAppSettings,
  uploadAudioFile,
} from './api';
import { formatDateTime, formatDuration, recordingAudioPath } from './format';
import { PairingModal } from './PairingModal';
import { RecordingDetailView } from './RecordingDetailView';
import { SettingsDrawer } from './SettingsDrawer';
import { StudioSync } from './StudioSync';

type FilterMode = 'all' | 'processing' | 'ready';

function statusBadge(
  item: RecordingSummaryItem,
): { label: string; tone: string; icon: 'spin' | 'clock' | 'zap' | 'none' } {
  switch (item.status) {
    case 'pending':
      if (item.isPrioritized) {
        return {
          label: item.queuePosition ? `优先 #${item.queuePosition}` : '已插队',
          tone: 'priority',
          icon: 'zap',
        };
      }
      return {
        label: item.queuePosition ? `排队 #${item.queuePosition}` : '排队中',
        tone: 'queued',
        icon: 'clock',
      };
    case 'transcribing':
      return {
        label: item.isPrioritized ? `优先 ${item.progressPct}%` : `转写 ${item.progressPct}%`,
        tone: item.isPrioritized ? 'priority' : 'busy',
        icon: 'spin',
      };
    case 'summarizing':
      return {
        label: item.isPrioritized ? '优先总结' : '总结中',
        tone: item.isPrioritized ? 'priority' : 'busy',
        icon: 'spin',
      };
    case 'failed':
      return { label: '失败', tone: 'error', icon: 'none' };
    default:
      return { label: '已完成', tone: 'ready', icon: 'none' };
  }
}

export function App() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [device, setDevice] = useState<PairedDevice | null>(null);
  const [env, setEnv] = useState<BleEnvStatus>({
    ready: false,
    pythonPath: null,
    uvAvailable: false,
    bleakInstalled: false,
    memotalkInstalled: false,
    detail: '正在检测蓝牙环境…',
  });
  const [syncState, setSyncState] = useState<SyncState>({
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
  });
  const [settings, setSettings] = useState<AppSettings>({
    autoSync: true,
    autoPipeline: true,
    syncIntervalMin: 3,
    speakerDiarization: true,
    strictSecurity: true,
    wifiPreferred: true,
    greetingColumns: DEFAULT_GREETING_COLUMNS,
  });

  const [items, setRecordings] = useState<RecordingSummaryItem[]>([]);
  const [demo, setDemo] = useState(false);
  const [counts, setCounts] = useState({personal:0, demos:0});
  const recordings = items.filter(item => (item.source === 'synthetic') === demo);
  const [refreshError, setRefreshError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const listSeq = useRef(0);
  const selectedRef = useRef<number | null>(null);
  const detailRef = useRef<RecordingDetail | null>(null);
  const listContainer = useRef<HTMLDivElement>(null);
  const [hasActiveTasks, setHasActiveTasks] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<RecordingDetail | null>(null);
  selectedRef.current = selectedId;
  detailRef.current = detail;
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [split, setSplit] = useState(false);
  const [syncPage, setSyncPage] = useState(false);
  const requestSeq = useRef(0);

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [mobileShowDetail, setMobileShowDetail] = useState(false);

  const [pairingOpen, setPairingOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [prioritizingId, setPrioritizingId] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const loadDetail = useCallback(async (id: number) => {
    const seq = ++requestSeq.current;
    setDetailLoading(true);
    setDetailError(false);
    try {
      const data = await fetchRecordingDetail(id);
      if (seq === requestSeq.current) setDetail(data);
    } catch {
      if (seq === requestSeq.current) setDetailError(true);
    } finally {
      if (seq === requestSeq.current) setDetailLoading(false);
    }
  }, []);

  function countSources(rows: RecordingSummaryItem[]) {
    const demos = rows.filter(r => r.source === 'synthetic').length;
    setCounts({personal:rows.length - demos, demos});
  }

  const refreshList = useCallback(async (manual = false) => {
    const seq = ++listSeq.current;
    if (manual) setRefreshing(true);
    try {
      const res = await fetchRecordings({ q: query, filter });
      if (seq !== listSeq.current) return;
      setRefreshError(false);
      setRecordings(res.recordings);
      setHasActiveTasks(res.hasActiveTasks);
      setSyncState(res.syncState);
      setDevice(res.device);
      const complete = !query && filter === 'all';
      if (complete) countSources(res.recordings);
      const subset = res.recordings.filter(r => (r.source === 'synthetic') === demo);
      const current = selectedRef.current;
      const row = subset.find(r => r.id === current);
      const shown = detailRef.current;
      if (complete && demo && !subset.length) {
        setDemo(false);
        setMobileShowDetail(false);
        setSelectedId(res.recordings[0]?.id ?? null);
      } else if (current === null || (!row && complete)) {
        if (current !== null) setMobileShowDetail(false);
        setSelectedId(subset[0]?.id ?? null);
      } else if (row && (manual || !shown || row.id !== shown.id ||
          row.createdAt !== shown.createdAt || row.title !== shown.title || row.status !== shown.status ||
          row.progressPct !== shown.progressPct || row.queuePosition !== shown.queuePosition ||
          (row.updatedAt && row.updatedAt !== shown.updatedAt))) {
        await loadDetail(row.id);
      } else if (!row && !complete && shown && isBusyStatus(shown.status)) {
        await loadDetail(current);
      }
      if (manual && seq === listSeq.current) showToast('录音列表已刷新');
    } catch {
      if (seq === listSeq.current) setRefreshError(true);
    } finally {
      if (seq === listSeq.current) setRefreshing(false);
    }
  }, [query, filter, demo, loadDetail, showToast]);

  const loadBootstrap = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchBootstrap();
      setDevice(data.device);
      setEnv(data.env);
      setSyncState(data.syncState);
      setSettings(data.settings);
      setRecordings(data.recordings);
      setHasActiveTasks(data.hasActiveTasks);
      countSources(data.recordings);
      // 只有示例时首屏直接可听；有个人录音时仍默认打开个人库。
      const library = new URLSearchParams(window.location.search).get('library');
      const showDemo = data.recordings.some(r => r.source === 'synthetic') &&
        (library === 'demo' || (library !== 'personal' && data.recordings.every(r => r.source === 'synthetic')));
      setDemo(showDemo);
      setSelectedId(data.recordings.find(r => (r.source === 'synthetic') === showDemo)?.id ?? null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '加载工作台失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (selectedId !== null) {
      void loadDetail(selectedId);
    } else {
      requestSeq.current++;
      setDetail(null);
      setDetailLoading(false);
      setDetailError(false);
      setSplit(false);
    }
  }, [selectedId, loadDetail]);

  useEffect(() => {
    if (loading || loadError) return;
    const timer = setTimeout(() => {
      void refreshList();
    }, 180);
    return () => { clearTimeout(timer); listSeq.current++; };
  }, [loading, loadError, refreshList]);

  const isSyncing =
    syncState.phase === 'connecting' ||
    syncState.phase === 'listing' ||
    syncState.phase === 'wifi_enabling' ||
    syncState.phase === 'wifi_joining' ||
    syncState.phase === 'downloading' ||
    syncState.phase === 'wifi_restoring';

  const busyList = hasActiveTasks || Boolean(detail && isBusyStatus(detail.status));
  useEffect(() => {
    if (loading || loadError) return;
    const refresh = () => { if (!document.hidden) void refreshList(); };
    const timer = window.setInterval(refresh, isSyncing ? 1200 : busyList ? 2400 : 12000);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loading, loadError, busyList, isSyncing, refreshList]);

  function switchLibrary(next: boolean) {
    if (next === demo && !query && filter === 'all') return;
    listSeq.current++;
    setDemo(next);
    setQuery('');setFilter('all');setMobileShowDetail(false);setSplit(false);
    setSelectedId(items.find(r => (r.source === 'synthetic') === next)?.id ?? null);
    if (listContainer.current) listContainer.current.scrollTop = 0;
  }

  async function handleManualSync(transport?: SyncTransportMode, reconnectId?: string) {
    if (!device) {
      setPairingOpen(true);
      return;
    }
    try {
      const res = await triggerBleSync(transport, reconnectId);
      listSeq.current++;
      setRefreshing(false);
      setSyncState(res.syncState);
      setSyncPage(true);
      if (res.started && transport === 'wifi') showToast('正在启动蓝牙协商 Wi-Fi 高速导出…');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '启动同步失败');
      if (reconnectId) void refreshList();
    }
  }

  async function handleUploadFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setUploadPct(0);
    let imported = 0;
    let duplicates = 0;
    let lastId: number | null = null;
    let lastDemo = false;
    try {
      for (const file of Array.from(files)) {
        const res = await uploadAudioFile(file, setUploadPct);
        lastId = res.recording.id;
        lastDemo = res.recording.source === 'synthetic';
        if (res.duplicate) {
          duplicates += 1;
        } else {
          imported += 1;
        }
      }
      if (demo !== lastDemo || query || filter !== 'all') switchLibrary(lastDemo);
      else await refreshList();
      if (lastId !== null) {
        setSyncPage(false);
        setSelectedId(lastId);
        setMobileShowDetail(true);
        void loadDetail(lastId);
      }
      if (imported > 0 && duplicates > 0) {
        showToast(`已导入 ${imported} 条音频（自动跳过 ${duplicates} 条重复文件）`);
      } else if (imported > 0) {
        showToast(`已导入 ${imported} 条音频，正在自动转写与总结`);
      } else if (duplicates > 0) {
        showToast(`检测到 ${duplicates} 条相同音频，已自动去重跳过`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入音频失败');
    } finally {
      setUploading(false);
      setUploadPct(0);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleUpdateGreetingColumns(columns: GreetingColumnKey[]) {
    const prev = settings;
    setSettings((cur) => ({ ...cur, greetingColumns: columns }));
    try {
      const saved = await updateAppSettings({ greetingColumns: columns });
      setSettings(saved);
    } catch (err) {
      setSettings(prev);
      showToast(err instanceof Error ? err.message : '保存表格列设置失败');
    }
  }

  function handlePaired(res: Extract<PairResultPayload, { outcome: 'paired' }>) {
    setDevice(res.device);
    setSyncPage(true);
    setSyncState((prev) => ({ ...prev, phase: 'connecting', message: '正在自动拉取录音…' }));
    showToast(res.message);
  }

  async function handlePrioritizeRecording(id: number, selectAfter = false) {
    setPrioritizingId(id);
    try {
      const res = await prioritizeRecording(id);
      if (selectAfter) {
        setSelectedId(id);
        setMobileShowDetail(true);
      }
      if (selectedId === id || selectAfter) {
        setDetail(res.recording);
      }
      if (isBusyStatus(res.recording.status)) {
        setHasActiveTasks(true);
      }
      await refreshList();
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '插队失败，请稍后重试');
    } finally {
      setPrioritizingId((cur) => (cur === id ? null : cur));
    }
  }

  function handleDetailUpdated(updated: RecordingDetail) {
    if (selectedRef.current === updated.id) setDetail(updated);
    setRecordings((prev) =>
      prev.map((item) =>
        item.id === updated.id
          ? {
              ...item,
              updatedAt: updated.updatedAt,
              title: updated.title,
              status: updated.status,
              progressPct: updated.progressPct,
              errorMessage: updated.errorMessage,
              summaryPreview: updated.summaryText ? updated.summaryText.slice(0, 96) : item.summaryPreview,
              tags: updated.tags,
              isGreetingScene: updated.isGreetingScene,
              queuePosition: updated.queuePosition,
              queueTotal: updated.queueTotal,
              isPrioritized: updated.isPrioritized,
            }
          : item,
      ),
    );
    if (isBusyStatus(updated.status)) {
      setHasActiveTasks(true);
      void refreshList();
    }
  }

  function handleDetailDeleted(id: number) {
    const next = recordings.filter(item => item.id !== id);
    setRecordings(prev => prev.filter(item => item.id !== id));
    if (selectedRef.current === id) {
      setSelectedId(next[0]?.id ?? null);
      setMobileShowDetail(false);
    }
    setCounts(c => demo ? {...c, demos:Math.max(0,c.demos-1)} : {...c,personal:Math.max(0,c.personal-1)});
    void refreshList();
  }

  if (loading) {
    return (
      <div className="boot-state">
        <Loader2 size={24} className="spin accent-icon" />
        <p>正在打开声记录音卡工作台…</p>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="boot-state" role="alert">
        <AlertCircle size={26} className="error-icon" />
        <p>{loadError}</p>
        <button type="button" className="btn btn--primary" onClick={() => void loadBootstrap()}>
          重新加载
        </button>
      </div>
    );
  }

  const showingDetail = detail && detail.id === selectedId;
  const viewingSync = Boolean(device && syncPage);
  const libraryTitle = filter === 'processing' ? '转写队列' : filter === 'ready' ? '已完成的录音' :
    recordings.length > 0 && recordings.every(r => formatDateTime(r.recordedAt).startsWith('今天')) ? '今天的录音' : '我的录音';
  const downloadProgress = syncState.bytesTotal > 0
    ? Math.max(0, Math.min(100, Math.round(syncState.bytesDone * 100 / syncState.bytesTotal)))
    : null;
  return (
    <div
      className={`wb-shell studio${viewingSync ? ' is-sync' : ''}`}
      data-test-id={(!detailLoading && !detailError && (showingDetail || (selectedId === null && recordings.length === 0))) ? 'recorder-workbench-ready' : undefined}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files?.length) {
          void handleUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      <header className="topbar">
        <div className="topbar__brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="29" height="26" viewBox="0 0 30 26" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
              <path d="M3 10v6m5-10v14M13 2v22m5-16v10m5-14v18m5-12v6" />
            </svg>
          </span>
          <h1>声记工作台</h1>
          {showingDetail && !viewingSync && <button type="button" className="icon-btn pane-toggle" aria-pressed={split} aria-controls="recording-library" title={split ? '收起列表，专注阅读' : '切换双栏视图'} aria-label={split ? '收起录音列表' : '切换双栏视图'} onClick={() => {setSplit(v => !v);setMobileShowDetail(true);}}>
            {split ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
          </button>}
        </div>

        <div className="topbar__device">
          {device ? (
            <div className="device-pill">
              <span className={`status-dot${isSyncing ? ' status-dot--pulse' : syncState.phase === 'error' ? ' status-dot--offline' : ' status-dot--ok'}`} />
              <button type="button" className="device-pill__name" title={`${device.name} · 录音同步`} aria-label="查看录音同步" onClick={() => setSyncPage(v => !v)}>{device.name}</button>
              {isHardwareProtected(device) ? (
                <span className="device-pill__sec device-pill__sec--ok hide-sm" title="已启用硬件按键门禁与令牌鉴权">
                  <ShieldCheck size={13} />
                  硬件保护
                </span>
              ) : (
                <button
                  type="button"
                  className="device-pill__sec device-pill__sec--warn hide-sm"
                  title="当前配对未确认硬件门禁，点击查看安全设置"
                  onClick={() => setSettingsOpen(true)}
                >
                  <ShieldAlert size={13} />
                  兼容配对
                </button>
              )}
              {device.batteryPct !== null && (
                <span className="device-pill__stat tabular" title="录音卡电量">
                  <BatteryMedium size={14} />
                  {device.batteryPct}%
                </span>
              )}
              {device.freeSpacePct !== null && (
                <span className="device-pill__stat hide-sm tabular" title="剩余存储空间">
                  <HardDrive size={13} />
                  {device.freeSpacePct}%
                </span>
              )}
              <button
                type="button"
                className="btn btn--primary btn--xs"
                onClick={() => isSyncing || syncState.reconnectId ? setSyncPage(true) : void handleManualSync()}
                disabled={viewingSync && isSyncing}
              >
                <RefreshCw size={13} className={isSyncing ? 'spin' : ''} />
                {isSyncing ? '同步中' : syncState.reconnectId ? '查看重连' : '立即同步'}
              </button>
            </div>
          ) : (
            <button type="button" className="btn btn--primary btn--sm" onClick={() => setPairingOpen(true)}>
              <Bluetooth size={15} />
              蓝牙配对录音卡
            </button>
          )}
        </div>

        <div className="topbar__actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".mp3,.m4a,.wav,.aac,.ogg,.flac,.webm"
            multiple
            hidden
            onChange={(e) => void handleUploadFiles(e.target.files)}
          />
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            title="导入本地 MP3 / M4A / WAV 音频（自动内容去重）"
          >
            {uploading ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}
            <span>{uploading ? `导入 ${uploadPct}%` : '导入音频'}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="打开工作台设置"
            title="设置"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings size={17} />
          </button>
        </div>
      </header>

      {device && !isHardwareProtected(device) && (
        <div className="security-strip" role="status">
          <ShieldAlert size={14} className="warn-icon" />
          <span>
            兼容配对{device.pairingMode === 'legacy_verified' ? '已验证持有权' : ''}，未确认硬件门禁保护。其他蓝牙工具可能直连，请留意设备安全。
          </span>
        </div>
      )}

      {!viewingSync && syncState.phase !== 'idle' && (syncState.message || isSyncing) && (
        <div
          role="status"
          className={`sync-strip sync-strip--${syncState.phase === 'error' ? 'error' : syncState.phase === 'done' ? 'done' : 'active'}`}
        >
          {isSyncing && <span className="recorder-mini" aria-hidden="true" />}
          {isSyncing && <Loader2 size={14} className="spin" />}
          {syncState.transport === 'wifi' && isSyncing && <Wifi size={14} />}
          {syncState.phase === 'done' && <CheckCircle2 size={14} />}
          {syncState.phase === 'error' && <AlertCircle size={14} />}
          <div className="sync-copy">
            <span>{syncState.message || '正在同步录音…'}</span>
            {syncState.phase === 'downloading' && <>
              <div className="progress-track"><div className="progress-fill" style={{width: `${downloadProgress ?? 0}%`}} /></div>
              <small>已导入 {syncState.downloadedCount} 条　自动跳过 {syncState.skippedCount} 条</small>
            </>}
          </div>
          {syncState.phase === 'downloading' && syncState.totalNew > 0 && (
            <span className="tabular sync-strip__count">
              {Math.min(syncState.totalNew, syncState.downloadedCount + 1)} / {syncState.totalNew}
              {downloadProgress !== null ? ` · ${downloadProgress}%` : ''}
            </span>
          )}
        </div>
      )}

      {viewingSync && device && <StudioSync device={device} sync={syncState} percent={downloadProgress} active={isSyncing} start={id => void handleManualSync(undefined, id)} back={() => setSyncPage(false)}/>}
      <main className={`workspace${mobileShowDetail ? ' workspace--detail' : ''}${split ? ' split-view' : ' single-view'}`}>
        <aside id="recording-library" className="list-pane" aria-label="录音列表">
          <div className="list-toolbar">
            <div className="library-heading">
              {counts.demos > 0 ? <div className="library-switch" role="group" aria-label="录音来源">
                <button type="button" aria-pressed={!demo} onClick={() => switchLibrary(false)}>我的录音 <span>{counts.personal}</span></button>
                <button type="button" aria-pressed={demo} onClick={() => switchLibrary(true)}>示例录音 <span>{counts.demos}</span></button>
              </div> : <><h2>{libraryTitle}</h2><span className="tabular">{recordings.length} 条</span></>}
              <button type="button" className="icon-btn library-refresh" aria-label="刷新录音列表" title="刷新列表，不连接录音卡" disabled={refreshing} onClick={() => void refreshList(true)}><RefreshCw size={15} className={refreshing ? 'spin' : ''}/></button>
            </div>
            <label className="search-field">
              <Search size={15} className="search-field__icon" />
              <input
                type="search"
                aria-label="搜索标题、摘要或转写内容"
                placeholder="搜索录音"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div className="segmented" role="group" aria-label="按状态筛选">
              {(['all', 'processing', 'ready'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={filter === mode}
                  className={filter === mode ? 'is-selected' : ''}
                  onClick={() => setFilter(mode)}
                >
                  {mode === 'all' ? '全部' : mode === 'processing' ? '处理中' : '已完成'}
                </button>
              ))}
            </div>
          </div>

          {refreshError && <div className="library-warning" role="alert">刷新失败，已保留上次的列表。<button type="button" onClick={() => void refreshList(true)}>重试</button></div>}
          <div className="recording-list" ref={listContainer}>
            {recordings.length === 0 ? (
              <div className="empty-list">
                {query || filter !== 'all' ? (
                  <>
                    <p>没有匹配的录音</p>
                    <span>尝试更换关键词或切换回「全部」查看。</span>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => {
                        setQuery('');
                        setFilter('all');
                      }}
                    >
                      清空筛选
                    </button>
                  </>
                ) : (
                  <>
                    <Mic size={28} className="empty-list__icon" />
                    <p>还没有录音记录</p>
                    <span>配对你的录音卡后，音频会自动去重拉取到本地并生成转写与 AI 总结。</span>
                    <div className="empty-list__actions">
                      <button type="button" className="btn btn--primary btn--sm" onClick={() => setPairingOpen(true)}>
                        <Bluetooth size={14} />
                        蓝牙配对录音卡
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Upload size={14} />
                        导入本地音频
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : (
              recordings.map((item, index) => {
                const badge = statusBadge(item);
                const selected = item.id === selectedId;
                const canCutLine =
                  item.status === 'pending' && !(item.isPrioritized && item.queuePosition === 1);
                return (
                  <div
                    key={item.id}
                    role="button"
                    aria-current={selected ? 'true' : undefined}
                    tabIndex={0}
                    className={`rec-card${selected ? ' is-selected' : ''}`}
                    onClick={() => {
                      setSelectedId(item.id);
                      setMobileShowDetail(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        setSelectedId(item.id);
                        setMobileShowDetail(true);
                      }
                    }}
                  >
                    <span aria-hidden="true" className="track-no tabular">{String(index + 1).padStart(2, '0')}</span>
                    <div className="rec-card__top">
                      <strong className="rec-card__title" title={item.title}>{item.title}</strong>
                      <span className={`state-pill state-pill--${badge.tone} tabular`}>
                        {badge.icon === 'spin' && <Loader2 size={11} className="spin" />}
                        {badge.icon === 'clock' && <Clock size={11} />}
                        {badge.icon === 'zap' && <Zap size={11} />}
                        <span className="compact-status">{badge.label}</span>
                        {badge.icon === 'spin' && <span className="wide-status">{item.status === 'summarizing' ? (item.isPrioritized ? '优先总结' : '正在总结') : (item.isPrioritized ? '优先转写' : '正在转写')}</span>}
                      </span>
                    </div>
                    {item.summaryPreview && <p className="rec-card__preview">{item.summaryPreview}</p>}
                    {badge.icon === 'spin' && <><div className={`progress-track${item.isPrioritized ? ' priority' : ''}`}><div className="progress-fill" style={{width:`${Math.min(100,Math.max(0,item.progressPct))}%`}} /></div><span className="wide-percent tabular">{item.progressPct}%</span></>}
                    <div className="rec-card__meta">
                      <span>{formatDateTime(item.recordedAt)}</span>
                      <div className="rec-card__meta-right">
                        <span className="tabular duration">{formatDuration(item.durationSec)}</span>
                        {canCutLine && (
                          <button
                            type="button"
                            className="cut-line-chip"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedId(item.id);
                              void handlePrioritizeRecording(item.id, split);
                            }}
                            disabled={prioritizingId === item.id}
                            title={item.isPrioritized ? '将本条移到优先队列最前' : '立即插队优先转写与总结'}
                          >
                            {prioritizingId === item.id ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <Zap size={11} />
                            )}
                            {prioritizingId === item.id ? '插队中' : item.isPrioritized ? '移到最前' : '立即插队'}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <section className="detail-pane" aria-label="录音详情">
          {detailError && selectedId !== null && !showingDetail ? (
            <div className="detail-empty" role="alert">
              <AlertCircle size={24} className="error-icon" /><p>录音详情暂时无法打开</p>
              <button className="btn btn--primary" onClick={() => void loadDetail(selectedId)}>重新加载</button>
              <button className="btn btn--ghost mobile-back-btn" onClick={() => setMobileShowDetail(false)}>返回列表</button>
            </div>
          ) : selectedId !== null && !showingDetail ? (
            <div className="detail-empty">
              <Loader2 size={22} className="spin accent-icon" />
              <p>正在加载录音详情…</p>
            </div>
          ) : detail && showingDetail ? (mobileShowDetail || split) && (
            <RecordingDetailView key={recordingAudioPath(detail)}
              recording={detail}
              greetingColumns={settings.greetingColumns ?? DEFAULT_GREETING_COLUMNS}
              onUpdateGreetingColumns={handleUpdateGreetingColumns}
              prioritizing={prioritizingId === detail.id}
              onPrioritize={(id) => handlePrioritizeRecording(id, false)}
              onUpdated={handleDetailUpdated}
              onDeleted={handleDetailDeleted}
              onBack={() => { setMobileShowDetail(false); setSplit(false); }}
              onToast={showToast}
            />
          ) : (
            <div className="detail-empty">
              <Bluetooth size={30} className="empty-list__icon" />
              <h3>把录音卡靠近电脑，一切自动完成</h3>
              <p>三击录音卡进入配对并完成绑定后，每次开机将自动增量拉取音频（严格去重），直接转写并提炼摘要与待办。</p>
              <div className="empty-list__actions">
                <button type="button" className="btn btn--primary" onClick={() => setPairingOpen(true)}>
                  <Bluetooth size={15} />
                  {device ? '管理 / 重新配对录音卡' : '立即配对录音卡'}
                </button>
                <button type="button" className="btn btn--ghost" onClick={() => fileInputRef.current?.click()}>
                  <Upload size={15} />
                  或拖入本地 MP3 音频体验
                </button>
              </div>
            </div>
          )}
        </section>
      </main>

      <PairingModal
        open={pairingOpen}
        env={env}
        strictSecurity={settings.strictSecurity}
        onEnvUpdated={setEnv}
        onPaired={handlePaired}
        onClose={() => setPairingOpen(false)}
      />

      <SettingsDrawer
        open={settingsOpen}
        device={device}
        env={env}
        settings={settings}
        isSyncing={isSyncing}
        onClose={() => setSettingsOpen(false)}
        onOpenPairing={() => setPairingOpen(true)}
        onTriggerWifiSync={() => {
          setSettingsOpen(false);
          void handleManualSync('wifi');
        }}
        onDeviceUnbound={() => {setDevice(null); setSyncPage(false);}}
        onEnvUpdated={setEnv}
        onSettingsUpdated={setSettings}
        onToast={showToast}
      />

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
