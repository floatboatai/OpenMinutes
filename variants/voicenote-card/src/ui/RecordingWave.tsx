// 只读显示。短录音从本机音频提取峰值，长录音回落到转写分段时间轴。
import { memo, useEffect, useMemo, useState } from 'react';
import type { RecordingDetail, TranscriptSegment } from '../contracts/app';
import { pageConnection } from './connection';
import { recordingAudioPath } from './format';

export function usePeaks(recording: RecordingDetail, duration: number, available: boolean) {
  const { sizeBytes } = recording;
  const url = recordingAudioPath(recording);
  const [result, setResult] = useState<{ url: string; peaks: Float32Array } | null>(null);
  useEffect(() => {
    if (!available || !Number.isFinite(duration) || duration <= 0 || duration > 720 || sizeBytes <= 0 || sizeBytes > 12 * 1024 * 1024) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function measure() {
      const page = await pageConnection;
      const res = await page.fetch(url, { signal, cache: 'no-store' });
      if (!res.ok || signal.aborted) return;
      const bytes = await res.arrayBuffer();
      if (signal.aborted || !bytes.byteLength) return;
      const ctx = new OfflineAudioContext(1, 1, 8000);
      const buffer = await ctx.decodeAudioData(bytes);
      if (signal.aborted) return;
      const samples = buffer.getChannelData(0);
      const peaks = new Float32Array(Math.min(samples.length, 10000));
      const scale = peaks.length / samples.length;
      for (let i=0; i<samples.length; i++) {
        const k = Math.floor(i * scale);
        peaks[k] = Math.max(peaks[k], Math.abs(samples[i]));
      }
      if (peaks.length) setResult({url, peaks});
    }
    const timer = window.setTimeout(() => { void measure().catch(() => { /* 视觉增强失败时不改变原生播放器 */ }); }, 320);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [url, sizeBytes, duration, available]);
  return result?.url === url ? result.peaks : null;
}

type WaveProps = { peaks: Float32Array | null; duration: number; segments?: TranscriptSegment[]; segment?: TranscriptSegment };

export const RecordingWave = memo(function RecordingWave({peaks, duration, segments, segment}: WaveProps) {
  const count = segment ? 22 : 148;
  const path = useMemo(() => {
    if (!duration || !Number.isFinite(duration)) return '';
    const start = segment ? segment.startMs / 1000 : 0;
    const end = segment ? Math.min(duration, segment.endMs / 1000) : duration;
    if (end <= start) return '';
    const bins = new Float32Array(count);
    if (peaks) {
      const lower = Math.max(0, Math.floor(peaks.length * start / duration));
      const upper = Math.min(peaks.length, Math.ceil(peaks.length * end / duration));
      for (let i=0; i<count; i++) {
        const lo = lower + Math.floor(i * (upper-lower)/count);
        const hi = lower + Math.ceil((i+1) * (upper-lower)/count);
        for (let j=lo; j<hi; j++) bins[i] = Math.max(bins[i], peaks[j]);
      }
    } else if (segments?.length) {
      // 同一时间格按实际转写字数/时长画语句密度，不以随机波形代替振幅。
      for (const s of segments) {
        const from = Math.max(0, Math.floor(count*s.startMs/(1000*duration)));
        const to = Math.min(count, Math.ceil(count*s.endMs/(1000*duration)));
        const density = Math.min(1, s.text.length*100/Math.max(1,s.endMs-s.startMs));
        for (let i=from; i<to; i++) bins[i] = Math.max(bins[i], density);
      }
    } else return '';
    const max = Math.max(.015,...bins);
    return Array.from(bins,(p,i)=>{
      const h = +(1 + 16 * Math.pow(p / max,.74)).toFixed(1);
      return `M${i*5+2.5} ${20-h}v${2*h}`;
    }).join('');
  },[count, duration, peaks, segment, segments]);
  if (!path) return segment ? null : <span className="time-line" aria-hidden="true" />;
  return <svg aria-hidden="true" className={segment ? 'clip-wave' : 'full-wave'} viewBox={`0 0 ${count*5} 40`} preserveAspectRatio="none">
    <path d={path} stroke="currentColor" strokeWidth="2.65" strokeLinecap="round"/>
  </svg>;
});