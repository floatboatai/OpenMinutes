import { ArrowLeft, RefreshCw } from 'lucide-react';
import type { PairedDevice, SyncState } from '../contracts/app';
import { formatDateTime } from './format';

type Props = {
  device: PairedDevice;
  sync: SyncState;
  percent: number | null;
  active: boolean;
  start: (reconnectId?: string) => void;
  back: () => void;
};

export function StudioSync({ device, sync, percent, active, start, back }: Props) {
  const downloading = sync.phase === 'downloading';
  const done = sync.phase === 'done';
  const failed = sync.phase === 'error';
  const confirmId = failed ? sync.reconnectId : null;
  const progress = done ? 100 : downloading ? percent : null;
  const route = sync.transport === 'wifi' ? 'Wi-Fi' : sync.transport === 'ble' ? '蓝牙' : null;
  return <section className="sync-stage" aria-label="录音同步">
    <div className="sync-stage-head">
      <div>
        <h2>{device.name}</h2>
        <p>已配对{route ? `　/　${route}` : ''}</p>
      </div>
      <button type="button" onClick={() => start()} disabled={active} className={`btn ${active || confirmId ? 'btn--ghost' : 'btn--primary'}`}>
        {!active && <RefreshCw size={15}/>}{active ? '同步中' : confirmId ? '重新搜索' : failed ? '重新同步' : '立即同步'}
      </button>
    </div>
    <div className="sync-stage-body">
      <span className="recorder-mini" aria-hidden="true"/>
      <div className="sync-stage-progress" role="status">
        <div><strong>{confirmId ? '发现同名录音卡' : downloading ? '正在导入新录音' : done ? '同步完成' : failed ? '同步未完成' : sync.phase === 'connecting' ? '正在连接录音卡' : active ? '正在同步录音' : '录音同步'}</strong>
          {progress !== null && <b>{progress}%</b>}
        </div>
        {progress !== null && <progress max="100" value={progress} aria-label={downloading ? '当前文件进度' : '同步完成'}/>}
        {active && !downloading && <progress aria-label="正在连接录音卡"/>}
        {(done || downloading) && <div className="sync-stage-counts"><span>新增 <b>{sync.downloadedCount}</b> 条</span><span>自动跳过 <b>{sync.skippedCount}</b> 条重复录音</span></div>}
        <p className={failed && !confirmId ? 'error-icon' : ''}>{sync.message || (device.lastSyncAt ? `最近同步 ${formatDateTime(device.lastSyncAt)}` : '同步时只导入新录音。')}</p>
        {confirmId && <button type="button" className="btn btn--primary sync-verify" onClick={() => start(confirmId)}>核对这张卡并同步</button>}
      </div>
    </div>
    <button type="button" className="btn btn--ghost sync-back" onClick={back}><ArrowLeft size={15}/>返回录音</button>
  </section>;
}