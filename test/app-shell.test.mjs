import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readoutText } = require('../ui/app-shell.js');
const { PM5Signal } = require('../lib/pm5-signal.js');
const { pm5fields } = require('../lib/pm5-fields.js');
const read = (signal, now) => readoutText(signal, now, pm5fields);

const row = (data, more = {}) => {
    const s = new PM5Signal();
    s.update({ distance: 10, strokePower: 180.4, strokeRate: 24, currentPace: 125, elapsedTime: 64, ...data }, 0);
    s.update({ distance: 1234.9, ...more }, 1000);
    return s;
};

test('nothing connected, or connected with no data yet, is all dashes', () => {
    const blank = { watts: '–', rate: '–', pace: '–', paceUnit: '/500m', distance: '–', time: '–' };
    assert.deepEqual(read(null, 0), blank);
    assert.deepEqual(read(new PM5Signal(), 0), blank);
});

test('while rowing every number shows; when stopped watts and rate go but the rest stay', () => {
    const s = row({});
    assert.deepEqual(read(s, 1500), { watts: '180', rate: '24', pace: '2:05', paceUnit: '/500m', distance: (1234).toLocaleString(), time: '1:04' });
    const stopped = read(s, 60000);
    assert.deepEqual([stopped.watts, stopped.rate, stopped.pace, stopped.time], ['–', '–', '2:05', '1:04']);
});

test('a BikeErg shows pace per 1000 m', () => {
    const t = read(row({ ergMachineType: 192 }), 1500);
    assert.deepEqual([t.pace, t.paceUnit], ['4:10', '/1000m']);
});

test('time drops leading zeros but always keeps minutes', () => {
    const time = elapsedTime => read(row({ elapsedTime }), 1500).time;
    assert.deepEqual([0, 9, 725, 3723].map(time), ['0:00', '0:09', '12:05', '1:02:03']);
});
