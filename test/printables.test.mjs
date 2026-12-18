// Pure-data checks for the merged fields module. No hardware, no DOM.
//   node --test test/printables.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { pm5printables, pm5fields } = createRequire(import.meta.url)('../lib/pm5-fields.js');

test('heartRate merges both no-belt sentinels (BLE 255, HID 0)', () => {
    assert.equal(pm5printables.heartRate(0), 'N/A');
    assert.equal(pm5printables.heartRate(255), 'N/A');
    assert.equal(pm5printables.heartRate(142), '142 bpm');
});

test('shared enum tables resolve for both transports', () => {
    assert.equal(pm5printables.workoutType(0), 'Just row, no splits');
    assert.equal(pm5printables.workoutState(1), 'Workout Row');
    assert.equal(pm5printables.strokeState(2), 'Driving');
    assert.equal(pm5printables.workoutType(999), 'unknown');
});

test('HID-unique formatters present', () => {
    assert.equal(pm5printables.deviceStatus(5), 'In Use');
    assert.equal(pm5printables.pace(125), '2:05/500m');
    assert.equal(pm5printables.pace(0), '--:--');
    assert.equal(pm5printables.spm(24), '24 spm');
});

test('pace defaults to /500m when no machine type is given (HID, or a BLE event without ergMachineType)', () => {
    assert.equal(pm5printables.pace(125), '2:05/500m');
    assert.equal(pm5printables.pace(125, undefined), '2:05/500m');
});

test('pace defaults to /500m for a non-bike ergMachineType (e.g. rower, ski)', () => {
    assert.equal(pm5printables.pace(125, 0), '2:05/500m');   // Static D (rower)
    assert.equal(pm5printables.pace(125, 128), '2:05/500m'); // Static Ski
});

test('pace doubles the raw value and switches to /1000m for every bike ergMachineType', () => {
    for (const bike of [192, 193, 194, 207, 226]) {
        assert.equal(pm5printables.pace(125, bike), '4:10/1000m');
    }
});

test('pace still shows the empty-reading sentinel on a bike', () => {
    assert.equal(pm5printables.pace(0, 192), '--:--');
});

test('both transports\' keys are all present in the merged map', () => {
    // BLE
    for (const k of ['elapsedTime', 'strokePower', 'averagePace', 'heartRate'])
        assert.ok(k in pm5fields, `missing BLE key ${k}`);
    // HID
    for (const k of ['status', 'workTime', 'workDistance', 'pace', 'power', 'calories', 'cadence'])
        assert.ok(k in pm5fields, `missing HID key ${k}`);
});

test('BLE additional status 3, logged workout and device-info keys have fields', () => {
    for (const k of ['operationalState', 'workoutVerificationState', 'screenNumber', 'lastError', 'calibrationMode',
        'calibrationState', 'calibrationStatus', 'gameId', 'batteryLevelPercent', 'splitWattMinutes', 'workoutHash',
        'internalLogAddress', 'workoutSize', 'modelNumber', 'attMtu', 'llDle', 'serialNumber'])
        assert.ok(k in pm5fields, `missing ${k}`);
    assert.equal(pm5printables.operationalState(10), 'Idle');
    assert.equal(pm5printables.operationalState(99), 'unknown');
    assert.equal(pm5fields.batteryLevelPercent.printable(87), '87%');
    assert.equal(pm5fields.attMtu.printable(247), '247 bytes');
});

test('HID PM-specific formatters', () => {
    assert.equal(pm5printables.rpm(1000), '1000 rpm');
    assert.equal(pm5printables.percent(85), '85%');
    assert.equal(pm5fields.restAverageHeartRate.printable(0), 'N/A');
    assert.equal(pm5fields.targetPaceTime.printable(121), '2:01/500m');
});

test('Appendix A enum labels for HID PM-specific fields', () => {
    assert.equal(pm5printables.operationalState(2), 'Workout');
    assert.equal(pm5printables.operationalState(100), 'Drag factor calibration');
    assert.equal(pm5printables.strokeRateState(3), 'Decreasing');
    assert.equal(pm5printables.screenType(1), 'Workout');
    assert.equal(pm5printables.screenStatus(2), 'In progress');
    assert.equal(pm5printables.statusType(6), 'Flywheel');
    assert.equal(pm5printables.hrmStatus(2), 'Paired');
    assert.equal(pm5printables.displayType(0), 'Standard');
    assert.equal(pm5printables.displayUnits(1), 'Pace');
    assert.equal(pm5printables.cpuTickRate(4), '128 ticks/s');
    assert.equal(pm5printables.dfCalibrationVerified(1), 'Yes');
    for (const f of ['operationalState', 'strokeRateState', 'screenType', 'screenStatus', 'statusType',
                     'hrmStatus', 'displayType', 'displayUnits', 'cpuTickRate', 'dfCalibrationVerified']) {
        assert.equal(pm5printables[f](999), 'unknown', f);
    }
    assert.equal(pm5fields.extendedHrmStatus.printable(1), 'Discovery');
});

test('workoutType and ergMachineType cover the spec\'s full enums', () => {
    assert.equal(pm5printables.workoutType(13), 'Fixed watt-min, interval');
    assert.equal(pm5printables.ergMachineType(226), 'Multi-erg bike');
    assert.equal(pm5printables.ergMachineType(208), ''); // not a machine type (the old 'Num' entry)
});

test('every transport\'s connected (device info) keys have a pm5fields entry', () => {
    const keys = [
        'model', 'firmwareVersion', 'serial',                                       // HID, Mock
        'serialNumber', 'hardwareRevision', 'firmwareRevision', 'manufacturerName', // BLE
    ];
    for (const k of keys) assert.ok(k in pm5fields, `missing ${k}`);
    assert.equal(pm5fields.csafeUnits.printable(1), 'Imperial');
    assert.equal(pm5fields.odometer.printable(1234), (1234).toLocaleString() + 'm');
});

test('no key is defined twice in pm5printables or pm5fields (the later copy would silently win)', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../lib/pm5-fields.js', import.meta.url), 'utf8');
    for (const name of ['pm5printables', 'pm5fields']) {
        const start = src.indexOf(`const ${name} = {`);
        const body = src.slice(start, src.indexOf('\n};', start));
        const keys = [...body.matchAll(/^    (\w+)\s*(?::|\()/gm)].map(m => m[1]);
        const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
        assert.deepEqual(dupes, [], `${name} defines ${dupes.join(', ')} twice`);
    }
});
