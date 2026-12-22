// 放进同一个 Python 进程、同一个事件循环中，直接把发现的 BLEDevice 交给 SDK。
export const BLE_RECONNECT = String.raw`
from contextlib import asynccontextmanager

class SyncConnectionError(Exception):
    def __init__(self, message, candidate=None):
        super().__init__(message)
        self.candidate = candidate

def hardware_mac(value):
    text = (value or '').strip().replace(':', '').replace('-', '').upper()
    if len(text) == 12 and len(set(text)) > 1 and all(c in '0123456789ABCDEF' for c in text):
        return text
    return None

def check_identity(actual, expected):
    if (actual or '').strip() != expected:
        raise SyncConnectionError('这不是原来绑定的录音卡，已停止同步。请确认拿的是原卡，原配对已保留。')

def check_hardware(actual, expected):
    if expected and hardware_mac(actual) != expected:
        raise SyncConnectionError('录音卡的硬件地址与原配对不符，已停止同步。请检查是否拿错了卡。')

async def connected_card(address):
    # macOS 已连接的外设可能不再广播；老版本 bleak 没有此接口。
    if not address or sys.platform != 'darwin':
        return None
    try:
        from bleak import BleakAdapter
        adapter = await BleakAdapter.get()
        connected = await adapter.get_connected_devices(['fff0', 'ffe0'])
        return next((d for d in connected if d.address.casefold() == address), None)
    except (ImportError, NotImplementedError, AttributeError, OSError):
        return None

def bluetooth_problem(exc):
    reason = getattr(getattr(exc, 'reason', None), 'name', '')
    if reason == 'POWERED_OFF':
        return '电脑蓝牙已关闭。请先打开蓝牙，再重新同步。'
    if reason.startswith('DENIED') or isinstance(exc, PermissionError):
        return '无法使用蓝牙。请在系统的隐私与安全设置中允许蓝牙访问，再重新同步。'
    return None

async def find_bound_card(address, name, serial, confirmed, candidates, timeout):
    from bleak import BleakScanner
    from bleak.exc import BleakError

    def match(dev, adv):
        key = dev.address.casefold()
        hint, _, _ = parse_adv_hints(adv)
        if hint and hint != serial:
            candidates.pop(key, None)
            return False
        if key == address or hint == serial:
            return True
        # 同名、同服务也只是候选；绝不自动连接信号最强或列表第一张卡。
        local = (adv.local_name or dev.name or '').strip().casefold()
        services = adv.service_uuids or []
        if name and local == name and any(str(s).lower().startswith(('0000fff0','0000ffe0','fff0','ffe0')) for s in services):
            candidates[key] = dev.address
            return key == confirmed
        return False

    try:
        return await BleakScanner.find_device_by_filter(match, timeout=timeout)
    except (BleakError, PermissionError) as exc:
        raise SyncConnectionError(bluetooth_problem(exc) or '蓝牙扫描失败。请检查电脑蓝牙和访问权限，再重新同步。') from exc

@asynccontextmanager
async def open_bound_card(address, name, serial, mac, confirmed):
    from bleak.exc import BleakError
    from memotalk import MemoTalkClient
    from memotalk.errors import MemoTalkTimeout, TransportError

    address, name, confirmed = (v.strip().casefold() for v in (address, name, confirmed))
    serial, mac = serial.strip(), hardware_mac(mac)
    if not serial or serial == 'MemoTalk-S1' or '\ufffd' in serial:
        raise SyncConnectionError('原配对缺少有效序列号，无法安全识别录音卡。请在设置中重新验证配对。')
    candidates = {}
    failed_link = False
    for attempt, seconds in enumerate((5.0, 8.0)):
        emit_progress('connecting', '正在查找已配对的录音卡…' if not attempt else '正在重新搜索。请唤醒录音卡并靠近电脑，断开手机上的连接。')
        target = None
        if not attempt:
            try:
                target = await asyncio.wait_for(connected_card(address), 2.5)
            except (BleakError, asyncio.TimeoutError, PermissionError):
                pass  # 系统已连接列表不可用时仍可正常扫描。
        if target is None:
            target = await find_bound_card(address, name, serial, confirmed, candidates, seconds)
        if target is None:
            continue

        changed = target.address.casefold() != address
        emit_progress('connecting', '正在核对录音卡身份…' if changed else '已找到录音卡，正在连接…')
        client = MemoTalkClient(device=target, auto_handshake=not changed, connect_timeout=10.0)
        try:
            try:
                await client.connect()
                if changed:
                    # 新地址先查身份，校验通过前不发校时、鉴权、文件或热点命令。
                    check_identity((await client.identity()).serial, serial)
                    if mac:
                        check_hardware((await client.record.state()).mac, mac)
                    await client.sync_time()
                info = await client.info()
                check_identity(info.identity.serial, serial)
                check_hardware(info.record.mac, mac)
            except (TransportError, MemoTalkTimeout, asyncio.TimeoutError, BleakError, PermissionError) as exc:
                problem = bluetooth_problem(exc.__cause__ or exc)
                if problem:
                    raise SyncConnectionError(problem) from exc
                failed_link = True
                continue
            # 重试范围必须在 yield 之前结束，不能重放鉴权、下载或热点切换。
            yield client, info, target.address
            return
        finally:
            await client.close()

    if failed_link:
        raise SyncConnectionError('已发现录音卡，但连接或身份读取失败。请唤醒卡片，断开手机或其他电脑的连接后重试。')
    if len(candidates) > 1:
        raise SyncConnectionError('附近有多张同名录音卡。请只让自己的卡保持开机并靠近电脑，再重新同步。')
    if candidates and not confirmed:
        raise SyncConnectionError('附近有一张同名卡，蓝牙地址与原配对不同。确认是你的卡后再核对，身份一致才会同步。', next(iter(candidates.values())))
    raise SyncConnectionError('未找到已配对的录音卡。请开机或唤醒卡片，靠近电脑并断开手机上的连接，再重新同步。')
`;