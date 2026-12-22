// ABOUTME: 极简设置抽屉：管理已绑定录音卡、自动同步与转写总结开关、蓝牙组件状态。

import { useState } from 'react';
import { Bluetooth, CheckCircle2, Loader2, ShieldAlert, ShieldCheck, Trash2, Wifi, Wrench, X } from 'lucide-react';
import type { AppSettings, BleEnvStatus, PairedDevice } from '../contracts/app';
import { isHardwareProtected } from '../contracts/app';
import { provisionBleRuntime, unbindBleDevice, updateAppSettings } from './api';
import { formatDateTime } from './format';

interface SettingsDrawerProps {
  open: boolean;
  device: PairedDevice | null;
  env: BleEnvStatus;
  settings: AppSettings;
  isSyncing: boolean;
  onClose: () => void;
  onOpenPairing: () => void;
  onTriggerWifiSync: () => void;
  onDeviceUnbound: () => void;
  onEnvUpdated: (env: BleEnvStatus) => void;
  onSettingsUpdated: (settings: AppSettings) => void;
  onToast: (message: string) => void;
}

export function SettingsDrawer({
  open,
  device,
  env,
  settings,
  isSyncing,
  onClose,
  onOpenPairing,
  onTriggerWifiSync,
  onDeviceUnbound,
  onEnvUpdated,
  onSettingsUpdated,
  onToast,
}: SettingsDrawerProps) {
  const [saving, setSaving] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [provisioning, setProvisioning] = useState(false);

  if (!open) return null;

  async function patchSetting(patch: Partial<AppSettings>) {
    setSaving(true);
    try {
      const next = await updateAppSettings(patch);
      onSettingsUpdated(next);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleUnbind() {
    setUnbinding(true);
    try {
      const res = await unbindBleDevice();
      setConfirmUnbind(false);
      onDeviceUnbound();
      onToast(
        res.hardwareCleared
          ? '已同步清除录音卡硬件绑定并解绑'
          : '已解除本地绑定（若卡片离线且启用了硬件门禁，下次换绑需五击卡片重置）',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '解绑失败');
    } finally {
      setUnbinding(false);
    }
  }

  async function handleProvision() {
    setProvisioning(true);
    try {
      const updated = await provisionBleRuntime();
      onEnvUpdated(updated);
      onToast(updated.ready ? '蓝牙通信组件已就绪' : updated.detail);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '初始化蓝牙组件失败');
    } finally {
      setProvisioning(false);
    }
  }

  return (
    <div className="drawer-backdrop" role="dialog" aria-modal="true" aria-labelledby="settings-drawer-title">
      <div className="drawer-panel">
        <div className="drawer-header">
          <h2 id="settings-drawer-title">工作台设置</h2>
          <button type="button" className="icon-btn" aria-label="关闭设置" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="drawer-body">
          <section className="settings-section">
            <h3>已绑定录音卡</h3>
            {device ? (
              <div className="device-detail-card">
                <div className="device-detail-card__top">
                  <span className="recorder-mini" aria-hidden="true" />
                  <div>
                    <strong>{device.name}</strong>
                    <span className="muted-line">序列号：{device.serial}</span>
                  </div>
                  {isHardwareProtected(device) ? (
                    <span className="pill pill--success">
                      <ShieldCheck size={12} /> 硬件门禁已保护
                    </span>
                  ) : (
                    <span className="pill pill--warn">
                      <ShieldAlert size={12} /> 未确认硬件门禁保护
                    </span>
                  )}
                </div>
                <div className="device-detail-card__stats">
                  <span>电量 {device.batteryPct !== null ? `${device.batteryPct}%` : '—'}</span>
                  <span>剩余空间 {device.freeSpacePct !== null ? `${device.freeSpacePct}%` : '—'}</span>
                  <span>最近同步 {device.lastSyncAt ? formatDateTime(device.lastSyncAt) : '尚未同步'}</span>
                </div>
                <div className="device-detail-card__actions">
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={isSyncing}
                    onClick={onTriggerWifiSync}
                  >
                    <Wifi size={14} />
                    Wi-Fi 高速同步
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => {
                      onClose();
                      onOpenPairing();
                    }}
                  >
                    <Bluetooth size={14} />
                    更换录音卡
                  </button>
                  {!confirmUnbind ? (
                    <button
                      type="button"
                      className="btn btn--danger-ghost btn--sm"
                      onClick={() => setConfirmUnbind(true)}
                    >
                      <Trash2 size={14} />
                      解除绑定
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--danger btn--sm"
                      onClick={() => void handleUnbind()}
                      disabled={unbinding}
                    >
                      {unbinding ? '解绑中…' : '确认解绑'}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="device-empty-box">
                <p>尚未绑定录音卡。配对后靠近电脑将自动同步音频。</p>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => {
                    onClose();
                    onOpenPairing();
                  }}
                >
                  <Bluetooth size={14} />
                  立即蓝牙配对
                </button>
              </div>
            )}
          </section>

          <section className="settings-section">
            <h3>同步与智能处理</h3>
            <label className="toggle-row">
              <div>
                <strong>长录音自动切换卡片 Wi-Fi 高速导出</strong>
                <span>超过 200KB 或多条待同步时自动开启卡片热点并用 FTP 高速拉取，完成后自动切回原 Wi-Fi 再转写</span>
              </div>
              <input
                type="checkbox"
                checked={settings.wifiPreferred}
                disabled={saving}
                onChange={(e) => void patchSetting({ wifiPreferred: e.target.checked })}
              />
            </label>

            <label className="toggle-row">
              <div>
                <strong>自动蓝牙增量同步</strong>
                <span>录音卡开机靠近电脑时自动检查并拉取未同步音频</span>
              </div>
              <input
                type="checkbox"
                checked={settings.autoSync}
                disabled={saving}
                onChange={(e) => void patchSetting({ autoSync: e.target.checked })}
              />
            </label>

            {settings.autoSync && (
              <div className="select-row">
                <label htmlFor="sync-interval-select">自动检查间隔</label>
                <select
                  id="sync-interval-select"
                  value={settings.syncIntervalMin}
                  disabled={saving}
                  onChange={(e) => void patchSetting({ syncIntervalMin: Number(e.target.value) })}
                >
                  <option value={1}>每 1 分钟</option>
                  <option value={3}>每 3 分钟（推荐）</option>
                  <option value={5}>每 5 分钟</option>
                  <option value={15}>每 15 分钟</option>
                </select>
              </div>
            )}

            <label className="toggle-row">
              <div>
                <strong>拉取后自动转写与 AI 总结</strong>
                <span>新录音落盘并去重后立即自动生成文字稿、摘要与待办</span>
              </div>
              <input
                type="checkbox"
                checked={settings.autoPipeline}
                disabled={saving}
                onChange={(e) => void patchSetting({ autoPipeline: e.target.checked })}
              />
            </label>

            <label className="toggle-row">
              <div>
                <strong>严格配对安全模式（推荐开启）</strong>
                <span>强制校验录音卡硬件门禁；未刷安全固件的旧卡将拦截提醒，防止他人随意直连</span>
              </div>
              <input
                type="checkbox"
                checked={settings.strictSecurity}
                disabled={saving}
                onChange={(e) => void patchSetting({ strictSecurity: e.target.checked })}
              />
            </label>

            <label className="toggle-row">
              <div>
                <strong>区分发言人</strong>
                <span>在转写文稿中自动标注不同发言人角色</span>
              </div>
              <input
                type="checkbox"
                checked={settings.speakerDiarization}
                disabled={saving}
                onChange={(e) => void patchSetting({ speakerDiarization: e.target.checked })}
              />
            </label>
          </section>

          <section className="settings-section">
            <h3>本机蓝牙组件</h3>
            <div className="env-row">
              <div className="env-row__status">
                {env.ready ? (
                  <CheckCircle2 size={16} className="success-icon" />
                ) : (
                  <Wrench size={16} className="warn-icon" />
                )}
                <span>{env.detail}</span>
              </div>
              {!env.ready && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => void handleProvision()}
                  disabled={provisioning}
                >
                  {provisioning ? <Loader2 size={14} className="spin" /> : null}
                  {provisioning ? '准备中…' : '一键准备'}
                </button>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
