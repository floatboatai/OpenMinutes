// 在内存中替换无线电与设备，不接触实体卡、录音文件、网络或正式数据库。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { BLE_BRIDGE_SCRIPT } from '../src/server/ble-bridge.ts';

const fake = String.raw`
from types import SimpleNamespace as NS
from unittest.mock import patch
import json, sys
case = sys.argv[1]
serial = 'DEMO000000000001'
mac = 'AABBCCDDEEFF'
calls = []
class BleakError(Exception): pass
class MemoTalkError(Exception): pass
class TransportError(MemoTalkError): pass
def card(address): return NS(address=address, name='AI PEN')
class Adapter:
    @classmethod
    async def get(cls): return cls()
    async def get_connected_devices(self, services):
        return [card('OLD')] if case == 'connected' else [card('OTHER')]
class Scanner:
    @staticmethod
    async def find_device_by_filter(match, timeout):
        calls.append('scan')
        if case == 'no-device': return None
        if case == 'powered-off':
            e = BleakError(); e.reason = NS(name='POWERED_OFF'); raise e
        addrs = ['OLD']
        if case in ('new', 'mismatch', 'wrong-mac', 'hint-conflict'): addrs = ['NEW']
        if case in ('candidate', 'confirm', 'stale', 'multiple'): addrs = ['WEAK']
        if case == 'multiple': addrs.append('OTHER')
        for a in addrs:
            md = {}
            if a == 'NEW': md[2] = b'iWu6Cech' + (b'X'*16 if case == 'hint-conflict' else serial.encode())
            adv = NS(local_name='AI PEN', service_uuids=['0000fff0'], manufacturer_data=md)
            dev = card(a)
            if match(dev,adv): return dev
        return None
class Client:
    def __init__(self, *, device, auto_handshake, connect_timeout):
        assert auto_handshake == (device.address == 'OLD')
        self.files = self.raw = self.record = self
        self.address = device.address
        self.ident = NS(serial='WRONG' if case in ('mismatch','wrong-old') else serial, format_name='mp3')
        self.rec = NS(mac='001122334455' if case == 'wrong-mac' else mac, state=NS(name='STOPPED'))
    async def connect(self):
        calls.append('connect:'+self.address)
        if case in ('retry','fail') and (case == 'fail' or calls.count('scan') == 1):
            raise TransportError('failed to open BLE link: Device with address OLD was not found')
    async def identity(self): calls.append('identity'); return self.ident
    async def state(self): calls.append('mac'); return self.rec
    async def sync_time(self): calls.append('rtc')
    async def info(self):
        calls.append('info'); return NS(identity=self.ident, record=self.rec, firmware=NS(version='test'), battery=NS(percent=60), free_space=NS(percent=75))
    async def request(self,*args,**kwargs):
        calls.append('auth')
        if case == 'auth-timeout': raise MemoTalkError()
        if case == 'auth-invalid': return b'bad'
        return bytes([0,0,0,2,1,0,0])
    async def list(self):
        calls.append('list')
        if case == 'listing-fails': raise TransportError('list interrupted')
        return [NS(name='already.mp3',size=123)]
    async def close(self): calls.append('close')
sys.modules.update({'bleak':NS(BleakScanner=Scanner,BleakAdapter=Adapter),'bleak.exc':NS(BleakError=BleakError),
    'memotalk':NS(MemoTalkClient=Client),'memotalk.errors':NS(MemoTalkError=MemoTalkError,TransportError=TransportError,MemoTalkTimeout=TimeoutError),
    'memotalk.codec':NS(build_frame=lambda code, data: data)})
scope={'__name__':'test'}
exec(compile(sys.stdin.read(),'bridge','exec'),scope)
sys.argv=['bridge','--action','sync','--address','old','--serial',serial,'--mac','AA:BB:CC:DD:EE:FF','--prefer','AI PEN',
          '--known-json',json.dumps([dict(filename='already.mp3',sizeBytes=123)]),'--transport','ble',
          '--host-token','11'*16,'--pairing-mode','button_confirmed' if case.startswith('auth') else 'legacy_verified',
          '--confirmed',{'confirm':'WEAK','stale':'EXPIRED'}.get(case,'')]
with patch('pathlib.Path.mkdir'), patch('sys.platform', 'darwin'):
    status=scope['main']()
print(json.dumps(dict(calls=calls,status=status)))
`;

function simulate(scenario: string) {
  const run = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B','-c',fake,scenario],
    { input: BLE_BRIDGE_SCRIPT, encoding: 'utf8', timeout: 8_000 });
  assert.equal(run.status, 0, String(run.error || run.stderr));
  const rows = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  const { calls, status } = rows.pop() as { calls: string[]; status: number };
  const result = rows.pop();
  assert.equal(result.type, status ? 'error' : 'result');
  assert.equal(calls.filter(s => s.startsWith('connect:')).length, calls.filter(s => s === 'close').length);
  return { calls, status, result };
}

test('系统已连接不重复扫描；地址刷新后先验卡再读清单，已入库不重复下载', () => {
  assert.deepEqual(simulate('connected').calls,['connect:OLD','info','list','close']);
  const r = simulate('new');
  assert.deepEqual(r.calls, ['scan','connect:NEW','identity','mac','rtc','info','list','close']);
  assert.equal(r.result.device.bleAddress, 'NEW');
  assert.equal(r.result.skippedCount, 1);
  assert.equal(r.result.totalNew, 0);
});

test('地址找不到后重扫一次；未发现、仍连接失败与蓝牙关闭均给出操作提示', () => {
  const retry = simulate('retry');
  assert.equal(retry.status, 0);
  assert.equal(retry.calls.filter(c => c==='scan').length, 2);
  for (const scenario of ['no-device','fail','powered-off']) {
    const r = simulate(scenario);
    assert.equal(r.status, 1);
    assert.match(r.result.message, /唤醒|打开蓝牙/);
    assert.doesNotMatch(r.result.message, /TransportError|OLD/);
    assert.equal(r.calls.filter(c => c==='scan').length, scenario==='powered-off' ? 1 : 2);
  }
});

test('同名候选需明确确认，候选变化、多个同名与序列号冲突均不盲连', () => {
  for (const scenario of ['candidate','stale','multiple','hint-conflict']) {
    const r = simulate(scenario);
    assert.deepEqual(r.calls, ['scan','scan']);
    assert.equal(r.result.candidate, scenario==='candidate' ? 'WEAK' : null);
  }
  assert.equal(simulate('confirm').result.device.bleAddress, 'WEAK');
});

test('原地址、换地址均须核对身份；不符时不校时、鉴权或读文件', () => {
  for (const scenario of ['wrong-old','mismatch','wrong-mac']) {
    const r = simulate(scenario);
    assert.equal(r.status,1);
    assert.ok(!r.calls.some(c => ['rtc','auth','list'].includes(c)));
    assert.match(r.result.message, /原来绑定|硬件地址/);
  }
});

test('硬件鉴权未确认禁止同步；鉴权或清单阶段不重放', () => {
  assert.equal(simulate('auth-ok').status,0);
  for (const scenario of ['auth-timeout','auth-invalid','listing-fails']) {
    const r = simulate(scenario);
    assert.equal(r.status,1);
    assert.equal(r.calls.filter(c => c==='scan').length,1);
    assert.equal(r.calls.filter(c => c==='list').length, scenario==='listing-fails' ? 1 : 0);
  }
});