// Pure test of the gatt.connect() timeout guard. No Bluetooth/DOM needed.
//   node --test test/pm5-ble.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { withTimeout } = createRequire(import.meta.url)('../lib/pm5-ble.js');

test('withTimeout resolves with the inner promise value when it settles first', async () => {
    const result = await withTimeout(Promise.resolve('connected'), 1000, 'too slow');
    assert.equal(result, 'connected');
});

test('withTimeout rejects with the given message if the inner promise never settles', async () => {
    const neverSettles = new Promise(() => {});
    await assert.rejects(
        () => withTimeout(neverSettles, 10, 'connection timed out'),
        { message: 'connection timed out' }
    );
});

test('withTimeout propagates the inner promise rejection when it rejects first', async () => {
    await assert.rejects(
        () => withTimeout(Promise.reject(new Error('device error')), 1000, 'too slow'),
        { message: 'device error' }
    );
});

// Decoders and device-info reads, driven with hand-built payloads laid out as
// the spec (v0.31) describes. No Bluetooth needed.
const { PM5 } = createRequire(import.meta.url)('../lib/pm5-ble.js');
const ev = bytes => ({ target: { value: new DataView(Uint8Array.from(bytes).buffer) } });
const pm5 = new PM5();

// operational state 1, verified 1, screen 0x0102, last error 128, calibration 0 0 0,
// game 2, score 300, [battery 87], total 70000 Wm, split 1000 Wm
const STATUS3_HEAD = [1, 1, 0x02, 0x01, 0x80, 0x00, 0, 0, 0, 2, 0x2c, 0x01];
const STATUS3_TAIL = [0x70, 0x11, 0x01, 0xe8, 0x03, 0x00];
const STATUS3 = {
    operationalState: 1, workoutVerificationState: 1, screenNumber: 0x0102, lastError: 128,
    calibrationMode: 0, calibrationState: 0, calibrationStatus: 0, gameId: 2, gameScore: 300,
    totalWattMinutes: 70000, splitWattMinutes: 1000,
};

test('additional status 3: the 19-byte characteristic carries battery, multiplexed (18 bytes) does not', () => {
    assert.deepEqual(pm5._extractAdditionalStatus3(ev([...STATUS3_HEAD, 87, ...STATUS3_TAIL])),
        { ...STATUS3, batteryLevelPercent: 87 });
    assert.deepEqual(pm5._extractAdditionalStatus3(ev([0x3e, ...STATUS3_HEAD, ...STATUS3_TAIL]), true), STATUS3);
    // A pre-2025 characteristic without the battery byte decodes the same way.
    assert.deepEqual(pm5._extractAdditionalStatus3(ev([...STATUS3_HEAD, ...STATUS3_TAIL])), STATUS3);
});

test('logged workout: hash as MSB-first hex, 32-bit log address unsigned', () => {
    const body = [0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 0x01, 0x00, 0x00, 0x00, 0x80, 0x34, 0x12, 193];
    const want = { workoutHash: '0123456789abcdef', internalLogAddress: 0x80000000, workoutSize: 0x1234, ergMachineType: 193 };
    assert.deepEqual(pm5._extractLoggedWorkout(ev(body)), want);
    assert.deepEqual(pm5._extractLoggedWorkout(ev([0x3f, ...body]), true), want);
});

test('additional split/interval data 2: split watt-minutes, both forms', () => {
    assert.deepEqual(pm5._extractAdditionalSplitIntervalData2(ev([0xe8, 0x03, 0x00])), { splitWattMinutes: 1000 });
    assert.deepEqual(pm5._extractAdditionalSplitIntervalData2(ev([0x42, 0xe8, 0x03, 0x00]), true), { splitWattMinutes: 1000 });
});

test('the new notifications are wired to named events and the multiplexed demux', () => {
    assert.equal(PM5._multiplexedHandlers[0x3e], '_cbAdditionalStatus3');
    assert.equal(PM5._multiplexedHandlers[0x3f], '_cbLoggedWorkout');
    assert.equal(PM5._multiplexedHandlers[0x42], '_cbAdditionalSplitIntervalData2');
    for (const t of ['additional-status3', 'logged-workout', 'additional-split-interval-data2'])
        assert.ok(t in PM5._characteristicHandlers, t);
});

// A PM5 whose characteristics answer from `values` (by UUID suffix), and
// reject for anything missing, like older firmware.
function stubbed(values) {
    const m = new PM5();
    m._getCharacteristic = async ch => {
        const v = values[ch.id.slice(4, 8)];
        if (!v) throw new Error('not found');
        return { readValue: async () => new DataView(Uint8Array.from(v).buffer), writeValueWithResponse: async b => { m.written = [...b]; } };
    };
    return m;
}
const text = s => [...new TextEncoder().encode(s)];

test('getMonitorInformation keeps every read that works and drops missing ones', async () => {
    const m = stubbed({
        '0012': text('430501610'), '0013': text('613'), '0014': text('178'), '0015': text('Concept2\0\0\0\0\0\0\0\0'),
        '0011': text('PM5\0\0\0\0\0\0\0\0\0\0\0\0\0'), '0016': [0], '0017': [247, 0], // no 0x0018
    });
    assert.deepEqual(await m.getMonitorInformation(), {
        serialNumber: '430501610', hardwareRevision: '613', firmwareRevision: '178', manufacturerName: 'Concept2',
        modelNumber: 'PM5', ergMachineType: 0, attMtu: 247,
    });
});

test('setStatusRate writes one byte, rejects anything but 0-3; getStatusRate reads it', async () => {
    const m = stubbed({ '0034': [3] });
    await m.setStatusRate(3);
    assert.deepEqual(m.written, [3]);
    assert.equal(await m.getStatusRate(), 3);
    for (const bad of [4, -1, 1.5, '3']) await assert.rejects(m.setStatusRate(bad), RangeError);
});

test('additional status 3 recorded from a PM5 (firmware 178.069, idle): both forms carry 19 data bytes', () => {
    const want = { operationalState: 1, workoutVerificationState: 1, screenNumber: 301, lastError: 0, calibrationMode: 0,
        calibrationState: 0, calibrationStatus: 0, gameId: 0, gameScore: 0, totalWattMinutes: 0, splitWattMinutes: 0,
        batteryLevelPercent: 0 };
    const body = [0x01, 0x01, 0x2d, 0x01, ...Array(15).fill(0)];
    assert.deepEqual(pm5._extractAdditionalStatus3(ev(body)), want);
    assert.deepEqual(pm5._extractAdditionalStatus3(ev([0x3e, ...body]), true), want);
});

// Recorded from monitor C (firmware 178.069) during 2 x 1:00/1:00, Dec 2026.
const hexEv = s => ev(s.split(' ').map(b => parseInt(b, 16)));

test('recorded: additional status 3 as interval 2 starts has total restarted, split still the last one', () => {
    const d = pm5._extractAdditionalStatus3(hexEv('02 01 f3 03 00 00 00 00 00 00 00 00 00 00 00 00 bd 00 00'));
    assert.equal(d.operationalState, 2);
    assert.equal(d.screenNumber, 1011);
    assert.equal(d.totalWattMinutes, 0);
    assert.equal(d.splitWattMinutes, 189);
});

test('recorded: additional split/interval data 2 carries the interval number', () => {
    assert.deepEqual(pm5._extractAdditionalSplitIntervalData2(hexEv('42 bd 00 00 01'), true), { splitWattMinutes: 189, splitIntervalNumber: 1 });
    assert.deepEqual(pm5._extractAdditionalSplitIntervalData2(hexEv('42 c2 00 00 02'), true), { splitWattMinutes: 194, splitIntervalNumber: 2 });
});

test('recorded: logged workout is 19 bytes, the last four ignored', () => {
    assert.deepEqual(pm5._extractLoggedWorkout(hexEv('12 ca 6d 39 b3 c1 40 d7 94 e0 00 00 94 00 00 00 00 00 00')),
        { workoutHash: 'd740c1b3396dca12', internalLogAddress: 57492, workoutSize: 148, ergMachineType: 0 });
});

// Counts notification setup/teardown per characteristic, with the GATT link stubbed up.
function counted() {
    const m = new PM5();
    m.calls = [];
    m.connected = () => true;
    m._setupCharacteristicValueListener = async ch => { m.calls.push(['start', ch.id.slice(4, 8)]); };
    m._teardownCharacteristicValueListener = async ch => { m.calls.push(['stop', ch.id.slice(4, 8)]); };
    return m;
}

test('notifications start for the first listener and stop after the last, not per listener', async () => {
    const m = counted();
    const a = () => {}, b = () => {};
    await m.addEventListener('multiplexed-information', a);
    await m.addEventListener('multiplexed-information', b);
    await m.addEventListener('multiplexed-information', a); // same callback again: no-op
    assert.deepEqual(m.calls, [['start', '0080']]);
    await m.removeEventListener('multiplexed-information', a);
    assert.deepEqual(m.calls, [['start', '0080']]);         // b still listening
    await m.removeEventListener('multiplexed-information', a); // already gone: no-op
    await m.removeEventListener('multiplexed-information', b);
    assert.deepEqual(m.calls, [['start', '0080'], ['stop', '0080']]);
});

test('lifecycle events touch no characteristic; types are counted separately', async () => {
    const m = counted();
    const a = () => {};
    m.addEventListener('connected', a);
    m.removeEventListener('connected', a);
    await m.addEventListener('general-status', a);
    await m.addEventListener('stroke-data', a);
    assert.deepEqual(m.calls, [['start', '0031'], ['start', '0035']]);
});

test('after a disconnect, the next listener starts notifications again', async () => {
    const m = counted();
    const a = () => {};
    await m.addEventListener('multiplexed-information', a);
    m._typeListeners.clear(); // what the gattserverdisconnected handler does
    await m.addEventListener('multiplexed-information', a);
    assert.deepEqual(m.calls, [['start', '0080'], ['start', '0080']]);
});

test('a start that fails forgets its listener, so the next add retries', async () => {
    const m = counted();
    let fail = true;
    m._setupCharacteristicValueListener = async () => { m.calls.push('start'); if (fail) throw new Error('no GATT'); };
    const a = () => {};
    await assert.rejects(m.addEventListener('multiplexed-information', a), /no GATT/);
    fail = false;
    await m.addEventListener('multiplexed-information', a);
    assert.deepEqual(m.calls, ['start', 'start']);
});

test('a remove right after an add stops only once the start has finished', async () => {
    const m = counted();
    let release;
    m._setupCharacteristicValueListener = () => new Promise(r => { release = () => { m.calls.push('start'); r(); }; });
    m._teardownCharacteristicValueListener = async () => { m.calls.push('stop'); };
    const a = () => {};
    const added = m.addEventListener('multiplexed-information', a);
    const removed = m.removeEventListener('multiplexed-information', a);
    await new Promise(setImmediate);
    assert.deepEqual(m.calls, []); // the stop waits for the pending start
    release();
    await Promise.all([added, removed]);
    assert.deepEqual(m.calls, ['start', 'stop']);
});

// One stroke from monitor C (firmware 178), rowing (ble-dump, Dec 2026): its
// stroke data (0x0035: stroke 2, peak 142.5 lbf), then its force curve in six
// 0x003D notifications.
const hexBytes = hex => hex.split(' ').map(h => parseInt(h, 16));
const STROKE_DATA = hexBytes('4d 01 00 85 00 00 88 4b 8f 00 cb 03 91 05 f7 03 c5 11 02 00');
const CURVE_NOTIFICATIONS = [
    '69 00 05 00 05 00 20 00 45 00 58 00 58 00 62 00 69 00 6f 00',
    '69 01 6f 00 7c 00 82 00 87 00 87 00 8a 00 88 00 86 00 8d 00',
    '69 02 8d 00 8e 00 8c 00 8e 00 85 00 86 00 83 00 83 00 89 00',
    '69 03 82 00 7f 00 77 00 74 00 77 00 6d 00 6c 00 6b 00 6a 00',
    '69 04 65 00 65 00 60 00 57 00 57 00 4c 00 46 00 39 00 2f 00',
    '63 05 1c 00 0d 00 01 00',
].map(hexBytes);

test('force curve: six recorded notifications make one curve, tagged with the stroke data before it', () => {
    const { bleForceCurveStep } = createRequire(import.meta.url)('../lib/pm5-ble.js');
    const m = new PM5();
    const got = [];
    EventTarget.prototype.addEventListener.call(m, 'force-curve', e => got.push(e.data)); // no GATT here
    m._cbStrokeData(ev(STROKE_DATA));
    for (const v of CURVE_NOTIFICATIONS) m._cbForceCurveData(ev(v));
    assert.equal(got.length, 1);
    assert.equal(got[0].forceCurve.length, 48);
    assert.equal(Math.max(...got[0].forceCurve), 142); // = the stroke's peak force, 142.5 lbf
    assert.equal(got[0].strokeCount, 2);
    assert.equal(typeof got[0].t, 'number');

    // A missing notification drops that curve; the next one still comes through.
    const curve = { values: [], next: -1 };
    const out = CURVE_NOTIFICATIONS.filter((_, i) => i !== 2).map(v => bleForceCurveStep(curve, v));
    assert.ok(out.every(x => x === null));
    const again = CURVE_NOTIFICATIONS.map(v => bleForceCurveStep(curve, v));
    assert.equal(again[5].length, 48);
});

// A PM5 whose notification setup fails with `err` for the force curve and
// succeeds for everything else; records what was started and stopped.
const curvePm5 = err => {
    const m = new PM5();
    m.started = []; m.stopped = [];
    m._setupCharacteristicValueListener = async c => {
        if (err && c.id.startsWith('ce06003d')) throw err;
        m.started.push(c.id.slice(4, 8));
    };
    m._teardownCharacteristicValueListener = async c => { m.stopped.push(c.id.slice(4, 8)); };
    m.connected = () => true;
    return m;
};

test('force curve is optional: a missing characteristic resolves, other errors still reject', async () => {
    assert.ok(PM5.MESSAGE_EVENTS.includes('force-curve'));
    const log = console.log; console.log = () => {};
    try {
        const missing = Object.assign(new Error('no 0x003D'), { name: 'NotFoundError' });
        await curvePm5(missing).addEventListener('force-curve', () => {});
        await assert.rejects(curvePm5(new Error('GATT operation already in progress')).addEventListener('force-curve', () => {}),
            /already in progress/);
    } finally { console.log = log; }
});

test('subscribing to force-curve alone also starts the multiplexed stroke data, and stops it after', async () => {
    const m = curvePm5(null);
    const cb = () => {};
    await m.addEventListener('force-curve', cb);
    await m._typeOps.get('multiplexed-information');
    assert.deepEqual(m.started.sort(), ['003d', '0080']);
    await m.removeEventListener('force-curve', cb);
    await m._typeOps.get('multiplexed-information');
    assert.deepEqual(m.stopped.sort(), ['003d', '0080']);
});

// connect() against a fake device whose link can drop on the first info read.
async function connectFake(t, { drops }) {
    const device = new EventTarget();
    const gatt = device.gatt = {
        connected: false,
        connect: async () => { gatt.connected = true; return gatt; },
        getPrimaryService: async () => {
            if (drops && gatt.connected) {
                gatt.connected = false;
                device.dispatchEvent(new Event('gattserverdisconnected'));
            }
            throw new Error('no info service');
        },
    };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator',
        { value: { bluetooth: { requestDevice: async () => device } }, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, 'navigator', original) : delete globalThis.navigator);
    t.mock.method(console, 'log', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] }); // or the 15s connect timeout holds up the run

    const m = new PM5();
    const seen = [];
    for (const type of ['connecting', 'connected', 'disconnected']) m.addEventListener(type, () => seen.push(type));
    await m.connect();
    return { m, seen };
}

test('connect: a link that drops during the info reads is never announced as connected', async t => {
    const { m, seen } = await connectFake(t, { drops: true });
    assert.deepEqual(seen, ['connecting', 'disconnected']);
    assert.equal(m.connected(), false);
});

test('connect: failed info reads on a live link still connect', async t => {
    const { m, seen } = await connectFake(t, { drops: false });
    assert.deepEqual(seen, ['connecting', 'connected']);
    assert.equal(m.connected(), true);
});
