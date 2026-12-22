// ABOUTME: 录音卡 BLE + Wi-Fi 热点 FTP 双通道桥接层：严格 0x9B 硬件门禁配对、现卡物理双击验卡与智能高速导出。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BleEnvStatus, PairRequestMode, PairingMode, ScannedDevice, SyncPhase } from '../contracts/app';
import type { KnownDeviceFile } from './db';
import { BLE_RECONNECT } from './ble-reconnect.ts';

const VENV_DIR = path.join(os.homedir(), '.floatboat', 'recorder-ble-venv');

function venvPythonPath(): string {
  return process.platform === 'win32'
    ? path.join(VENV_DIR, 'Scripts', 'python.exe')
    : path.join(VENV_DIR, 'bin', 'python');
}

function resourceRoots(): string[] {
  const roots: string[] = [];
  let current = path.dirname(process.execPath);
  roots.push(path.resolve(current, '..'), path.join(current, 'resources'));
  while (path.dirname(current) !== current) {
    if (path.basename(current) === 'Contents') roots.unshift(path.join(current, 'Resources'));
    if (path.basename(current).toLowerCase() === 'resources') roots.unshift(current);
    current = path.dirname(current);
  }
  if (process.platform === 'darwin') {
    roots.push('/Applications/Floatboat.app/Contents/Resources');
  }
  return [...new Set(roots)];
}

function findBinary(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function findUv(): string | null {
  const rel = process.platform === 'win32' ? ['uv/uv.exe'] : ['uv/uv', 'uv/bin/uv'];
  const candidates = [
    ...resourceRoots().flatMap((r) => rel.map((p) => path.join(r, p))),
    path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv'),
    '/opt/homebrew/bin/uv',
    '/usr/local/bin/uv',
  ];
  return findBinary(candidates);
}

function findBasePython(): string | null {
  const rel = process.platform === 'win32'
    ? ['python/python/python.exe']
    : ['python/python/bin/python3', 'python/bin/python3'];
  const candidates = [
    ...resourceRoots().flatMap((r) => rel.map((p) => path.join(r, p))),
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ];
  return findBinary(candidates);
}

function runExec(
  command: string,
  args: string[],
  timeoutMs: number,
  onLine?: (line: string) => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`操作超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (onLine) {
        lineBuf += text;
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() ?? '';
        for (const line of parts) {
          if (line.trim()) onLine(line.trim());
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onLine && lineBuf.trim()) onLine(lineBuf.trim());
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function checkBleEnv(): Promise<BleEnvStatus> {
  const uv = findUv();
  const vpy = venvPythonPath();
  const pythonPath = existsSync(vpy) ? vpy : findBasePython();
  if (!pythonPath) {
    return {
      ready: false,
      pythonPath: null,
      uvAvailable: uv !== null,
      bleakInstalled: false,
      memotalkInstalled: false,
      detail: '未检测到 Python 运行环境',
    };
  }
  try {
    const res = await runExec(
      pythonPath,
      [
        '-c',
        'import importlib.util, json; print(json.dumps({"bleak": bool(importlib.util.find_spec("bleak")), "memotalk": bool(importlib.util.find_spec("memotalk"))}))',
      ],
      10_000,
    );
    const parsed = JSON.parse(res.stdout.trim()) as { bleak?: boolean; memotalk?: boolean };
    const bleakInstalled = Boolean(parsed.bleak);
    const memotalkInstalled = Boolean(parsed.memotalk);
    const ready = bleakInstalled && memotalkInstalled;
    return {
      ready,
      pythonPath,
      uvAvailable: uv !== null,
      bleakInstalled,
      memotalkInstalled,
      detail: ready ? '蓝牙驱动已就绪' : '需要初始化蓝牙通信组件（bleak / memotalk-sdk）',
    };
  } catch {
    return {
      ready: false,
      pythonPath,
      uvAvailable: uv !== null,
      bleakInstalled: false,
      memotalkInstalled: false,
      detail: '蓝牙驱动自检失败，请点击一键准备',
    };
  }
}

let provisioning: Promise<BleEnvStatus> | null = null;

export async function provisionBleEnv(): Promise<BleEnvStatus> {
  if (provisioning) return provisioning;
  provisioning = (async () => {
    const uv = findUv();
    const basePy = findBasePython();
    if (!uv || !basePy) {
      throw new Error('未找到内置 uv 或 Python，无法自动准备蓝牙组件');
    }
    const vpy = venvPythonPath();
    if (!existsSync(vpy)) {
      const mk = await runExec(uv, ['venv', '--python', basePy, VENV_DIR], 60_000);
      if (mk.code !== 0) {
        throw new Error(`创建独立环境失败：${mk.stderr.trim() || mk.stdout.trim()}`);
      }
    }
    const inst = await runExec(uv, ['pip', 'install', '--python', vpy, 'bleak', 'memotalk-sdk'], 120_000);
    if (inst.code !== 0) {
      throw new Error(`安装蓝牙组件失败：${inst.stderr.trim() || inst.stdout.trim()}`);
    }
    return checkBleEnv();
  })().finally(() => {
    provisioning = null;
  });
  return provisioning;
}

export const BLE_BRIDGE_SCRIPT = String.raw`
import argparse
import asyncio
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

SMALL_FILE_LIMIT = 200 * 1024
SMALL_BATCH_LIMIT = 300 * 1024

def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)

def emit_progress(
    phase,
    message,
    *,
    transport=None,
    total_on_device=0,
    total_new=0,
    downloaded_count=0,
    skipped_count=0,
    current_file=None,
    bytes_done=0,
    bytes_total=0,
    wifi_ssid=None,
):
    emit({
        "type": "progress",
        "phase": phase,
        "transport": transport,
        "message": message,
        "totalOnDevice": total_on_device,
        "totalNew": total_new,
        "downloadedCount": downloaded_count,
        "skippedCount": skipped_count,
        "currentFile": current_file,
        "bytesDone": bytes_done,
        "bytesTotal": bytes_total,
        "wifiSsid": wifi_ssid,
    })

def parse_adv_hints(adv):
    if adv is None:
        return None, False, False
    mdata = getattr(adv, "manufacturer_data", None) or {}
    for company_id, raw in mdata.items():
        blob = bytes([company_id & 0xFF, (company_id >> 8) & 0xFF]) + bytes(raw)
        idx = blob.find(b"iWu6Cech")
        if idx >= 0:
            tail = blob[idx + 8:]
            sn = "".join(chr(b) for b in tail[:16] if 32 <= b <= 126).strip()
            pair_flag = len(tail) > 16 and tail[16] == 1
            bound_flag = len(tail) > 17 and tail[17] == 1
            return (sn or None), pair_flag, bound_flag
    return None, False, False

NETWORKSETUP = "/usr/sbin/networksetup"
IPCONFIG = "/usr/sbin/ipconfig"

def detect_wifi_interface():
    if sys.platform != "darwin":
        return "en0"
    try:
        out = subprocess.run(
            [NETWORKSETUP, "-listallhardwareports"],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout
        lines = out.splitlines()
        for idx, line in enumerate(lines):
            if "Wi-Fi" in line or "AirPort" in line:
                for sub in lines[idx + 1 : idx + 4]:
                    if sub.strip().startswith("Device:"):
                        dev = sub.split(":", 1)[1].strip()
                        if dev:
                            return dev
    except Exception:
        pass
    return "en0"

def is_recorder_ssid(ssid):
    low = (ssid or "").strip().lower()
    return any(low.startswith(prefix) for prefix in ("lxw_", "memotalk", "ai_pen", "ai-pen", "aipen"))

def get_iface_ip(iface):
    if sys.platform != "darwin":
        return ""
    try:
        return subprocess.run(
            [IPCONFIG, "getifaddr", iface],
            capture_output=True,
            text=True,
            timeout=4,
        ).stdout.strip()
    except Exception:
        return ""

def snapshot_current_wifi(iface):
    if sys.platform != "darwin":
        return None
    try:
        out = subprocess.run(
            [NETWORKSETUP, "-getairportnetwork", iface],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
        if "Current Wi-Fi Network:" in out:
            ssid = out.split("Current Wi-Fi Network:", 1)[1].strip()
            if ssid and not is_recorder_ssid(ssid):
                return ssid
    except Exception:
        pass
    try:
        out = subprocess.run(
            [NETWORKSETUP, "-listpreferredwirelessnetworks", iface],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout
        for line in out.splitlines()[1:]:
            ssid = line.strip()
            if ssid and not is_recorder_ssid(ssid):
                return ssid
    except Exception:
        pass
    return None

def join_hotspot_macos(iface, ssid, password, ftp_host, wait_sec=22.0):
    if sys.platform != "darwin":
        raise RuntimeError(f"当前系统暂不支持自动切换 Wi-Fi，请手动连接热点 {ssid} 后重试")
    parts = (ftp_host or "").split(".")
    subnet_prefix = ".".join(parts[:3]) + "." if len(parts) == 4 else ""

    def attempt_join():
        subprocess.run(
            [NETWORKSETUP, "-setairportnetwork", iface, ssid, password],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )

    attempt_join()
    deadline = time.time() + wait_sec
    retried = False
    while time.time() < deadline:
        ip = get_iface_ip(iface)
        if ip and (not subnet_prefix or ip.startswith(subnet_prefix)):
            return ip
        if not retried and (deadline - time.time()) < (wait_sec * 0.55):
            retried = True
            attempt_join()
        time.sleep(1.0)
    raise RuntimeError(f"未能自动加入录音卡热点 {ssid}（请检查 macOS Wi-Fi 已开启且无系统弹窗拦截）")

def internet_probe(timeout=1.5):
    for host, port in (("223.5.5.5", 53), ("114.114.114.114", 53), ("8.8.8.8", 53)):
        try:
            with socket.create_connection((host, port), timeout=timeout):
                return True
        except OSError:
            continue
    return False

def restore_wifi_macos(iface, hotspot_ssid, prev_ssid, ftp_host, wait_sec=20.0):
    if sys.platform != "darwin":
        return False
    parts = (ftp_host or "").split(".")
    subnet_prefix = ".".join(parts[:3]) + "." if len(parts) == 4 else ""

    if hotspot_ssid:
        subprocess.run(
            [NETWORKSETUP, "-removepreferredwirelessnetwork", iface, hotspot_ssid],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    if prev_ssid:
        subprocess.run(
            [NETWORKSETUP, "-setairportnetwork", iface, prev_ssid],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )

    deadline = time.time() + wait_sec
    while time.time() < deadline:
        ip = get_iface_ip(iface)
        left_hotspot = bool(ip) and (not subnet_prefix or not ip.startswith(subnet_prefix))
        if left_hotspot and internet_probe(timeout=1.2):
            return True
        time.sleep(1.0)
    return bool(get_iface_ip(iface))

async def do_scan(timeout):
    from bleak import BleakScanner
    from memotalk.constants import NAME_HINTS

    discovered = await BleakScanner.discover(timeout=timeout, return_adv=True)
    items = []
    for _addr, pair in (discovered or {}).items():
        dev, adv = pair if isinstance(pair, tuple) else (pair, None)
        name = getattr(dev, "name", None) or getattr(adv, "local_name", None) or ""
        uuids = [str(u).lower() for u in (getattr(adv, "service_uuids", None) or [])]
        name_ok = any(h in name.lower() for h in NAME_HINTS)
        uuid_ok = any(u.startswith("0000fff0") or u.startswith("fff0") or u.startswith("0000ffe0") or u.startswith("ffe0") for u in uuids)
        if not (name_ok or uuid_ok):
            continue
        sn_hint, pair_hint, bound_hint = parse_adv_hints(adv)
        rssi = getattr(adv, "rssi", None)
        if rssi is None:
            rssi = getattr(dev, "rssi", None)
        items.append({
            "address": str(dev.address),
            "name": name or "AI PEN 录音卡",
            "rssi": int(rssi) if isinstance(rssi, (int, float)) else None,
            "serialHint": sn_hint,
            "pairingModeHint": bool(pair_hint),
            "boundHint": bool(bound_hint),
            "serviceUuids": uuids,
        })
    items.sort(key=lambda x: (0 if x["pairingModeHint"] else 1, -(x["rssi"] if x["rssi"] is not None else -120)))
    emit({"type": "result", "devices": items})

def device_snapshot(info, address, name):
    return {
        "serial": info.identity.serial,
        "bleAddress": address,
        "name": name or "AI PEN 录音卡",
        "mac": info.record.mac,
        "firmware": info.firmware.version,
        "batteryPct": int(info.battery.percent),
        "freeSpacePct": int(info.free_space.percent),
        "storageFormat": info.identity.format_name,
        "recordingState": info.record.state.name,
    }

async def verify_legacy_double_click(dev, wait_sec=35.0):
    from memotalk.constants import RecordStateCode
    from memotalk.errors import MemoTalkError

    before_names = set()
    try:
        before_names = {e.name for e in await dev.files.list()}
    except MemoTalkError:
        pass

    emit({"type": "status", "stage": "legacy_wait_double_click", "message": "请快速双击一下录音卡按键验证持有人身份（35 秒内）…"})
    pressed = False
    started_recording = False

    async def wait_event():
        nonlocal pressed, started_recording
        async for st in dev.stream.states():
            pressed = True
            if st.state == RecordStateCode.RECORDING:
                started_recording = True
            return

    try:
        await asyncio.wait_for(wait_event(), timeout=wait_sec)
    except asyncio.TimeoutError:
        return False

    if not pressed:
        return False

    if started_recording:
        try:
            await asyncio.sleep(0.35)
            await dev.record.stop()
            await asyncio.sleep(0.7)
            after_entries = await dev.files.list()
            for entry in after_entries:
                if entry.name not in before_names and int(entry.duration_sec) <= 5:
                    try:
                        await dev.files.delete(entry.name)
                    except MemoTalkError:
                        pass
        except MemoTalkError:
            pass
    return True

async def do_pair(address, name, host_token_hex, pair_mode):
    from memotalk import MemoTalkClient
    from memotalk.codec import build_frame
    from memotalk.errors import MemoTalkError, MemoTalkTimeout

    token_bytes = bytes.fromhex(host_token_hex)[:16].ljust(16, b"\x00")
    async with MemoTalkClient(address=address, scan_timeout=5.0, connect_timeout=15.0) as dev:
        info = await dev.info()
        snap = device_snapshot(info, address, name)

        hw_security_supported = False
        hw_bound = False
        hw_pair_window = False
        try:
            probe_frame = build_frame(0x9B, bytes([0x04]))
            probe_reply = await dev.raw.request(probe_frame, code=0x9B, timeout=2.5)
            probe_payload = probe_reply[3:-2] if len(probe_reply) >= 5 else b""
            if len(probe_payload) >= 4 and probe_payload[0] == 0x04:
                hw_security_supported = True
                hw_bound = probe_payload[1] == 1
                hw_pair_window = probe_payload[2] == 1
        except (MemoTalkTimeout, MemoTalkError):
            hw_security_supported = False

        if hw_security_supported:
            if hw_bound:
                emit({"type": "error", "code": "ALREADY_BOUND", "message": "该录音卡已绑定其他电脑并启用防盗锁。如需强行换绑，请先在卡片上快速五击按键清空旧录音并重置配对。"})
                return 1
            if not hw_pair_window:
                emit({"type": "error", "code": "NOT_IN_PAIR_MODE", "message": "录音卡尚未进入配对模式。请先快速连按三下录音卡按键（指示灯快闪）后再点配对。"})
                return 1

            emit({"type": "status", "stage": "waiting_button", "message": "卡片指示灯正在快闪，请短按一下录音卡按键确认绑定（30 秒内）…"})
            try:
                bind_frame = build_frame(0x9B, bytes([0x01]) + token_bytes)
                reply = await dev.raw.request(bind_frame, code=0x9B, timeout=35.0)
                payload = reply[3:-2] if len(reply) >= 5 else b""
                code = payload[1] if len(payload) >= 2 and payload[0] == 0x01 else 0x00
                if code == 0x01:
                    emit({"type": "result", "outcome": "paired", "pairingMode": "button_confirmed", "device": snap})
                    return 0
                if code == 0x04:
                    emit({"type": "error", "code": "ALREADY_BOUND", "message": "该录音卡已绑定其他电脑。如需强制换绑，请先五击卡片按键清空旧录音并重置。"})
                    return 1
                if code == 0x03:
                    emit({"type": "error", "code": "NOT_IN_PAIR_MODE", "message": "录音卡配对窗口已关闭，请重新三击卡片按键后重试。"})
                    return 1
                if code == 0x02:
                    emit({"type": "error", "code": "CONFIRM_TIMEOUT", "message": "等待卡片按键确认超时，请重新点击配对并短按卡片按键。"})
                    return 1
                emit({"type": "error", "code": "REJECTED", "message": "录音卡拒绝了本次绑定请求。"})
                return 1
            except MemoTalkTimeout:
                emit({"type": "error", "code": "CONFIRM_TIMEOUT", "message": "等待卡片按键确认超时，请重试。"})
                return 1

        if pair_mode == "strict":
            emit({
                "type": "result",
                "outcome": "legacy_unprotected",
                "device": snap,
                "message": f"检测到出厂固件 V{snap['firmware'] or '1.0.9'} 未启用硬件门禁：他人使用任意蓝牙工具均可直连卡片。建议刷入安全配对固件，或通过物理双击录音卡验证持有权后以过渡模式绑定。",
            })
            return 0

        verified = await verify_legacy_double_click(dev, wait_sec=35.0)
        if not verified:
            emit({"type": "error", "code": "DOUBLE_CLICK_TIMEOUT", "message": "未在 35 秒内检测到录音卡物理双击操作，已中止绑定。请手持录音卡重试。"})
            return 1

        emit({"type": "result", "outcome": "paired", "pairingMode": "legacy_verified", "device": snap})
        return 0

async def do_unbind(address, prefer, host_token_hex):
    from memotalk import MemoTalkClient
    from memotalk.codec import build_frame
    from memotalk.errors import MemoTalkError

    kwargs = {"scan_timeout": 4.0, "connect_timeout": 8.0}
    if address:
        kwargs["address"] = address
    elif prefer:
        kwargs["prefer"] = prefer

    token_bytes = bytes.fromhex(host_token_hex)[:16].ljust(16, b"\x00")
    try:
        async with MemoTalkClient(**kwargs) as dev:
            await dev.raw.request(build_frame(0x9B, bytes([0x02]) + token_bytes), code=0x9B, timeout=3.0)
            await dev.raw.request(build_frame(0x9B, bytes([0x03])), code=0x9B, timeout=3.0)
        emit({"type": "result", "hardwareCleared": True})
    except MemoTalkError:
        emit({"type": "result", "hardwareCleared": False})
    return 0

async def download_over_ble(dev, to_download, out_dir, snap, total_on_device, skipped):
    downloaded = []
    total_new = len(to_download)
    for idx, entry in enumerate(to_download, 1):
        emit_progress(
            "downloading",
            f"蓝牙拉取 {idx}/{total_new}：{entry.name}",
            transport="ble",
            total_on_device=total_on_device,
            total_new=total_new,
            downloaded_count=idx - 1,
            skipped_count=skipped,
            current_file=entry.name,
            bytes_done=0,
            bytes_total=int(entry.size),
        )
        saved_path = await dev.files.download(entry.name, out_dir, overwrite=True)
        item = {
            "filename": entry.name,
            "localPath": str(saved_path),
            "sizeBytes": int(entry.size),
            "durationSec": int(entry.duration_sec),
            "timestamp": int(entry.timestamp),
            "format": entry.format_name.lower(),
        }
        downloaded.append(item)
        emit({
            "type": "file_downloaded",
            "device": snap,
            "file": item,
            "deferPipeline": False,
            "index": idx,
            "totalNew": total_new,
            "totalOnDevice": total_on_device,
            "skippedCount": skipped,
        })
    return downloaded

def ftp_download_one(ftp, filename, out_dir, expected_size, on_chunk):
    dest = Path(out_dir) / filename
    part = Path(out_dir) / f".{filename}.part"
    done = 0
    last_emit = 0.0

    def handle_chunk(data):
        nonlocal done, last_emit
        fh.write(data)
        done += len(data)
        now = time.time()
        if now - last_emit >= 0.35 or done >= expected_size:
            last_emit = now
            on_chunk(done)

    with open(part, "wb") as fh:
        ftp.retrbinary(f"RETR {filename}", handle_chunk, blocksize=32768)
    part.replace(dest)
    return dest

async def download_over_wifi_ftp(dev, to_download, out_dir, snap, total_on_device, skipped):
    total_new = len(to_download)
    iface = detect_wifi_interface()
    prev_ssid = snapshot_current_wifi(iface)
    hotspot_ssid = None
    ftp_host = ""
    switched_wifi = False
    downloaded = []

    emit_progress(
        "wifi_enabling",
        f"发现 {total_new} 条待导出录音，正在通过蓝牙开启录音卡 Wi-Fi 热点…",
        transport="wifi",
        total_on_device=total_on_device,
        total_new=total_new,
        skipped_count=skipped,
    )

    try:
        async with dev.wifi.session(ready_delay=3.0, timeout=25.0, close_timeout=20.0) as net:
            hotspot_ssid = net.ssid
            ftp_cfg = net.ftp_config
            if not ftp_cfg.ready:
                for _ in range(8):
                    await asyncio.sleep(1.0)
                    ftp_cfg = await dev.wifi.ftp()
                    if ftp_cfg.ready:
                        net.ftp_config = ftp_cfg
                        break
            ftp_host = net.ftp_config.host
            emit_progress(
                "wifi_joining",
                f"正在自动连接卡片热点 {hotspot_ssid}（导出期间短暂离线，完成后自动切回 {prev_ssid or '原网络'}）…",
                transport="wifi",
                total_on_device=total_on_device,
                total_new=total_new,
                skipped_count=skipped,
                wifi_ssid=hotspot_ssid,
            )
            switched_wifi = True
            await asyncio.to_thread(join_hotspot_macos, iface, net.ssid, net.password, ftp_host, 25.0)

            ftp = None
            last_ftp_err = None
            for _ in range(3):
                try:
                    ftp = await asyncio.to_thread(net.open_ftp, 12.0)
                    break
                except Exception as exc:
                    last_ftp_err = exc
                    await asyncio.sleep(1.2)
            if ftp is None:
                raise RuntimeError(f"连接录音卡 FTP 服务失败（{ftp_host}）：{last_ftp_err}")

            try:
                for idx, entry in enumerate(to_download, 1):
                    size_bytes = max(1, int(entry.size))
                    emit_progress(
                        "downloading",
                        f"Wi-Fi 高速拉取 {idx}/{total_new}：{entry.name}",
                        transport="wifi",
                        total_on_device=total_on_device,
                        total_new=total_new,
                        downloaded_count=idx - 1,
                        skipped_count=skipped,
                        current_file=entry.name,
                        bytes_done=0,
                        bytes_total=size_bytes,
                        wifi_ssid=hotspot_ssid,
                    )

                    def report_bytes(done_bytes, i=idx, e=entry, sz=size_bytes):
                        emit_progress(
                            "downloading",
                            f"Wi-Fi 高速拉取 {i}/{total_new}：{e.name}（{done_bytes / 1048576:.2f} / {sz / 1048576:.2f} MB）",
                            transport="wifi",
                            total_on_device=total_on_device,
                            total_new=total_new,
                            downloaded_count=i - 1,
                            skipped_count=skipped,
                            current_file=e.name,
                            bytes_done=done_bytes,
                            bytes_total=sz,
                            wifi_ssid=hotspot_ssid,
                        )

                    saved_path = await asyncio.to_thread(
                        ftp_download_one, ftp, entry.name, out_dir, size_bytes, report_bytes
                    )
                    actual_size = saved_path.stat().st_size
                    item = {
                        "filename": entry.name,
                        "localPath": str(saved_path),
                        "sizeBytes": int(entry.size) if int(entry.size) > 0 else int(actual_size),
                        "durationSec": int(entry.duration_sec),
                        "timestamp": int(entry.timestamp),
                        "format": entry.format_name.lower(),
                    }
                    downloaded.append(item)
                    # Wi-Fi 热点期间暂不触发云端转写（deferPipeline=True），等切回外网后再统一转写！
                    emit({
                        "type": "file_downloaded",
                        "device": snap,
                        "file": item,
                        "deferPipeline": True,
                        "index": idx,
                        "totalNew": total_new,
                        "totalOnDevice": total_on_device,
                        "skippedCount": skipped,
                    })
            finally:
                try:
                    await asyncio.to_thread(ftp.quit)
                except Exception:
                    try:
                        ftp.close()
                    except Exception:
                        pass
    finally:
        if switched_wifi:
            emit_progress(
                "wifi_restoring",
                f"已关闭卡片热点，正在自动恢复原 Wi-Fi（{prev_ssid or '默认网络'}）…",
                transport="wifi",
                total_on_device=total_on_device,
                total_new=total_new,
                downloaded_count=len(downloaded),
                skipped_count=skipped,
                wifi_ssid=prev_ssid,
            )
            await asyncio.to_thread(restore_wifi_macos, iface, hotspot_ssid, prev_ssid, ftp_host, 20.0)

    return downloaded, prev_ssid

${BLE_RECONNECT}

async def do_sync(address, prefer, host_token_hex, pairing_mode, transport_mode, out_dir, known_json, serial, mac, confirmed):
    from memotalk.codec import build_frame
    from memotalk.errors import MemoTalkError

    known_list = json.loads(known_json) if known_json else []
    known_set = {(item["filename"], int(item["sizeBytes"])) for item in known_list if item.get("filename")}
    known_names = {item["filename"] for item in known_list if item.get("filename")}

    Path(out_dir).mkdir(parents=True, exist_ok=True)
    async with open_bound_card(address, prefer, serial, mac, confirmed) as (dev, info, resolved_address):
        snap = device_snapshot(info, resolved_address, prefer or "AI PEN 录音卡")

        if pairing_mode == "button_confirmed":
            if not host_token_hex:
                raise SyncConnectionError('缺少原配对信息，已停止同步。请检查配对设置。')
            token_bytes = bytes.fromhex(host_token_hex)[:16].ljust(16, b"\x00")
            try:
                auth_frame = build_frame(0x9B, bytes([0x02]) + token_bytes)
                reply = await dev.raw.request(auth_frame, code=0x9B, timeout=3.5)
                payload = reply[3:-2] if len(reply) >= 5 else b""
                if payload[:2] != bytes([0x02, 0x01]):
                    raise SyncConnectionError('录音卡未通过原配对验证，已停止同步。请检查配对状态。')
            except MemoTalkError as exc:
                raise SyncConnectionError('未收到录音卡的配对验证结果，已停止同步。请靠近电脑后重试。') from exc

        emit_progress("listing", "正在读取录音卡文件清单…")
        entries = await dev.files.list()
        total_on_device = len(entries)
        to_download = []
        skipped = 0
        for entry in entries:
            key = (entry.name, int(entry.size))
            if key in known_set or (int(entry.size) <= 0) or (entry.name in known_names and int(entry.size) == 0):
                skipped += 1
            else:
                to_download.append(entry)

        # 按最新录制时间倒序优先拉取（最新会议优先落盘并优先转写总结）
        to_download.sort(key=lambda e: (int(getattr(e, "timestamp", 0) or 0), e.name), reverse=True)

        if not to_download:
            emit({
                "type": "result",
                "transport": "ble",
                "device": snap,
                "totalOnDevice": total_on_device,
                "totalNew": 0,
                "skippedCount": skipped,
                "largeFilesPending": 0,
                "restoredWifi": None,
                "downloaded": [],
            })
            return 0

        if transport_mode == "ble_small_only":
            small = [e for e in to_download if int(e.size) <= SMALL_FILE_LIMIT][:3]
            large_pending = len(to_download) - len(small)
            downloaded = await download_over_ble(dev, small, out_dir, snap, total_on_device, skipped) if small else []
            emit({
                "type": "result",
                "transport": "ble",
                "device": snap,
                "totalOnDevice": total_on_device,
                "totalNew": len(small),
                "skippedCount": skipped,
                "largeFilesPending": large_pending,
                "restoredWifi": None,
                "downloaded": downloaded,
            })
            return 0

        total_bytes = sum(int(e.size) for e in to_download)
        max_file_bytes = max(int(e.size) for e in to_download)
        use_wifi = (
            transport_mode == "wifi"
            or (
                transport_mode == "auto"
                and (len(to_download) > 3 or total_bytes > SMALL_BATCH_LIMIT or max_file_bytes > SMALL_FILE_LIMIT)
            )
        )

        restored_wifi = None
        actual_transport = "wifi" if use_wifi else "ble"
        if use_wifi:
            downloaded, restored_wifi = await download_over_wifi_ftp(
                dev, to_download, out_dir, snap, total_on_device, skipped
            )
        else:
            downloaded = await download_over_ble(dev, to_download, out_dir, snap, total_on_device, skipped)

        emit({
            "type": "result",
            "transport": actual_transport,
            "device": snap,
            "totalOnDevice": total_on_device,
            "totalNew": len(to_download),
            "skippedCount": skipped,
            "largeFilesPending": 0,
            "restoredWifi": restored_wifi,
            "downloaded": downloaded,
        })
    return 0

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--action", choices=["scan", "pair", "sync", "unbind"], required=True)
    parser.add_argument("--timeout", type=float, default=5.0)
    parser.add_argument("--address", default="")
    parser.add_argument("--name", default="AI PEN 录音卡")
    parser.add_argument("--prefer", default="")
    parser.add_argument("--serial", default="")
    parser.add_argument("--mac", default="")
    parser.add_argument("--confirmed", default="")
    parser.add_argument("--host-token", default="")
    parser.add_argument("--pairing-mode", default="legacy_compat")
    parser.add_argument("--pair-mode", default="strict")
    parser.add_argument("--transport", default="auto")
    parser.add_argument("--out-dir", default="")
    parser.add_argument("--known-json", default="[]")
    args = parser.parse_args()
    try:
        if args.action == "scan":
            return asyncio.run(do_scan(args.timeout))
        if args.action == "pair":
            return asyncio.run(do_pair(args.address, args.name, args.host_token, args.pair_mode))
        if args.action == "unbind":
            return asyncio.run(do_unbind(args.address, args.prefer, args.host_token))
        return asyncio.run(
            do_sync(
                args.address,
                args.prefer,
                args.host_token,
                args.pairing_mode,
                args.transport,
                args.out_dir,
                args.known_json,
                args.serial,
                args.mac,
                args.confirmed,
            )
        )
    except SyncConnectionError as exc:
        emit({"type": "error", "message": str(exc), "candidate": exc.candidate})
        return 1
    except Exception as exc:
        emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
        return 1

if __name__ == "__main__":
    sys.exit(main())
`;

let bleBusy = false;

export function isBleBusy(): boolean {
  return bleBusy;
}

async function ensureReadyPython(): Promise<string> {
  const env = await checkBleEnv();
  if (env.ready && env.pythonPath) return env.pythonPath;
  throw new Error('蓝牙通信环境尚未就绪，请点击「一键准备蓝牙环境」后重试');
}

function parseLastJsonEvent(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-json lines
    }
  }
  return null;
}

export interface DeviceTelemetrySnapshot {
  serial: string;
  bleAddress: string;
  name: string;
  mac: string | null;
  firmware: string | null;
  batteryPct: number | null;
  freeSpacePct: number | null;
  storageFormat: string | null;
  recordingState: string | null;
}

function asSnapshot(raw: unknown): DeviceTelemetrySnapshot {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const serial = typeof r.serial === 'string' && r.serial.trim() ? r.serial.trim() : 'MemoTalk-S1';
  return {
    serial,
    bleAddress: typeof r.bleAddress === 'string' ? r.bleAddress : '',
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : 'AI PEN 录音卡',
    mac: typeof r.mac === 'string' && r.mac.trim() ? r.mac.trim() : null,
    firmware: typeof r.firmware === 'string' && r.firmware.trim() ? r.firmware.trim() : null,
    batteryPct: typeof r.batteryPct === 'number' ? r.batteryPct : null,
    freeSpacePct: typeof r.freeSpacePct === 'number' ? r.freeSpacePct : null,
    storageFormat: typeof r.storageFormat === 'string' ? r.storageFormat : null,
    recordingState: typeof r.recordingState === 'string' ? r.recordingState : null,
  };
}

export async function scanNearbyCards(timeoutSec = 5): Promise<ScannedDevice[]> {
  if (bleBusy) throw new Error('蓝牙正在执行其他操作，请稍候再试');
  bleBusy = true;
  try {
    const python = await ensureReadyPython();
    const res = await runExec(python, ['-c', BLE_BRIDGE_SCRIPT, '--action', 'scan', '--timeout', String(timeoutSec)], 25_000);
    const evt = parseLastJsonEvent(res.stdout);
    if (res.code !== 0 || !evt || evt.type === 'error') {
      const msg = typeof evt?.message === 'string' ? evt.message : (res.stderr.trim() || '蓝牙扫描失败，请确认电脑蓝牙已开启并授权');
      throw new Error(msg);
    }
    const rawDevices = Array.isArray(evt.devices) ? evt.devices : [];
    return rawDevices
      .map((item) => {
        const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return {
          address: typeof r.address === 'string' ? r.address : '',
          name: typeof r.name === 'string' && r.name ? r.name : 'AI PEN 录音卡',
          rssi: typeof r.rssi === 'number' ? r.rssi : null,
          serialHint: typeof r.serialHint === 'string' ? r.serialHint : null,
          pairingModeHint: Boolean(r.pairingModeHint),
          boundHint: Boolean(r.boundHint),
          serviceUuids: Array.isArray(r.serviceUuids) ? r.serviceUuids.filter((u): u is string => typeof u === 'string') : [],
        };
      })
      .filter((d) => d.address.length > 0);
  } finally {
    bleBusy = false;
  }
}

export type BlePairOutcome =
  | { outcome: 'paired'; pairingMode: PairingMode; device: DeviceTelemetrySnapshot }
  | { outcome: 'legacy_unprotected'; device: DeviceTelemetrySnapshot; message: string };

export async function pairCardViaBle(input: {
  address: string;
  name: string;
  hostToken: string;
  pairMode: PairRequestMode;
}): Promise<BlePairOutcome> {
  if (bleBusy) throw new Error('蓝牙正在执行其他操作，请稍候再试');
  bleBusy = true;
  try {
    const python = await ensureReadyPython();
    const res = await runExec(
      python,
      [
        '-c',
        BLE_BRIDGE_SCRIPT,
        '--action',
        'pair',
        '--address',
        input.address,
        '--name',
        input.name,
        '--host-token',
        input.hostToken,
        '--pair-mode',
        input.pairMode,
      ],
      60_000,
    );
    const evt = parseLastJsonEvent(res.stdout);
    if (res.code !== 0 || !evt || evt.type === 'error') {
      const msg = typeof evt?.message === 'string' ? evt.message : (res.stderr.trim() || '配对连接失败，请确认录音卡已开机并在电脑附近');
      throw new Error(msg);
    }
    if (evt.outcome === 'legacy_unprotected') {
      return {
        outcome: 'legacy_unprotected',
        device: asSnapshot(evt.device),
        message: typeof evt.message === 'string' ? evt.message : '检测到出厂旧固件未启用硬件门禁',
      };
    }
    const pairingMode: PairingMode =
      evt.pairingMode === 'button_confirmed'
        ? 'button_confirmed'
        : evt.pairingMode === 'legacy_verified'
          ? 'legacy_verified'
          : 'legacy_compat';
    return { outcome: 'paired', pairingMode, device: asSnapshot(evt.device) };
  } finally {
    bleBusy = false;
  }
}

export async function unbindCardViaBle(input: {
  address: string | null;
  prefer: string;
  hostToken: string;
}): Promise<boolean> {
  if (bleBusy) return false;
  bleBusy = true;
  try {
    const python = await ensureReadyPython();
    const res = await runExec(
      python,
      [
        '-c',
        BLE_BRIDGE_SCRIPT,
        '--action',
        'unbind',
        '--address',
        input.address ?? '',
        '--prefer',
        input.prefer,
        '--host-token',
        input.hostToken,
      ],
      18_000,
    );
    const evt = parseLastJsonEvent(res.stdout);
    return Boolean(evt?.hardwareCleared);
  } catch {
    return false;
  } finally {
    bleBusy = false;
  }
}

export interface DownloadedBleFile {
  filename: string;
  localPath: string;
  sizeBytes: number;
  durationSec: number;
  timestamp: number | null;
  format: string;
}

export interface BleSyncOutcome {
  transport: 'ble' | 'wifi';
  device: DeviceTelemetrySnapshot;
  totalOnDevice: number;
  totalNew: number;
  skippedCount: number;
  largeFilesPending: number;
  restoredWifi: string | null;
  downloaded: DownloadedBleFile[];
}

export interface BleSyncProgressEvent {
  phase: SyncPhase;
  transport: 'ble' | 'wifi' | null;
  message: string;
  totalOnDevice: number;
  totalNew: number;
  downloadedCount: number;
  skippedCount: number;
  currentFile: string | null;
  bytesDone: number;
  bytesTotal: number;
  wifiSsid: string | null;
}

function parseSyncPhase(raw: unknown): SyncPhase {
  if (
    raw === 'connecting' ||
    raw === 'listing' ||
    raw === 'wifi_enabling' ||
    raw === 'wifi_joining' ||
    raw === 'downloading' ||
    raw === 'wifi_restoring'
  ) {
    return raw;
  }
  return 'connecting';
}

function parseDownloadedFile(raw: unknown): DownloadedBleFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const filename = typeof r.filename === 'string' ? r.filename : '';
  const localPath = typeof r.localPath === 'string' ? r.localPath : '';
  if (!filename || !localPath) return null;
  return {
    filename,
    localPath,
    sizeBytes: typeof r.sizeBytes === 'number' ? r.sizeBytes : 0,
    durationSec: typeof r.durationSec === 'number' ? r.durationSec : 0,
    timestamp: typeof r.timestamp === 'number' ? r.timestamp : null,
    format: typeof r.format === 'string' && r.format ? r.format : 'mp3',
  };
}

export type BridgeTransportArg = 'auto' | 'wifi' | 'ble' | 'ble_small_only';

export class ReconnectCandidate extends Error {
  readonly address: string;
  constructor(message: string, address: string) {
    super(message);
    this.address = address;
  }
}

export async function syncCardViaBle(input: {
  address: string | null;
  serial: string;
  mac: string | null;
  confirmedAddress?: string;
  prefer: string;
  hostToken: string;
  pairingMode: PairingMode;
  transport: BridgeTransportArg;
  outDir: string;
  knownFiles: KnownDeviceFile[];
  onProgress?: (event: BleSyncProgressEvent) => void;
  onFileDownloaded?: (
    file: DownloadedBleFile,
    device: DeviceTelemetrySnapshot,
    deferPipeline: boolean,
  ) => Promise<void> | void;
}): Promise<BleSyncOutcome> {
  if (bleBusy) throw new Error('设备正在同步中，请稍候');
  bleBusy = true;
  const pendingFileTasks: Promise<void>[] = [];
  try {
    const python = await ensureReadyPython();
    const res = await runExec(
      python,
      [
        '-c',
        BLE_BRIDGE_SCRIPT,
        '--action',
        'sync',
        '--address',
        input.address ?? '',
        '--serial', input.serial,
        '--mac', input.mac ?? '',
        '--confirmed', input.confirmedAddress ?? '',
        '--prefer',
        input.prefer,
        '--host-token',
        input.hostToken,
        '--pairing-mode',
        input.pairingMode,
        '--transport',
        input.transport,
        '--out-dir',
        input.outDir,
        '--known-json',
        JSON.stringify(input.knownFiles),
      ],
      1_200_000,
      (line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object') return;
          const r = parsed as Record<string, unknown>;
          if (r.type === 'progress' && input.onProgress) {
            const transport = r.transport === 'wifi' || r.transport === 'ble' ? r.transport : null;
            input.onProgress({
              phase: parseSyncPhase(r.phase),
              transport,
              message: typeof r.message === 'string' ? r.message : '同步中…',
              totalOnDevice: typeof r.totalOnDevice === 'number' ? r.totalOnDevice : 0,
              totalNew: typeof r.totalNew === 'number' ? r.totalNew : 0,
              downloadedCount: typeof r.downloadedCount === 'number' ? r.downloadedCount : 0,
              skippedCount: typeof r.skippedCount === 'number' ? r.skippedCount : 0,
              currentFile: typeof r.currentFile === 'string' ? r.currentFile : null,
              bytesDone: typeof r.bytesDone === 'number' ? r.bytesDone : 0,
              bytesTotal: typeof r.bytesTotal === 'number' ? r.bytesTotal : 0,
              wifiSsid: typeof r.wifiSsid === 'string' ? r.wifiSsid : null,
            });
          } else if (r.type === 'file_downloaded' && input.onFileDownloaded) {
            const file = parseDownloadedFile(r.file);
            if (file) {
              const snap = asSnapshot(r.device);
              const deferPipeline = Boolean(r.deferPipeline);
              pendingFileTasks.push(Promise.resolve(input.onFileDownloaded(file, snap, deferPipeline)).catch(() => {}));
            }
          }
        } catch {
          // ignore non-json output
        }
      },
    );
    await Promise.all(pendingFileTasks);
    const evt = parseLastJsonEvent(res.stdout);
    if (res.code !== 0 || !evt || evt.type !== 'result') {
      const msg = typeof evt?.message === 'string' ? evt.message : (res.stderr.trim() || '未连接到录音卡，请确认设备已开机且在蓝牙范围内');
      if (evt?.type === 'error' && typeof evt.candidate === 'string' && evt.candidate && !input.confirmedAddress) {
        throw new ReconnectCandidate(msg, evt.candidate);
      }
      throw new Error(msg);
    }
    const rawDownloaded = Array.isArray(evt.downloaded) ? evt.downloaded : [];
    const downloaded = rawDownloaded.map(parseDownloadedFile).filter((f): f is DownloadedBleFile => f !== null);
    return {
      transport: evt.transport === 'wifi' ? 'wifi' : 'ble',
      device: asSnapshot(evt.device),
      totalOnDevice: typeof evt.totalOnDevice === 'number' ? evt.totalOnDevice : 0,
      totalNew: typeof evt.totalNew === 'number' ? evt.totalNew : 0,
      skippedCount: typeof evt.skippedCount === 'number' ? evt.skippedCount : 0,
      largeFilesPending: typeof evt.largeFilesPending === 'number' ? evt.largeFilesPending : 0,
      restoredWifi: typeof evt.restoredWifi === 'string' ? evt.restoredWifi : null,
      downloaded,
    };
  } finally {
    bleBusy = false;
  }
}
