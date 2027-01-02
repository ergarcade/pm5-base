// PM5.csafe(): CSAFE over Bluetooth, against a fake GATT server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
Object.assign(globalThis, require('../lib/pm5-hid.js')); // script globals in the browser
const { PM5 } = require('../lib/pm5-ble.js');
const bytes = s => s.split(' ').map(x => parseInt(x, 16));

// `answer(frame)` returns the notifications to send back for a whole frame.
async function connected(answer) {
    const writes = [];
    let frame = [];
    const rx = Object.assign(new EventTarget(), { startNotifications: async () => {} });
    const notify = chunk => {
        const e = new Event('characteristicvaluechanged');
        rx.value = new DataView(Uint8Array.from(chunk).buffer);
        rx.dispatchEvent(e);
    };
    const tx = { writeValueWithResponse: async v => {
        writes.push([...v]);
        frame.push(...v);
        if (v.at(-1) !== 0xf2) return;
        const whole = frame;
        frame = [];
        answer(whole)?.forEach(notify);
    } };
    const gatt = { connected: false,
        connect: async () => { gatt.connected = true; return { getPrimaryService: async () => ({
            getCharacteristic: async id => id.startsWith('ce060021') ? tx : id.startsWith('ce060022') ? rx : Promise.reject(new Error('none')) }) }; },
        disconnect: () => { gatt.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); } };
    const device = Object.assign(new EventTarget(), { gatt });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { bluetooth: { requestDevice: async () => device } } });
    const monitor = new PM5();
    await monitor.connect();
    return { monitor, writes };
}

test('sends the frame unpadded and parses the reply (monitor B, Jan 2027)', async () => {
    const { monitor, writes } = await connected(() => [bytes('f1 01 7e 03 ed 01 00 90 f2')]);
    const resp = await monitor.csafe([[0x7e, 1, 0xed]]);
    assert.deepEqual(writes, [bytes('f1 7e 01 ed 92 f2')]);
    assert.deepEqual([...resp.cmds], [['pm:ed', [0]]]);
});

test('splits a long frame into 20-byte writes and joins a split reply', async () => {
    const reply = bytes('f1 81 76 1a 18 01 17 03 04 14 18 17 03 04 14 18 17 03 04 14 18 17 03 04 14 18 17 03 04 14 f3 00 f2');
    const { monitor, writes } = await connected(() => [reply.slice(0, 20), reply.slice(20)]);
    const resp = await monitor.csafe([[0x76, 50, ...Array(50).fill(1)]]);
    assert.deepEqual(writes.map(w => w.length), [20, 20, 15]);
    assert.equal(resp.cmds.get('76').length, 26);
});

test('calls made together go one at a time, each getting its own reply', async () => {
    const { monitor, writes } = await connected(f => [f[3] === 0xed ? bytes('f1 01 7e 03 ed 01 00 90 f2') : bytes('f1 01 7e 04 ec 02 00 00 95 f2')]);
    const [a, b] = await Promise.all([monitor.csafe([[0x7e, 1, 0xed]]), monitor.csafe([[0x7e, 1, 0xec]])]);
    assert.ok(a.cmds.has('pm:ed') && b.cmds.has('pm:ec'));
    assert.equal(writes.length, 2);
});

test('a rejection throws, and the next call still works', async () => {
    let n = 0;
    const { monitor } = await connected(() => [n++ ? bytes('f1 01 7e 03 ed 01 00 90 f2') : bytes('f1 11 11 f2')]);
    await assert.rejects(monitor.csafe([[0x76, 0]]), /rejected/);
    assert.ok((await monitor.csafe([[0x7e, 1, 0xed]])).cmds.has('pm:ed'));
});

test('no reply times out', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { monitor } = await connected(() => null);
    const call = assert.rejects(monitor.csafe([[0x7e, 1, 0xed]]), /did not reply/);
    await new Promise(setImmediate);
    t.mock.timers.tick(2000);
    await call;
});

test('disconnecting fails the call at once, and later ones', async () => {
    const { monitor } = await connected(() => null);
    const call = assert.rejects(monitor.csafe([[0x7e, 1, 0xed]]), /disconnected/);
    await new Promise(setImmediate);
    monitor.disconnect();
    await call;
    await assert.rejects(monitor.csafe([[0x7e, 1, 0xed]]), /not connected/);
});
