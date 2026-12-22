// ABOUTME: 时间、时长、体积格式化与总结 Markdown 导出辅助函数。

import type { GreetingColumnKey, RecordingDetail } from '../contracts/app';

export function recordingAudioPath(rec: Pick<RecordingDetail, 'id' | 'createdAt' | 'sizeBytes'>): string {
  return `/api/recordings/${rec.id}/audio?v=${encodeURIComponent(rec.createdAt)}-${rec.sizeBytes}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatTimestampMs(ms: number): string {
  return formatDuration(Math.floor(Math.max(0, ms) / 1000));
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDateTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  const sameYear = dt.getFullYear() === now.getFullYear();
  const sameDay =
    sameYear && dt.getMonth() === now.getMonth() && dt.getDate() === now.getDate();
  if (sameDay) return `今天 ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    dt.getFullYear() === yesterday.getFullYear() &&
    dt.getMonth() === yesterday.getMonth() &&
    dt.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${time}`;
  }
  const datePart = sameYear
    ? `${dt.getMonth() + 1}月${dt.getDate()}日`
    : `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}/${pad(dt.getDate())}`;
  return `${datePart} ${time}`;
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

const DEFAULT_MD_GREETING_COLUMNS: GreetingColumnKey[] = ['timestamp', 'companyRole', 'greeting', 'note'];

export function buildSummaryMarkdown(
  rec: RecordingDetail,
  visibleColumns: GreetingColumnKey[] = DEFAULT_MD_GREETING_COLUMNS,
): string {
  const greetingEntries = rec.greetingEntries ?? [];
  const isGreeting = Boolean(rec.isGreetingScene) || greetingEntries.length > 0;
  const colSet = new Set(visibleColumns);
  const showTimestamp = colSet.has('timestamp');
  const showCompanyRole = colSet.has('companyRole');
  const showGreeting = colSet.has('greeting');
  const showNote = colSet.has('note');

  const lines: string[] = [
    `# ${rec.title}`,
    '',
    `> 记录时间：${formatDateTime(rec.recordedAt)} · 时长：${formatDuration(rec.durationSec)}`,
  ];
  if (rec.source === 'synthetic') lines.push('> 场景演示 · 合成语音，非现场记录。');
  if (isGreeting) {
    lines.push('', '## Floatboat AI智能总结');
    if (rec.summaryText) {
      lines.push('', rec.summaryText);
    }
    if (greetingEntries.length > 0) {
      const headers = ['序号'];
      if (showTimestamp) headers.push('时间点');
      headers.push('打招呼对象');
      if (showCompanyRole) headers.push('对方公司及身份');
      if (showGreeting) headers.push('打招呼内容');
      if (showNote) headers.push('备注');

      lines.push(
        '',
        '### 打招呼对象一览',
        '',
        `| ${headers.join(' | ')} |`,
        `| ${headers.map(() => '---').join(' | ')} |`,
      );
      greetingEntries.forEach((entry, index) => {
        const tsLabel =
          entry.timestamp?.trim() ||
          (typeof entry.timestampMs === 'number' && Number.isFinite(entry.timestampMs)
            ? formatTimestampMs(entry.timestampMs)
            : '');
        const cells = [String(index + 1)];
        if (showTimestamp) cells.push(escapeMdCell(tsLabel) || '—');
        cells.push(escapeMdCell(entry.person));
        if (showCompanyRole) cells.push(escapeMdCell(entry.companyRole ?? '') || '—');
        if (showGreeting) cells.push(escapeMdCell(entry.greeting || '打招呼问好'));
        if (showNote) cells.push(escapeMdCell(entry.note) || '—');
        lines.push(`| ${cells.join(' | ')} |`);
      });
    }
  } else if (rec.summaryText) {
    lines.push('', '## 核心摘要', '', rec.summaryText);
  }
  if (rec.keyPoints.length > 0) {
    lines.push('', '## 关键要点', '');
    for (const point of rec.keyPoints) lines.push(`- ${point}`);
  }
  if (rec.actionItems.length > 0) {
    lines.push('', '## 待办行动项', '');
    for (const item of rec.actionItems) lines.push(`- [ ] ${item}`);
  }
  return lines.join('\n');
}
