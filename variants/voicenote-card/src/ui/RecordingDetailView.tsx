// ABOUTME: 录音详情画布：就地改标题、紧凑音频播放器、AI 总结卡片（摘要/要点/待办）与可点击定位的转写全文。

import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpToLine,
  Bluetooth,
  Check,
  Square,
  Clock,
  Copy,
  FileText,
  HardDriveUpload,
  Loader2,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import type { GreetingColumnKey, RecordingDetail } from '../contracts/app';
import { DEFAULT_GREETING_COLUMNS, isBusyStatus } from '../contracts/app';
import { deleteRecording, renameRecording, retryRecording } from './api';
import { buildSummaryMarkdown, formatDateTime, formatDuration, formatFileSize, formatTimestampMs, recordingAudioPath } from './format';
import { RecordingWave, usePeaks } from './RecordingWave';

interface RecordingDetailViewProps {
  recording: RecordingDetail;
  greetingColumns?: GreetingColumnKey[];
  onUpdateGreetingColumns?: (columns: GreetingColumnKey[]) => Promise<void>;
  prioritizing?: boolean;
  onPrioritize?: (id: number) => Promise<void>;
  onUpdated: (rec: RecordingDetail) => void;
  onDeleted: (id: number) => void;
  onBack?: () => void;
  onToast: (message: string) => void;
}

const SPEEDS = [1, 1.5, 2] as const;

const GREETING_COLUMN_OPTIONS: Array<{ key: GreetingColumnKey; label: string }> = [
  { key: 'timestamp', label: '时间点' },
  { key: 'companyRole', label: '对方公司及身份' },
  { key: 'greeting', label: '打招呼内容' },
  { key: 'note', label: '备注' },
];

export function RecordingDetailView({
  recording,
  greetingColumns = DEFAULT_GREETING_COLUMNS,
  onUpdateGreetingColumns,
  prioritizing = false,
  onPrioritize,
  onUpdated,
  onDeleted,
  onBack,
  onToast,
}: RecordingDetailViewProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playOnSeek = useRef(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(recording.title);
  const [savingTitle, setSavingTitle] = useState(false);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [audioDuration, setAudioDuration] = useState(recording.durationSec || 0);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [audioError, setAudioError] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [copiedKey, setCopiedKey] = useState<'summary' | 'transcript' | null>(null);
  const [columnPickerOpen, setColumnPickerOpen] = useState(false);
  const [metadataReady, setMetadataReady] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  type Section = 'overview' | 'people' | 'recognize' | 'listen' | 'text';
  const [section, setSection] = useState<Section>('overview');
  const [selectedPerson, setPerson] = useState<number | null>(null);
  const previous = useRef<Section>('overview');
  const savedY = useRef(0);
  function goTo(name: Section) {
    if (section !== 'listen' && name === 'listen') {
      previous.current = section;
      savedY.current = scroll.current?.scrollTop ?? 0;
    }
    setSection(name);
    setColumnPickerOpen(false);
    if (scroll.current) scroll.current.scrollTop = 0;
  }
  function leavePlayer() {
    goTo(previous.current);
    requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = savedY.current; });
  }
  function hear(ms:number, person:number | null) {
    setPerson(person);
    goTo('listen');
    seekToMs(ms);
  }

  function toggleGreetingColumn(col: GreetingColumnKey) {
    if (!onUpdateGreetingColumns) return;
    const set = new Set(greetingColumns);
    if (set.has(col)) {
      set.delete(col);
    } else {
      set.add(col);
    }
    const next = DEFAULT_GREETING_COLUMNS.filter((k) => set.has(k));
    void onUpdateGreetingColumns(next);
  }

  useEffect(() => {
    setDraftTitle(recording.title);
    setEditingTitle(false);
    setConfirmDelete(false);
    setColumnPickerOpen(false);
    setSection(recording.source !== 'synthetic' && recording.summaryText && recording.greetingEntries?.length ? 'people' : 'overview');
    setPerson(null);
    previous.current = 'overview';
    if (scroll.current) scroll.current.scrollTop = 0;
    setPlaying(false);
    playOnSeek.current = false;
    setCurrentTime(0);
    setAudioDuration(recording.durationSec || 0);
    setAudioError(false);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
  }, [recording.id]);

  useEffect(() => {
    if (!editingTitle) setDraftTitle(recording.title);
  }, [recording.title, editingTitle]);

  async function saveTitle() {
    const trimmed = draftTitle.trim();
    if (!trimmed || trimmed === recording.title) {
      setDraftTitle(recording.title);
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    try {
      const updated = await renameRecording(recording.id, trimmed);
      onUpdated(updated);
      setEditingTitle(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '修改标题失败');
    } finally {
      setSavingTitle(false);
    }
  }

  function startAudio(el: HTMLAudioElement) {
    void el.play().catch((error: unknown) => {
      if (audioRef.current !== el || (error instanceof DOMException && error.name === 'AbortError')) return;
      if (el.error) setAudioError(true);
      else onToast('未能自动播放，请点播放键继续回听');
    });
  }

  function togglePlay() {
    const el = audioRef.current;
    if (!el || audioError) return;
    playOnSeek.current = false;
    if (el.paused) {
      startAudio(el);
    } else {
      el.pause();
    }
  }

  function seekToMs(ms: number) {
    const el = audioRef.current;
    if (!el || audioError) return;
    const target = Math.min(Number.isFinite(el.duration) ? el.duration : Infinity, Math.max(0, ms / 1000));
    playOnSeek.current = true;
    el.currentTime = target;
    setCurrentTime(target);
    // 在点击的用户手势内启动播放，避免等待 seeked 后失去播放授权。
    if (el.paused) startAudio(el);
    if (!el.seeking) playOnSeek.current = false;
  }

  function cycleSpeed() {
    const nextIdx = (speedIdx + 1) % SPEEDS.length;
    setSpeedIdx(nextIdx);
    if (audioRef.current) {
      audioRef.current.playbackRate = SPEEDS[nextIdx];
    }
  }

  async function copyText(kind: 'summary' | 'transcript', text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(kind);
      onToast(kind === 'summary' ? '已复制 AI 总结（Markdown）' : '已复制完整转写');
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      onToast('复制失败，请手动选中复制');
    }
  }

  async function handleRetry() {
    setRetrying(true);
    try {
      const updated = await retryRecording(recording.id);
      onUpdated(updated);
      onToast('已优先加入处理，正在重新转写与总结');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重新处理失败');
    } finally {
      setRetrying(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await deleteRecording(recording.id);
      onDeleted(recording.id);
      onToast('已删除该条录音（原始文件已移至回收目录）');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败');
      setDeleting(false);
    }
  }

  const synthetic = recording.source === 'synthetic';
  const busy = isBusyStatus(recording.status);
  const totalSec = audioDuration > 0 ? audioDuration : recording.durationSec;
  const currentMs = currentTime * 1000;
  const peaks = usePeaks(recording, totalSec, metadataReady && !audioError);
  const progress = totalSec > 0 ? Math.min(100,100*currentTime/totalSec) : 0;
  const hasPeople = Boolean(recording.greetingEntries?.length && recording.summaryText);
  const activeSegment = recording.transcriptSegments.findIndex((seg, i, all) =>
    currentMs >= seg.startMs && currentMs < (all[i+1]?.startMs ?? Infinity) &&
    (seg.endMs <= seg.startMs || currentMs <= seg.endMs + 400));
  const contacts = recording.greetingEntries ?? [];
  const view = !hasPeople && (section === 'people' || section === 'recognize') ? 'overview' : section;
  const activePerson = contacts.findIndex((g,i)=>typeof g.timestampMs === 'number' && currentMs >= g.timestampMs && currentMs < (contacts[i+1]?.timestampMs ?? Infinity));
  const person = selectedPerson !== null && activePerson >= 0 ? contacts[activePerson] : undefined;
  const phrase = recording.transcriptSegments[activeSegment];
  const phraseChars = Array.from(phrase?.text ?? '');
  const fraction = phrase && phrase.endMs > phrase.startMs ? Math.min(1, Math.max(0, (currentMs-phrase.startMs)/(phrase.endMs-phrase.startMs))) : 0;
  const cut = Math.floor(phraseChars.length * fraction);
  const summaryCopy = <button type="button" className="btn btn--primary btn--sm" onClick={() => void copyText('summary', buildSummaryMarkdown(recording, greetingColumns))}>
    {copiedKey === 'summary' ? <Check size={14}/> : null}{copiedKey === 'summary' ? '已复制' : '复制总结'}
  </button>;

  return (
    <article className="detail-canvas" data-view={view}>
      <header className="detail-header">
        {onBack && (
          <button type="button" className="icon-btn mobile-back-btn" aria-label="返回列表" title="返回录音列表" onClick={() => {playOnSeek.current=false;audioRef.current?.pause();onBack();}}>
            <ArrowLeft size={18} />
          </button>
        )}
        <div className="detail-header__main">
          {editingTitle ? (
            <input
              type="text"
              className="title-input"
              value={draftTitle}
              maxLength={80}
              autoFocus
              disabled={savingTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveTitle();
                if (e.key === 'Escape') {
                  setDraftTitle(recording.title);
                  setEditingTitle(false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="title-display-btn"
              onClick={() => setEditingTitle(true)}
              title={`${recording.title} · 点击编辑标题`}
            >
              <h2>{recording.title}</h2>
              <Pencil size={14} className="title-edit-icon" />
            </button>
          )}
          <div className="detail-meta-row">
            <span>{formatDateTime(recording.recordedAt)}</span>
            <span>·</span>
            <span className="tabular">{formatDuration(totalSec)}</span>
            <span>·</span>
            <span className="tabular">{formatFileSize(recording.sizeBytes)}</span>
            <span className="source-chip">
              {synthetic ? <Sparkles size={12} /> : recording.source === 'ble' ? <Bluetooth size={12} /> : <HardDriveUpload size={12} />}
              {synthetic ? '合成语音' : recording.source === 'ble' ? '录音卡同步' : '本地导入'}
            </span>
          </div>
        </div>

        <div className="detail-header__actions">
          {!synthetic && <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => void handleRetry()}
            disabled={busy || retrying}
            title="重新转写与总结"
          >
            <RotateCcw size={14} />
            <span className="hide-xs">重跑</span>
          </button>}
          {!confirmDelete ? (
            <button
              type="button"
              className="icon-btn icon-btn--danger"
              aria-label="删除录音"
              title="删除录音"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={16} />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--danger btn--sm"
              onClick={() => void handleDelete()}
              disabled={deleting}
            >
              {deleting ? '删除中…' : '确认删除'}
            </button>
          )}
        </div>
      </header>

      <nav className="reading-links" aria-label="切换录音内容">
        <button type="button" aria-current={view==='overview'} onClick={() => goTo('overview')}>AI 总结</button>
        {hasPeople && <button type="button" aria-current={view==='people'} onClick={() => goTo('people')}>人脉跟进表</button>}
        {hasPeople && <button type="button" aria-current={view==='recognize'} onClick={() => goTo('recognize')}>交流对象</button>}
        <button type="button" aria-current={view==='text'} onClick={() => goTo('text')}>完整转写</button>
        <button type="button" aria-current={view==='listen'} onClick={() => { if (view!=='listen') {setPerson(activePerson >= 0 ? activePerson : null);goTo('listen');} }}>原声回听</button>
      </nav>
      {view === 'recognize' && <h3 className="recognition-title">识别交流对象</h3>}
      {view === 'listen' && <div className="listen-heading">
        <span className="initial" aria-hidden="true">{Array.from(person?.person ?? phrase?.speaker ?? '声')[0]}</span>
        <div><h3>{person?.person ?? phrase?.speaker ?? '原声回听'}</h3><span>{person?.companyRole || recording.title}</span></div>
        <button className="btn btn--ghost btn--sm" type="button" onClick={leavePlayer}><ArrowLeft size={14}/>返回</button>
      </div>}
      <section className="player-bar" aria-label="音频播放">
        <audio
          ref={audioRef}
          src={recordingAudioPath(recording)}
          preload="metadata"
          onEmptied={() => setMetadataReady(false)}
          onSeeked={e => {
            const el = e.currentTarget;
            if (!playOnSeek.current || el.seeking) return;
            playOnSeek.current = false;
            if (el.paused && !el.ended) startAudio(el);
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => { playOnSeek.current = false; setPlaying(false); setAudioError(true); }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            setMetadataReady(true);
            e.currentTarget.playbackRate = SPEEDS[speedIdx];
            if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
              setAudioDuration(e.currentTarget.duration);
            }
          }}
        />
        <button
          type="button"
          className="player-play-btn"
          onClick={togglePlay}
          disabled={audioError}
          aria-label={playing ? '暂停播放' : '播放录音'}
        >
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <span className="player-time tabular">{formatDuration(currentTime)}</span>
        <div className="seek-track" title={peaks ? '波形 · 拖动定位' : '时间轴 · 拖动定位'}>
          <div className="wave-background"><RecordingWave peaks={peaks} duration={totalSec} segments={recording.transcriptSegments}/></div>
          <div className="wave-elapsed" style={{clipPath:`inset(0 ${100-progress}% 0 0)`}}><RecordingWave peaks={peaks} duration={totalSec} segments={recording.transcriptSegments}/></div>
          <span aria-hidden="true" className="wave-head" style={{left:`${progress}%`}} />
          <input
          type="range"
          className="player-scrubber"
          aria-label="播放进度"
          aria-valuetext={`${formatDuration(currentTime)} / ${formatDuration(totalSec)}`}
          min={0}
          max={Math.max(1, totalSec)}
          step={0.5}
          value={Math.min(currentTime, Math.max(1, totalSec))}
          disabled={audioError}
          onChange={(e) => {
            const sec = Number(e.target.value);
            playOnSeek.current = false;
            setCurrentTime(sec);
            if (audioRef.current) audioRef.current.currentTime = sec;
          }}
        />
        </div>
        <span className="player-time tabular">{formatDuration(totalSec)}</span>
        <button
          type="button"
          className="player-speed-btn tabular"
          onClick={cycleSpeed}
          disabled={audioError}
          title="切换倍速"
        >
          {SPEEDS[speedIdx]}x
        </button>
      </section>

      {busy && recording.status === 'pending' && (() => {
        const pos = recording.queuePosition ?? null;
        const total = recording.queueTotal ?? 0;
        const prioritized = Boolean(recording.isPrioritized);
        const isFrontPriority = prioritized && pos === 1;
        const canCutIn = Boolean(onPrioritize) && !isFrontPriority;
        let headline = '已排队，等待自动转写与总结…';
        let subtitle = '正在等待前面的录音完成处理，点击右侧按钮可立即插队优先转写与总结。';

        if (isFrontPriority) {
          headline = '已优先插队 · 下一条立即处理';
          subtitle = '当前已有两条录音在并行处理中，任意一条完成后将第一时间开始本条。';
        } else if (prioritized && pos && pos > 1) {
          headline = `已优先插队 · 优先队列第 ${pos} 位`;
          subtitle = '将在更早插队的录音完成后处理，也可点击右侧按钮移到最前。';
        } else if (prioritized) {
          headline = '已优先插队，即将开始处理…';
          subtitle = '等待当前同步或前序插队任务完成后第一时间处理。';
        } else if (pos && total > 1) {
          headline = `排队等待中 · 第 ${pos} / ${total} 位`;
        } else if (pos === 1) {
          headline = '排队等待中 · 下一条处理';
        }

        return (
          <div className={`status-banner ${prioritized ? 'status-banner--priority' : 'status-banner--queued'}`}>
            {prioritized ? <Zap size={16} /> : <Clock size={16} />}
            <div className="status-banner__content">
              <strong className="tabular">{headline}</strong>
              <span className="status-banner__sub">{subtitle}</span>
            </div>
            {canCutIn && onPrioritize && (
              <button
                type="button"
                className="btn btn--primary btn--sm status-banner__action"
                onClick={() => void onPrioritize(recording.id)}
                disabled={prioritizing}
              >
                {prioritizing ? (
                  <Loader2 size={14} className="spin" />
                ) : prioritized ? (
                  <ArrowUpToLine size={14} />
                ) : (
                  <Zap size={14} />
                )}
                {prioritizing ? '插队中…' : prioritized ? '移到最前' : '立即插队'}
              </button>
            )}
          </div>
        );
      })()}

      {busy && recording.status !== 'pending' && (
        <div className={`status-banner ${recording.isPrioritized ? 'status-banner--priority' : 'status-banner--busy'}`}>
          <Loader2 size={16} className="spin" />
          <div className="status-banner__content">
            <strong className="tabular">
              {recording.status === 'transcribing' &&
                (recording.isPrioritized
                  ? `正在优先语音转写（${recording.progressPct}%）…`
                  : `正在语音转写（${recording.progressPct}%）…`)}
              {recording.status === 'summarizing' &&
                (recording.isPrioritized
                  ? '转写完成，正在优先生成 AI 总结与待办…'
                  : '转写完成，正在生成 AI 总结与待办…')}
            </strong>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${Math.max(8, recording.progressPct)}%` }} />
            </div>
          </div>
        </div>
      )}

      {recording.status === 'failed' && (
        <div className="status-banner status-banner--error" role="alert">
          <AlertCircle size={16} />
          <div className="status-banner__content">
            <strong>处理失败</strong>
            <span>{recording.errorMessage ?? '请检查网络连接或积分余额后重试'}</span>
          </div>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void handleRetry()} disabled={retrying}>
            重试
          </button>
        </div>
      )}

      {audioError && <div className="audio-warning" role="status">音频加载失败，文字仍可查看。 <button type="button" className="btn btn--ghost btn--sm" onClick={() => {
        setAudioError(false);setMetadataReady(false);audioRef.current?.load();
      }}>重新加载音频</button></div>}
      <div className="detail-scroll" ref={scroll}>
        {view === 'listen' && <div className="spoken-line">
          {phrase ? <p><span>{phraseChars.slice(0,cut).join('')}</span>{phraseChars.slice(cut).join('')}</p> : <p className="spoken-hint">{recording.transcriptSegments.length ? '当前时间点暂无转写' : recording.transcriptText || '暂无转写文稿'}</p>}
        </div>}
        {view === 'recognize' && <section className="people-stage">
          <div className="people-portraits">{contacts.map((g,i) => {
            const time = g.timestampMs;
            const timed = typeof time==='number' && Number.isFinite(time) && !audioError;
            return <button key={i} type="button" title={timed ? `${g.person} · 回听原声` : `${g.person} · 查看人脉表`} onClick={()=>{ if(timed) hear(time,i); else goTo('people'); }}>
              <span className="initial" aria-hidden="true">{Array.from(g.person.trim())[0]}</span><strong>{g.person}</strong>
            </button>;
          })}</div>
        </section>}
        {(() => {
          const greetingEntries = recording.greetingEntries ?? [];
          const isGreeting = Boolean(recording.isGreetingScene) || greetingEntries.length > 0;
          const colSet = new Set(greetingColumns);
          const showTimestamp = colSet.has('timestamp');
          const showCompanyRole = colSet.has('companyRole');
          const showGreeting = colSet.has('greeting');
          const showNote = colSet.has('note');
          return (
            <section data-region="overview" className={`content-card${isGreeting ? ' content-card--greeting' : ''}`}>
              <div className="content-card__header">
                <div className="content-card__title">
                  <Sparkles size={16} className="accent-icon" />
                  <h3>{isGreeting ? 'Floatboat AI智能总结' : '录音纪要'}</h3>
                  {!isGreeting && <span className="section-stat ai-credit">Floatboat AI</span>}
                  {isGreeting && (
                    <span className="greeting-scene-badge tabular">
                      {greetingEntries.length > 0 ? `打招呼 · ${greetingEntries.length} 人` : '打招呼场景'}
                    </span>
                  )}
                  {recording.summaryText && !!recording.actionItems.length && <span className="section-stat">{recording.actionItems.length} 项待办</span>}
                </div>
                {recording.summaryText && summaryCopy}
              </div>

              {recording.summaryText ? (
                <div className="summary-content">
                  <div className="summary-block intro-block">
                    <h4>核心摘要</h4>
                    <p className="summary-paragraph">{recording.summaryText}</p>
                  </div>

                  {isGreeting && greetingEntries.length > 0 && (
                    <div className="summary-block contacts" data-region="people">
                      <div className="greeting-section-head">
                        <h4>人脉跟进表</h4>
                        {onUpdateGreetingColumns && (
                          <button
                            type="button"
                            className={`column-picker-btn${columnPickerOpen ? ' is-open' : ''}`}
                            aria-expanded={columnPickerOpen}
                            onClick={() => setColumnPickerOpen((v) => !v)}
                            title="自定义表格显示列"
                          >
                            <SlidersHorizontal size={12} />
                            自定义列
                          </button>
                        )}
                        {summaryCopy}
                      </div>

                      {columnPickerOpen && onUpdateGreetingColumns && (
                        <div className="column-picker-panel" role="group" aria-label="自定义打招呼表格列">
                          <span className="column-toggle-chip is-locked" title="主列固定显示">
                            序号、打招呼对象（固定）
                          </span>
                          {GREETING_COLUMN_OPTIONS.map((opt) => {
                            const active = colSet.has(opt.key);
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                aria-pressed={active}
                                className={`column-toggle-chip${active ? ' is-active' : ''}`}
                                onClick={() => toggleGreetingColumn(opt.key)}
                              >
                                {active && <Check size={11} />}
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div className="greeting-table-wrap">
                        <table className="greeting-table">
                          <thead>
                            <tr>
                              <th className="greeting-table__idx">序号</th>
                              {showTimestamp && <th className="greeting-table__time">录音时间</th>}
                              <th className="greeting-table__person">交流对象</th>
                              {showCompanyRole && <th className="greeting-table__role">公司与身份</th>}
                              {showGreeting && <th>话题</th>}
                              {showNote && <th>跟进 / 备注</th>}
                            </tr>
                          </thead>
                          <tbody>
                            {greetingEntries.map((entry, idx) => {
                              const hasMs = typeof entry.timestampMs === 'number' && Number.isFinite(entry.timestampMs);
                              const tsLabel = entry.timestamp?.trim() || (hasMs ? formatTimestampMs(entry.timestampMs!) : '');
                              return (
                                <tr key={`${entry.person}-${idx}`} className={(playing && idx === activePerson) || (!playing && selectedPerson === idx) ? 'is-playing' : undefined}>
                                  <td className="greeting-table__idx tabular">{String(idx + 1).padStart(2,'0')}</td>
                                  {showTimestamp && (
                                    <td className="greeting-table__time">
                                      {hasMs && !audioError ? (
                                        <button
                                          type="button"
                                          className="timestamp-btn tabular"
                                          onClick={() => hear(entry.timestampMs!, idx)}
                                          title="点击跳转到此处播放"
                                        >
                                          {tsLabel}
                                        </button>
                                      ) : tsLabel ? (
                                        <span className="timestamp-plain tabular">{tsLabel}</span>
                                      ) : (
                                        <span className="greeting-table__note">—</span>
                                      )}
                                    </td>
                                  )}
                                  <td className="greeting-table__person"><span className="contact-name"><span className="initial" aria-hidden="true">{Array.from(entry.person.trim())[0]}</span>{entry.person}</span></td>
                                  {showCompanyRole && (
                                    <td className="greeting-table__role">
                                      {entry.companyRole?.trim() ? entry.companyRole.trim().split(/\s*·\s*/).map((part,i) => <span key={i}>{part}</span>) : <span className="greeting-table__note">—</span>}
                                    </td>
                                  )}
                                  {showGreeting && <td>{entry.greeting || '打招呼问好'}</td>}
                                  {showNote && <td className="greeting-table__note">{entry.note || '—'}</td>}
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {recording.tags.length > 0 && (
                    <div className="tag-row">
                      {recording.tags.map((tag) => (
                        <span key={tag} className="tag-chip">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}

                  {(recording.keyPoints.length > 0 || recording.actionItems.length > 0) && <div className="insights">
                  {recording.keyPoints.length > 0 && (
                    <div className="summary-block">
                      <h4>关键要点</h4>
                      <ul className="bullet-list">
                        {recording.keyPoints.map((point, idx) => (
                          <li key={idx}>{point}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {recording.actionItems.length > 0 && (
                    <div className="summary-block">
                      <h4>待办事项</h4>
                      <ul className="action-list">
                        {recording.actionItems.map((item, idx) => (
                          <li key={idx}>
                            <Square size={15} aria-hidden="true" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  </div>}
                </div>
              ) : (
                <p className="card-placeholder">
                  {busy ? '等待转写完成后自动提炼核心摘要、要点与待办…' : '暂无 AI 总结，可点击右上角「重跑」生成。'}
                </p>
              )}
            </section>
          );
        })()}

        <section className="content-card transcript-section" data-region="text">
          <div className="content-card__header">
            <div className="content-card__title">
              <FileText size={16} className="accent-icon" />
              <h3>录音转写</h3>
              {!!recording.transcriptSegments.length && <span className="section-stat">已识别 {recording.transcriptSegments.length} 段</span>}
            </div>
            {recording.transcriptText && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => void copyText('transcript', (synthetic ? '场景演示 · 合成语音，非现场记录。\n\n' : '') + (recording.transcriptText ?? ''))}
              >
                {copiedKey === 'transcript' ? <Check size={14} /> : <Copy size={14} />}
                {copiedKey === 'transcript' ? '已复制' : '复制全文'}
              </button>
            )}
          </div>

          {recording.transcriptSegments.length > 0 ? (
            <ul className="transcript-list">
              {recording.transcriptSegments.map((seg, idx) => {
                const isActive = idx === activeSegment && (playing || currentTime > 0);
                return (
                  <li key={idx} className={`transcript-item${isActive ? ' is-playing' : ''}`}>
                    <div className="transcript-item__meta">
                      {!audioError ? (
                        <button
                          type="button"
                          className="timestamp-btn tabular"
                          onClick={() => hear(seg.startMs, null)}
                          title="点击跳转到此处播放"
                        >
                          {formatTimestampMs(seg.startMs)}
                        </button>
                      ) : (
                        <span className="timestamp-plain tabular">{formatTimestampMs(seg.startMs)}</span>
                      )}
                      {peaks && <RecordingWave peaks={peaks} duration={totalSec} segment={seg}/>}
                      {seg.speaker && <span className="speaker-badge">{seg.speaker}</span>}
                    </div>
                    <p className="transcript-item__text">{seg.text}</p>
                  </li>
                );
              })}
            </ul>
          ) : recording.transcriptText ? (
            <p className="transcript-plain">{recording.transcriptText}</p>
          ) : (
            <p className="card-placeholder">
              {busy ? '正在识别音频内容，请稍候…' : '暂无转写文稿。'}
            </p>
          )}
        </section>
      </div>
    </article>
  );
}
