// ABOUTME: 3 步严格安全蓝牙配对弹窗：三击进配对 + 硬件单击确认，拦截无门禁旧固件并提供物理双击验卡过渡。

import { useState } from 'react';
import {
  Bluetooth,
  BluetoothSearching,
  CheckCircle2,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Signal,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { BleEnvStatus, PairResultPayload, PairedDevice, PairingMode, ScannedDevice } from '../contracts/app';
import { pairBleCard, provisionBleRuntime, scanBleCards } from './api';

type PairedOutcome = Extract<PairResultPayload, { outcome: 'paired' }>;
type LegacyBlockedOutcome = Extract<PairResultPayload, { outcome: 'legacy_unprotected' }>;

interface PairingModalProps {
  open: boolean;
  env: BleEnvStatus;
  strictSecurity: boolean;
  onEnvUpdated: (env: BleEnvStatus) => void;
  onPaired: (result: PairedOutcome) => void;
  onClose: () => void;
}

type Step = 'guide' | 'scan' | 'confirm' | 'legacy_blocked' | 'legacy_verifying' | 'success';

function RecorderCardGraphic({ pulse }: { pulse: 'fast' | 'confirm' | 'warn' | 'solid' }) {
  return (
    <div className={`card-graphic card-graphic--${pulse}`} aria-hidden="true">
      <div className="card-graphic__body">
        <span className="card-graphic__led" />
        <div className="card-graphic__button-ring">
          <span className="card-graphic__button" />
        </div>
      </div>
    </div>
  );
}

function pairingModeText(mode: PairingMode): string {
  if (mode === 'button_confirmed') return '硬件按键确认（已启用门禁）';
  if (mode === 'legacy_verified') return '物理双击验卡（旧固件过渡）';
  return '旧固件兼容（未启用门禁）';
}

export function PairingModal({
  open,
  env,
  strictSecurity,
  onEnvUpdated,
  onPaired,
  onClose,
}: PairingModalProps) {
  const [step, setStep] = useState<Step>('guide');
  const [busy, setBusy] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [devices, setDevices] = useState<ScannedDevice[]>([]);
  const [selected, setSelected] = useState<ScannedDevice | null>(null);
  const [legacyBlocked, setLegacyBlocked] = useState<LegacyBlockedOutcome | null>(null);
  const [pairResult, setPairResult] = useState<PairedOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  async function handleProvision() {
    setError(null);
    setProvisioning(true);
    try {
      const updated = await provisionBleRuntime();
      onEnvUpdated(updated);
      if (!updated.ready) setError(updated.detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化蓝牙环境失败');
    } finally {
      setProvisioning(false);
    }
  }

  async function handleScan() {
    setError(null);
    setLegacyBlocked(null);
    setStep('scan');
    setBusy(true);
    try {
      const res = await scanBleCards();
      setDevices(res.devices);
    } catch (err) {
      setError(err instanceof Error ? err.message : '蓝牙扫描失败');
    } finally {
      setBusy(false);
    }
  }

  async function handlePair(device: ScannedDevice) {
    setError(null);
    setLegacyBlocked(null);
    setSelected(device);
    setStep(strictSecurity ? 'confirm' : 'legacy_verifying');
    setBusy(true);
    try {
      const res = await pairBleCard(device.address, device.name, strictSecurity ? 'strict' : 'legacy_verify');
      if (res.outcome === 'legacy_unprotected') {
        setLegacyBlocked(res);
        setStep('legacy_blocked');
        return;
      }
      setPairResult(res);
      setStep('success');
      onPaired(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '配对失败，请重试');
      setStep('scan');
    } finally {
      setBusy(false);
    }
  }

  async function handleLegacyDoubleClickVerify() {
    if (!selected) return;
    setError(null);
    setStep('legacy_verifying');
    setBusy(true);
    try {
      const res = await pairBleCard(selected.address, selected.name, 'legacy_verify');
      if (res.outcome === 'paired') {
        setPairResult(res);
        setStep('success');
        onPaired(res);
      } else {
        setLegacyBlocked(res);
        setStep('legacy_blocked');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '物理验卡未通过，请重试');
      setStep('legacy_blocked');
    } finally {
      setBusy(false);
    }
  }

  function handleResetAndClose() {
    if (busy || provisioning) return;
    setStep('guide');
    setDevices([]);
    setSelected(null);
    setLegacyBlocked(null);
    setPairResult(null);
    setError(null);
    onClose();
  }

  function stepClass(target: 1 | 2 | 3): string {
    if (target === 1) return step === 'guide' ? 'is-active' : 'is-done';
    if (target === 2) {
      if (step === 'scan') return 'is-active';
      return step === 'guide' ? '' : 'is-done';
    }
    return step === 'confirm' || step === 'legacy_blocked' || step === 'legacy_verifying' || step === 'success'
      ? 'is-active'
      : '';
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="pair-modal-title">
      <div className="modal-card">
        <div className="modal-header">
          <div className="modal-title-group">
            <Bluetooth size={18} className="accent-icon" />
            <h2 id="pair-modal-title">安全配对我的录音卡</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭配对弹窗"
            onClick={handleResetAndClose}
            disabled={busy || provisioning}
          >
            <X size={18} />
          </button>
        </div>

        <div className="step-dots" aria-label="配对步骤">
          <span className={stepClass(1)}>1. 三击开启配对</span>
          <span className={stepClass(2)}>2. 选择设备</span>
          <span className={stepClass(3)}>3. 物理按键确认</span>
        </div>

        {error && (
          <div className="inline-alert inline-alert--error" role="alert">
            <span>{error}</span>
          </div>
        )}

        {step === 'guide' && (
          <div className="modal-body">
            <RecorderCardGraphic pulse="fast" />
            <ol className="pair-guide-list">
              <li>
                <strong>长按按键 1.5 秒</strong>开启录音卡（如已开机可跳过）
              </li>
              <li>
                <strong>快速连按三下按键</strong>，指示灯快闪进入 120 秒蓝牙配对模式
              </li>
              <li>
                电脑发起绑定后，<strong>短按一下卡片按键</strong>确认绑定
              </li>
            </ol>
            <div className="security-note">
              <ShieldCheck size={15} className="accent-icon" />
              <span>
                已开启严格安全校验：拒绝静默直连。未刷安全固件的旧卡将被拦截，如需测试现卡须通过物理双击验证持有人身份。
              </span>
            </div>

            {!env.ready ? (
              <div className="env-setup-box">
                <div className="env-setup-box__text">
                  <strong>首次使用需初始化本机蓝牙组件</strong>
                  <span>{env.detail}</span>
                </div>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void handleProvision()}
                  disabled={provisioning}
                >
                  {provisioning ? <Loader2 size={15} className="spin" /> : <Wrench size={15} />}
                  {provisioning ? '正在自动准备…' : '一键准备蓝牙组件'}
                </button>
              </div>
            ) : (
              <div className="modal-actions">
                <button type="button" className="btn btn--ghost" onClick={handleResetAndClose}>
                  稍后再说
                </button>
                <button type="button" className="btn btn--primary" onClick={() => void handleScan()}>
                  <BluetoothSearching size={15} />
                  扫描附近录音卡
                </button>
              </div>
            )}
          </div>
        )}

        {step === 'scan' && (
          <div className="modal-body">
            {busy ? (
              <div className="scan-loading">
                <Loader2 size={28} className="spin accent-icon" />
                <p>正在扫描附近蓝牙录音卡（约 5 秒）…</p>
                <span>请将录音卡靠近电脑，确认指示灯正在闪烁</span>
              </div>
            ) : devices.length === 0 ? (
              <div className="scan-empty">
                <BluetoothSearching size={28} />
                <p>未发现附近的录音卡</p>
                <span>请检查：1）电脑蓝牙已开启并授权 Floatboat；2）录音卡已开机且三击进入配对模式。</span>
                <div className="modal-actions">
                  <button type="button" className="btn btn--ghost" onClick={() => setStep('guide')}>
                    返回指引
                  </button>
                  <button type="button" className="btn btn--primary" onClick={() => void handleScan()}>
                    <RefreshCw size={14} />
                    重新扫描
                  </button>
                </div>
              </div>
            ) : (
              <>
                <p className="scan-caption">发现 {devices.length} 台录音卡，请选择要绑定的设备：</p>
                <ul className="device-scan-list">
                  {devices.map((item) => (
                    <li key={item.address} className="device-scan-item">
                      <div className="device-scan-item__meta">
                        <div className="device-scan-item__title">
                          <strong>{item.name}</strong>
                          {item.pairingModeHint && <span className="pill pill--accent">配对模式</span>}
                          {item.boundHint && (
                            <span className="pill pill--warn">
                              <Lock size={11} /> 已绑定
                            </span>
                          )}
                        </div>
                        <span className="device-scan-item__sub">
                          {item.serialHint ? `序列号 ${item.serialHint}` : item.address}
                          {item.rssi !== null ? ` · 信号 ${item.rssi} dBm` : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        onClick={() => void handlePair(item)}
                      >
                        <Signal size={14} />
                        配对
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="modal-actions">
                  <button type="button" className="btn btn--ghost" onClick={() => void handleScan()}>
                    <RefreshCw size={14} />
                    重新扫描
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {step === 'confirm' && (
          <div className="modal-body modal-body--center">
            <RecorderCardGraphic pulse="confirm" />
            <h3>请在录音卡上短按一下按键确认绑定</h3>
            <p className="pair-hint">
              已向 <strong>{selected?.name ?? '录音卡'}</strong> 发送加密绑定请求。请在 30 秒内<strong>短按一下卡片按键</strong>完成硬件锁门绑定。
            </p>
            <div className="inline-loading">
              <Loader2 size={16} className="spin" />
              <span>等待卡片物理按键确认…</span>
            </div>
          </div>
        )}

        {step === 'legacy_blocked' && legacyBlocked && (
          <div className="modal-body">
            <div className="security-alert-card">
              <div className="security-alert-card__title">
                <ShieldAlert size={18} className="warn-icon" />
                <strong>已拦截：该录音卡为出厂旧固件，未启用硬件门禁</strong>
              </div>
              <p>
                检测到 <strong>{legacyBlocked.name}</strong>（序列号 {legacyBlocked.serial}，固件 V{legacyBlocked.firmware ?? '1.0.9'}）尚未刷入安全配对固件。出厂固件在开机时允许任意第三方 BLE 工具直连读取录音，存在数据泄露风险。
              </p>
              <p className="security-alert-card__sub">
                <strong>推荐做法</strong>：使用工作目录中已生成的 <code>firmware_secure_pairing</code> 固件补丁烧录 PY32 与 AI7194T 后，即可启用真正的硬件锁门与防盗清空保护。
              </p>
            </div>
            <div className="modal-actions modal-actions--stack">
              <button type="button" className="btn btn--primary" onClick={() => void handleLegacyDoubleClickVerify()}>
                <ShieldCheck size={15} />
                过渡使用：物理双击录音卡验证持有权后绑定
              </button>
              <button type="button" className="btn btn--ghost" onClick={() => setStep('scan')}>
                取消并返回设备列表
              </button>
            </div>
          </div>
        )}

        {step === 'legacy_verifying' && (
          <div className="modal-body modal-body--center">
            <RecorderCardGraphic pulse="warn" />
            <h3>请快速双击一下录音卡按键</h3>
            <p className="pair-hint">
              正在验证录音卡在你手中（35 秒内）。收到你的真实双击操作后，工作台会自动停止并清除 1 秒测试录音，随即完成本机绑定。
            </p>
            <div className="inline-loading">
              <Loader2 size={16} className="spin" />
              <span>正在监听录音卡物理按键事件…</span>
            </div>
          </div>
        )}

        {step === 'success' && pairResult && (
          <div className="modal-body modal-body--center">
            <RecorderCardGraphic pulse="solid" />
            <div className="success-headline">
              <CheckCircle2 size={22} className="success-icon" />
              <h3>配对成功，正在自动同步录音</h3>
            </div>
            <p className="pair-hint">{pairResult.message}</p>
            <div className="paired-summary-grid">
              <div>
                <span>设备序列号</span>
                <strong>{(pairResult.device as PairedDevice).serial}</strong>
              </div>
              <div>
                <span>当前电量</span>
                <strong>{pairResult.device.batteryPct !== null ? `${pairResult.device.batteryPct}%` : '—'}</strong>
              </div>
              <div>
                <span>剩余空间</span>
                <strong>{pairResult.device.freeSpacePct !== null ? `${pairResult.device.freeSpacePct}%` : '—'}</strong>
              </div>
              <div>
                <span>安全状态</span>
                <strong>{pairingModeText(pairResult.pairingMode)}</strong>
              </div>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn--primary" onClick={handleResetAndClose}>
                <Sparkles size={15} />
                回到工作台查看
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
