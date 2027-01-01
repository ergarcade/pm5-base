import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { csvSource } = createRequire(import.meta.url)('../lib/mock-data/csv-source.js');
const HEADER = 'Number,"Time (seconds)","Distance (meters)","Pace (seconds)",Watts,Cal/Hr,"Stroke Rate","Heart Rate"\n';

test('a file that is not a Concept2 workout is refused', () => {
    for (const text of ['Date,Time,Distance\n2026-01-01,20:15,5000\n', HEADER, '', 'hello'])
        assert.throws(() => csvSource.parseCsv(text), /isn't a Concept2 workout CSV/);
});

test('blank and non-numeric cells are left out rather than passed on as NaN', () => {
    const [s] = csvSource.parseCsv(HEADER + '1,2.5,10,120,n/a,800,24,\n');
    assert.deepEqual(s, { t: 2.5, distance: 10, pace: 120, watts: undefined, calPerHour: 800, strokeRate: 24, heartRate: undefined });
});
