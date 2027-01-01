// Pure-data checks for the mock transport's CSV parsing and sample mapping.
// No hardware, no DOM, no timers.
//   node --test test/pm5-mock.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PM5Mock }   = require('../lib/pm5-mock.js');
const { csvSource } = require('../lib/mock-data/csv-source.js');
const { pm5fields } = require('../lib/pm5-fields.js');
const csvText       = readFileSync(new URL('../lib/mock-data/concept2-result-44214428.csv', import.meta.url), 'utf8');

test('parseCsv parses the shipped CSV', () => {
    const samples = csvSource.parseCsv(csvText);
    assert.equal(samples.length, 689);

    assert.deepEqual(samples[0], {
        t: 0.7, distance: 2.4, pace: 163.3, watts: 80,
        calPerHour: 576, strokeRate: undefined, heartRate: undefined,
    });

    const last = samples[samples.length - 1];
    assert.equal(last.t, 1798.6);
    assert.equal(last.distance, 7584.1);
    assert.equal(last.strokeRate, 26);
    assert.equal(last.heartRate, undefined);
});

test('_toBleGeneralStatus carries only elapsedTime/distance', () => {
    const data = PM5Mock._toBleGeneralStatus({ t: 10, distance: 20, pace: 150, watts: 100, strokeRate: 24, heartRate: 142 });
    assert.deepEqual(data, { elapsedTime: 10, distance: 20 });
    for (const k of Object.keys(data)) assert.ok(k in pm5fields, `missing key ${k}`);
});

test('_toBleAdditionalStatus omits undefined fields and only emits known pm5fields keys', () => {
    const withHr    = PM5Mock._toBleAdditionalStatus({ t: 10, distance: 20, pace: 150, watts: 100, strokeRate: 24, heartRate: 142 });
    const withoutHr = PM5Mock._toBleAdditionalStatus({ t: 0.7, distance: 2.4, pace: 163.3, watts: 80, strokeRate: undefined, heartRate: undefined });

    assert.deepEqual(withHr, {
        elapsedTime: 10, currentPace: 150,
        averagePower: 100, strokeRate: 24, heartRate: 142,
    });
    assert.deepEqual(withoutHr, {
        elapsedTime: 0.7, currentPace: 163.3, averagePower: 80,
    });
    for (const k of Object.keys(withHr)) assert.ok(k in pm5fields, `missing key ${k}`);
});

test('_toBleGeneralStatus and _toBleAdditionalStatus never overlap except elapsedTime', () => {
    const sample = { t: 10, distance: 20, pace: 150, watts: 100, strokeRate: 24, heartRate: 142 };
    const general    = Object.keys(PM5Mock._toBleGeneralStatus(sample));
    const additional = Object.keys(PM5Mock._toBleAdditionalStatus(sample));
    const overlap = general.filter(k => additional.includes(k));
    assert.deepEqual(overlap, ['elapsedTime']);
});

test('_toBleAdditionalStrokeData omits undefined fields and only emits known pm5fields keys', () => {
    const withRate    = PM5Mock._toBleAdditionalStrokeData({ t: 10, calPerHour: 576 });
    const withoutRate = PM5Mock._toBleAdditionalStrokeData({ t: 0.7, calPerHour: undefined });

    assert.deepEqual(withRate, { elapsedTime: 10, strokeCaloricBurnRate: 576 });
    assert.deepEqual(withoutRate, { elapsedTime: 0.7 });
    for (const k of Object.keys(withRate)) assert.ok(k in pm5fields, `missing key ${k}`);
});

test('_toHidWorkout omits undefined fields and only emits known pm5fields keys', () => {
    const withHr    = PM5Mock._toHidWorkout({ t: 10, distance: 20, pace: 150, watts: 100, strokeRate: 24, heartRate: 142 });
    const withoutHr = PM5Mock._toHidWorkout({ t: 0.7, distance: 2.4, pace: 163.3, watts: 80, strokeRate: undefined, heartRate: undefined });

    assert.deepEqual(withHr, {
        status: 5, workoutState: 1, workTime: 10, workDistance: 20,
        pace: 150, power: 100, cadence: 24, heartRate: 142,
    });
    assert.deepEqual(withoutHr, {
        status: 5, workoutState: 1, workTime: 0.7, workDistance: 2.4,
        pace: 163.3, power: 80,
    });
    for (const k of Object.keys(withHr)) assert.ok(k in pm5fields, `missing key ${k}`);
});

test('_toHidStroke maps watts to power, as the real stroke frame sends, and omits it when undefined', () => {
    const full    = PM5Mock._toHidStroke({ t: 10, pace: 150, watts: 100, calPerHour: 576, strokeRate: 24 });
    const partial = PM5Mock._toHidStroke({ t: 0.7, pace: 163.3, watts: 80, calPerHour: undefined, strokeRate: undefined });

    assert.deepEqual(full, { power: 100 });
    assert.deepEqual(partial, { power: 80 });
    assert.deepEqual(PM5Mock._toHidStroke({ t: 1 }), {});
    for (const k of Object.keys(full)) assert.ok(k in pm5fields, `missing key ${k}`);
});

test('_toRawEvents flattens samples into ble-shaped raw events with t in ms', () => {
    const samples = [
        { t: 1, distance: 5, pace: 150, watts: 100, calPerHour: 600, strokeRate: 24, heartRate: 140 },
        { t: 2, distance: 10, pace: 148, watts: 105, calPerHour: 610, strokeRate: 25, heartRate: 142 },
    ];
    const events = PM5Mock._toRawEvents(samples, 'ble');

    assert.equal(events.length, 6); // 3 sub-messages per sample
    for (const e of events) assert.equal(e.type, 'multiplexed-information');
    assert.deepEqual(events.map(e => e.t), [1000, 1000, 1000, 2000, 2000, 2000]);
    assert.deepEqual(events[0].data, PM5Mock._toBleGeneralStatus(samples[0]));
    assert.deepEqual(events[1].data, PM5Mock._toBleAdditionalStatus(samples[0]));
    assert.deepEqual(events[2].data, PM5Mock._toBleAdditionalStrokeData(samples[0]));
});

test('_toRawEvents flattens samples into hid-shaped raw events, a workout and a stroke per sample', () => {
    const samples = [{ t: 1, distance: 5, pace: 150, watts: 100, calPerHour: 600, strokeRate: 24, heartRate: 140 }];
    const events = PM5Mock._toRawEvents(samples, 'hid');

    assert.deepEqual(events.map(e => [e.t, e.type]), [[1000, 'workout'], [1000, 'stroke']]);
    assert.deepEqual(events[0].data, PM5Mock._toHidWorkout(samples[0]));
    assert.deepEqual(events[1].data, PM5Mock._toHidStroke(samples[0]));
    assert.deepEqual(new PM5Mock({ samples, emulate: 'hid' }).MESSAGE_EVENTS, ['workout', 'stroke']);
});

test('PM5Mock replays samples end-to-end (regression: samples/loadSamples path after the raw-event refactor)', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const samples = [
        { t: 1, distance: 5, pace: 150, watts: 100, calPerHour: 600, strokeRate: 24, heartRate: 140 },
        { t: 2, distance: 10, pace: 148, watts: 105, calPerHour: 610, strokeRate: 25, heartRate: 142 },
    ];
    const monitor = new PM5Mock({ samples, emulate: 'ble', speed: 1000, loop: false });
    assert.deepEqual(monitor.MESSAGE_EVENTS, ['multiplexed-information']);

    const received = [];
    for (const type of monitor.MESSAGE_EVENTS) monitor.addEventListener(type, e => received.push(e));

    await monitor.connect();
    for (let i = 0; i < 10; i++) t.mock.timers.tick(1); // one event per tick at most

    assert.equal(received.length, 6);
});

test('PM5Mock replays raw `events` verbatim, deriving MESSAGE_EVENTS from what they actually contain', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const events = [
        { t: 0, type: 'workout', data: { workTime: 1, workDistance: 5 } },
        { t: 5, type: 'stroke', data: { strokeRate: 24 } },
        { t: 10, type: 'workout', data: { workTime: 2, workDistance: 10 } },
    ];
    const monitor = new PM5Mock({ events, speed: 1000, loop: false });
    assert.deepEqual(monitor.MESSAGE_EVENTS.sort(), ['stroke', 'workout']);

    const received = [];
    for (const type of monitor.MESSAGE_EVENTS) monitor.addEventListener(type, e => received.push(e));

    await monitor.connect();
    for (let i = 0; i < 10; i++) t.mock.timers.tick(1); // one event per tick at most

    assert.equal(received.length, 3);
    assert.deepEqual(received[0].data, events[0].data);
    assert.equal(received[0].type, 'workout');
    assert.deepEqual(received[1].data, events[1].data);
    assert.equal(received[1].type, 'stroke');
});

test('a recording with force-curve events replays them as they are', () => {
    const events = [
        { t: 0,   type: 'stroke',      data: { power: 200 } },
        { t: 100, type: 'force-curve', data: { forceCurve: [5, 142, 1], strokeCount: 2, t: 100 } },
    ];
    assert.deepEqual(new PM5Mock({ events }).MESSAGE_EVENTS, ['stroke', 'force-curve']);
});

test('disconnect() from a disconnected handler fires no second event', async () => {
    const monitor = new PM5Mock({ events: [{ t: 0, type: 'workout', data: {} }] });
    let disconnects = 0;
    monitor.addEventListener('disconnected', () => { disconnects++; monitor.disconnect(); });
    for (const want of [1, 2]) { // and again after reconnecting
        await monitor.connect();
        monitor.disconnect();
        assert.equal(disconnects, want);
    }
});

test('disconnect() while the data is loading cancels the connection', async () => {
    const monitor = new PM5Mock({ loadEvents: async () => [{ t: 0, type: 'workout', data: {} }] });
    const seen = [];
    for (const type of ['connecting', 'connected', 'disconnected']) monitor.addEventListener(type, () => seen.push(type));
    const connecting = monitor.connect();
    monitor.disconnect();
    await connecting;
    assert.deepEqual(seen, ['connecting', 'disconnected']);
    assert.equal(monitor.connected(), false);
});

for (const [type, want] of [['connected', 0], ['workout', 1]]) {
    test(`disconnect() from a ${type} handler stops the replay`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const monitor = new PM5Mock({ events: [0, 10, 20].map(t => ({ t, type: 'workout', data: {} })), loop: true });
        let received = 0;
        monitor.addEventListener('workout', () => received++);
        monitor.addEventListener(type, () => monitor.disconnect());
        await monitor.connect();
        for (let i = 0; i < 10; i++) t.mock.timers.tick(10);
        assert.equal(received, want);
    });
}
