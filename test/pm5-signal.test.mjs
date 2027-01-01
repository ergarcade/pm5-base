import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { PM5Signal } = createRequire(import.meta.url)('../lib/pm5-signal.js');

test('BLE: strokePower wins over the whole-workout average, whichever arrives last', () => {
    const s = new PM5Signal();
    s.update({ averagePower: 150 }, 0);
    assert.equal(s.watts, 150);
    s.update({ strokePower: 320 }, 1);
    s.update({ averagePower: 151, strokeRate: 28 }, 2);
    assert.equal(s.watts, 320);
    assert.equal(s.strokeRate, 28);
});

test('USB: power and cadence', () => {
    const s = new PM5Signal();
    s.update({ power: 210, cadence: 24 }, 0);
    assert.equal(s.watts, 210);
    assert.equal(s.strokeRate, 24);
});

test('rowing only while distance keeps moving', () => {
    const s = new PM5Signal();
    s.update({ distance: 2000 }, 0);
    assert.equal(s.rowing(1), false, 'a first reading is not movement');
    s.update({ distance: 2003 }, 1000);
    assert.equal(s.rowing(2000), true);
    s.update({ distance: 2003 }, 4900);
    assert.equal(s.rowing(5001), false);
    s.update({ workDistance: 2004 }, 6000);
    assert.equal(s.rowing(6001), true);
});

test('pace, distance and time from each transport', () => {
    const ble = new PM5Signal();
    ble.update({ elapsedTime: 61.2, distance: 240.5 }, 0);
    ble.update({ elapsedTime: 61.3, currentPace: 123.4, ergMachineType: 192 }, 1);
    assert.deepEqual([ble.pace, ble.distance, ble.time, ble.machine], [123.4, 240.5, 61.3, 192]);
    const usb = new PM5Signal();
    usb.update({ workTime: 75, workDistance: 300, pace: 125 }, 0);
    assert.deepEqual([usb.pace, usb.distance, usb.time], [125, 300, 75]);
});

test('the last pace stays when rowing stops, and nothing is made up before the first', () => {
    const s = new PM5Signal();
    s.update({ currentPace: 0 }, 0);
    assert.deepEqual([s.pace, s.distance, s.time], [null, null, null]);
    s.update({ currentPace: 120 }, 1);
    s.update({ currentPace: 0 }, 2);
    assert.equal(s.pace, 120);
});

test('events with nothing useful change nothing', () => {
    const s = new PM5Signal();
    s.update({ power: 100, cadence: 20 }, 0);
    s.update({ heartRate: 140 }, 1);
    s.update(null, 2);
    assert.deepEqual([s.watts, s.strokeRate], [100, 20]);
});

test('resetting the monitor after a workout is not rowing, and the next stroke is', () => {
    const s = new PM5Signal();
    s.update({ distance: 1990 }, 0);
    s.update({ distance: 2000 }, 1000);
    s.update({ distance: 0 }, 61000);
    assert.equal(s.rowing(61500), false);
    assert.equal(s.distance, 0);
    s.update({ distance: 3 }, 62000);
    assert.equal(s.rowing(62500), true);
});
