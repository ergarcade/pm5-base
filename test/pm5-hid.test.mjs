// Checks for the HID transport's framing, parsing and decoding, and for its
// listener cleanup against a fake device.
// No hardware, no DOM. The "recorded" replies were captured from monitor C
// over USB with internal-tools' hid-probe. connect*, workout: firmware 169,
// idle, so every live value is zero; connect1 and connect2 (status 0x11) were
// taken while those frames still ended in commands the PM5 rejects.
// rowing, rest: firmware 178, mid-interval (--dump, Dec 2026), checked
// against the standard commands in the same reply and BLE's stroke data.
//   node --test test/pm5-hid.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const {
    PM5HID, hidPaceSeconds, hidBuildFrame, hidParseFrame, hidParseResponse, hidDecode, hidProblem, hidFirstKey, hidEventType, HID_DECODERS,
    HID_CONNECT_FRAMES, HID_STROKE_FRAME, HID_WORKOUT_FRAME, hidErgNumberFrame, hidForceCurveStep, hidHeldWorkTime,
} = createRequire(import.meta.url)('../lib/pm5-hid.js');

const bytes = hex => hex.trim().split(/\s+/).map(h => parseInt(h, 16));
const decode = hex => hidDecode(hidParseResponse(bytes(hex)));

const RECORDED = {
    connect0: '01 91 07 16 02 05 65 02 a9 00 94 09 34 33 30 35 30 31 36 31 30 92 05 30 30 30 30 30 93 01 00 9b 05 00 00 00 00 24 9c 03 80 00 00 a4 01 00 ab 05 19 03 28 00 00 70 03 78 78 32',
    connect1: '11 7e 12 80 10 38 32 30 30 2d 30 30 30 33 37 32 2d 31 36 39 00 7e 1a 82 04 19 a8 ee ea 7e 28 9a 0a 02 65 00 a9 00 07 00 00 00 00',
    connect2: '11 7e 03 8a 01 00 7e 08 8b 01 01 7e 0d 94 01 00 7e 12 95 01 00 7e 1a ef 04 00 00 00 01 7e 1f ed 01 00',
    // Standard a0/a1 next to PM 0xA0/0xA3/0x6E, 21 s left in a 1:00 interval.
    rowing:   '09 a0 03 00 00 26 a1 03 9c 00 24 1a 20 a0 05 34 08 00 00 04 a3 05 18 06 00 00 03 6e 10 48 04 49 b5 00 88 0f 00 63 34 16 1b a9 24 ee 01',
    rest:     '09 1a 04 cf 02 3c 00',   // start of a 1:00 rest
    workout:  '81 a0 03 00 00 00 a1 03 00 00 24 a6 03 00 00 39 b4 03 00 00 58 a3 02 00 00 a7 03 00 00 54 b0 01 00 1a 21 c1 01 00 89 01 01 8d 01 00 8e 01 ff 9f 01 00 a0 05 00 00 00 00 00 a3 05 00 00 00 00 00 cf 02 00 00 7e 46 ed 01 00',
};

test('hidPaceSeconds halves CSAFE_GETPACE_CMD\'s sec/km into sec/500m (recorded)', () => {
    // Rower over USB, Jan 2027: raw pace next to the PM5's watts.
    for (const [raw, watts] of [[459, 29], [300, 104], [247, 185], [237, 210]]) {
        assert.ok(Math.abs(2.8 / (raw / 1000) ** 3 - watts) < 2, `raw ${raw} is sec/km at ${watts} W`);
    }
    assert.equal(hidPaceSeconds(247), 123.5);   // PM5 showed 2:03/500m
    assert.equal(hidPaceSeconds(0), 0);
});

test('hidBuildFrame adds start/stop flags and checksum, and byte-stuffs 0xf0-0xf3', () => {
    const f = hidBuildFrame([[0x7e, 1, 0xef]]);
    assert.equal(f.length, 120);
    // payload 7e 01 ef, checksum 7e^01^ef = 0x90; nothing to stuff
    assert.deepEqual([...f.slice(0, 6)], [0xf1, 0x7e, 0x01, 0xef, 0x90, 0xf2]);
    // 0xf1 inside the payload is stuffed as f3 01
    const g = hidBuildFrame([[0xf1]]);
    assert.deepEqual([...g.slice(0, 6)], [0xf1, 0xf3, 0x01, 0xf3, 0x01, 0xf2]);
});

test('hidParseFrame undoes hidBuildFrame and rejects a bad checksum', () => {
    const cmds = [[0x1a, 3, 0x6e, 1, 0], [0xf0, 0xf3]];
    assert.deepEqual(hidParseFrame(hidBuildFrame(cmds)), cmds.flat());
    const bad = hidBuildFrame([[0x91]]);
    bad[2] ^= 0xff;
    const warn = console.warn; console.warn = () => {};
    try { assert.equal(hidParseFrame(bad), null); } finally { console.warn = warn; }
    assert.equal(hidParseFrame(new Uint8Array([0x00, 0x91, 0xf2])), null);
});

test('hidParseResponse reads several sub-commands from one 0x1A wrapper', () => {
    const { status, cmds } = hidParseResponse(bytes(RECORDED.workout));
    assert.equal(status, 0x01);
    assert.deepEqual(cmds.get('pm:8e'), [0xff]);
    assert.deepEqual(cmds.get('pm:a0'), [0, 0, 0, 0, 0]);
    assert.deepEqual(cmds.get('pm:cf'), [0, 0]);
});

test('hidParseResponse corrects the 0x7E/0x7F length byte, which counts the bytes before it', () => {
    // In RECORDED.workout the trailing 0x7e wrapper's length byte is 0x46
    // (70) for 3 bytes of its own; 67 bytes of reply come before it.
    assert.deepEqual(hidParseResponse(bytes(RECORDED.workout)).cmds.get('pm:ed'), [0]);
    const { cmds } = hidParseResponse(bytes(RECORDED.connect2));
    assert.deepEqual([...cmds.keys()], ['pm:8a', 'pm:8b', 'pm:94', 'pm:95', 'pm:ef', 'pm:ed']);
    assert.deepEqual(cmds.get('pm:ef'), [0, 0, 0, 1]);
});

test('hidParseResponse returns no commands for a status-only (rejected) reply, and keeps only the state', () => {
    assert.equal(hidParseResponse([0x11]).cmds.size, 0);
    assert.equal(hidParseResponse([0x91]).status, 1); // rejected-frame and toggle bits dropped
    assert.equal(hidParseResponse(null), null);
});

test('hidDecode reads recorded connect-time replies', () => {
    assert.deepEqual(decode(RECORDED.connect0), {
        model: 5, firmwareVersion: '169', serial: '430501610', csafeId: '00000', csafeUnits: 0,
        odometer: 0, errorCode: 128, program: 0, userWeight: 793, userWeightUnit: 40, userAge: 0,
        userGender: 0, maxRxFrame: 120, maxTxFrame: 120, minInterframe: 50,
    });
    // 0x7E replies are MSB-first: the HW address is the USB serial number,
    // and the SW revision matches the firmware string.
    const c1 = decode(RECORDED.connect1);
    assert.equal(c1.fwExeVersion, '8200-000372-169');
    assert.equal(c1.hwAddress, 430501610);
    assert.equal(c1.pmBaseSwRevision, 169);
    assert.equal(decode(RECORDED.connect2).ergMachineType, 0);
});

test('hidDecode reads the recorded workout reply', () => {
    assert.deepEqual(decode(RECORDED.workout), {
        workTime: 0, workDistance: 0, pace: 0, power: 0, calories: 0, cadence: 0, heartRate: 0,
        dragFactor: 0, workoutType: 1, workoutState: 0, intervalType: 255, intervalCount: 0,
        displayTime: 0, displayDistance: 0, restTime: 0, ergMachineType: 0,
    });
});

test('hidDecode scales and orders multi-byte values (synthetic replies)', () => {
    const d = Object.fromEntries(Object.entries(HID_DECODERS).map(([k, [, decode]]) => [k, decode]));
    assert.deepEqual(d['a0']([1, 2, 3]), { workTime: 3723 });
    assert.ok(Math.abs(d['pm:a0']([0x10, 0x27, 0, 0, 0x05]).displayTime - 100.05) < 1e-9); // (10000 + 5) x 0.01 s
    assert.ok(Math.abs(d['pm:a3']([0xe8, 0x03, 0, 0, 0x07]).displayDistance - 100.7) < 1e-9);     // (1000 + 7) x 0.1 m
});

test('hidDecode reads a recorded mid-interval reply: PM time counts down, stroke stats are LSB-first', () => {
    const near = (a, b, k) => assert.ok(Math.abs(a - b) < 1e-9, `${k}: ${a} != ${b}`);
    const r = decode(RECORDED.rowing);
    assert.equal(r.workTime, 38);         // standard: elapsed
    assert.equal(r.workDistance, 156);
    const want = {
        displayTime: 21.04, displayDistance: 156.3,  // PM: time left, metres to 0.1
        strokeDistance: 10.96, driveTime: 0.73, strokeRecoveryTime: 1.81, driveLength: 1.36, strokeCount: 15,
        peakDriveForce: 134.11, impulseDriveForce: 69.34, averageDriveForce: 93.85, workPerStroke: 494,
    };
    for (const [k, v] of Object.entries(want)) near(r[k], v, k);
    // Impulse (lbf·s) has no BLE twin; it should be about average force x drive time.
    assert.ok(Math.abs(r.impulseDriveForce - r.averageDriveForce * r.driveTime) < 2);
    assert.deepEqual(decode(RECORDED.rest), { restTime: 60 }); // whole seconds
});

test('hidDecode skips a reply shorter than its decoder needs, warning once per key', () => {
    const warnings = [];
    const warn = console.warn; console.warn = msg => warnings.push(msg);
    try {
        // 0x1A 0xA0 (work time) with 2 bytes instead of 5, next to a good 0x8E.
        const short = { status: 1, cmds: new Map([['pm:a0', [1, 2]], ['pm:8e', [3]]]) };
        assert.deepEqual(hidDecode(short), { intervalType: 3 });
        assert.deepEqual(hidDecode(short), { intervalType: 3 });
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /pm:a0 reply is 2 bytes, expected at least 5/);
    } finally { console.warn = warn; }
});

test('text replies and 0x94 decode at any non-empty length', () => {
    assert.deepEqual(decode('11 7e 03 94 01 00'), { screenContentVersion: 0 });
    assert.deepEqual(decode('01 94 03 34 33 30'), { serial: '430' });
});

// Reply data length of every command the frames send (spec, or as seen
// on hardware where they differ).
const REPLY_LEN = {
    '91': 7, '94': 9, '92': 5, '93': 1, '9b': 5, '9c': 3, 'a4': 1, 'ab': 5, '70': 3,
    'a0': 3, 'a1': 3, 'a6': 3, 'b4': 3, 'a3': 2, 'a7': 3, 'b0': 1, '81': 0,
    'pm:80': 16, 'pm:82': 4, 'pm:9a': 10,
    'pm:8a': 1, 'pm:8b': 1, 'pm:94': 16, 'pm:95': 1, 'pm:ef': 4, 'pm:ed': 1, 'pm:50': 1,
    'pm:bf': 1, 'pm:c1': 1, 'pm:89': 1, 'pm:8d': 1, 'pm:8e': 1, 'pm:9f': 1, 'pm:a0': 5, 'pm:a3': 5, 'pm:cf': 2,
    'pm:6e': 16, 'pm:c9': 2, 'pm:6b': 33,
    'pm:b6': 1, 'pm:b7': 1, 'pm:b8': 1, 'pm:c3': 1, 'pm:84': 5, 'pm:ea': 7,
};

// Commands that answered on the PM5. Heart rate isn't checked yet and must
// not be sent (see lib/pm5-hid.js "Request frames").
const CONFIRMED = new Set([
    '91', '94', '92', '93', '9b', '9c', 'a4', 'ab', '70', 'a0', 'a1', 'a6', 'b4', 'a3', 'a7', 'b0',
    'pm:89', 'pm:8d', 'pm:bf', 'pm:c1', 'pm:8e', 'pm:9f', 'pm:a0', 'pm:a3', 'pm:cf', 'pm:c9', 'pm:6e', 'pm:6b',
    'pm:ed', 'pm:80', 'pm:82', 'pm:9a', 'pm:8a', 'pm:8b', 'pm:95', 'pm:94', 'pm:ef', 'pm:50',
]);

// Response keys a request frame asks for, in order, plus its reply size.
function analyse(frame) {
    const keys = [];
    let size = 2; // status + checksum
    for (const cmd of frame) {
        if ([0x1a, 0x7e, 0x7f].includes(cmd[0])) {
            size += 2;
            for (let i = 2; i < cmd.length;) {
                const key = `pm:${cmd[i].toString(16)}`;
                const long = cmd[i] < 0x80;            // long commands carry [len, data...]
                i += long ? 2 + cmd[i + 1] : 1;
                keys.push(key);
                size += 2 + REPLY_LEN[key];
            }
        } else {
            const key = cmd[0].toString(16);
            keys.push(key);
            size += 2 + REPLY_LEN[key];
        }
    }
    return { keys, size };
}

const FRAMES = {
    ...Object.fromEntries(HID_CONNECT_FRAMES.map((f, i) => [`connect${i}`, f])),
    ergNumber: hidErgNumberFrame(430501610),
    stroke: HID_STROKE_FRAME,
    workout: HID_WORKOUT_FRAME,
};

test('every frame is decodable and its request and reply fit one 120-byte report', () => {
    for (const [name, frame] of Object.entries(FRAMES)) {
        hidBuildFrame(frame); // throws RangeError if the request overflows
        const { keys, size } = analyse(frame);
        for (const k of keys) {
            assert.ok(k in REPLY_LEN, `${name}: no reply length for ${k}`);
            if (k === 'pm:6b') continue; // read by hidForceCurveStep, not a field
            assert.ok(k in HID_DECODERS, `${name}: no decoder for ${k}`);
            assert.ok(REPLY_LEN[k] >= HID_DECODERS[k][0], `${name}: ${k} spec length below decoder minimum`);
        }
        // Leave room for start/stop flags and some byte-stuffing.
        assert.ok(size <= 110, `${name}: reply ${size} bytes`);
    }
});

test('every frame sends only confirmed commands', () => {
    // A rejected command raises "Code 128" on the PM5's screen.
    for (const [name, frame] of Object.entries(FRAMES)) {
        const unverified = analyse(frame).keys.filter(k => !CONFIRMED.has(k));
        assert.deepEqual(unverified, [], `${name} sends unverified commands`);
    }
});

test('errorValue (0x1A 0xC9) is LSB-first: the recorded reply reads 128, as on the PM5 screen', () => {
    assert.deepEqual(decode('11 1a 04 c9 02 80 00'), { errorValue: 128 });
});

test('every decoder (sent, or heart rate waiting for a belt) emits only pm5fields keys', () => {
    const { pm5fields } = createRequire(import.meta.url)('../lib/pm5-fields.js');
    for (const [k, [, decode]] of Object.entries(HID_DECODERS)) {
        assert.ok(k in REPLY_LEN, `no reply length for ${k}`);
        assert.ok(REPLY_LEN[k] >= HID_DECODERS[k][0], `${k} spec length below decoder minimum`);
        for (const field of Object.keys(decode(new Array(REPLY_LEN[k]).fill(0)))) {
            assert.ok(field in pm5fields, `${k} -> ${field} missing from pm5fields`);
        }
    }
});

test('hidProblem flags a rejection and a non-zero error value, nothing else', () => {
    const problem = hex => hidProblem(hidParseResponse(bytes(hex)));
    // 0x11: bits 4-5 = 1, the PM5 rejected a command.
    assert.match(problem('11 1a 04 c9 02 00 00'), /rejected/);
    assert.match(problem('01 1a 04 c9 02 80 00'), /error value 128/);
    assert.equal(problem('01 1a 04 c9 02 00 00'), null);
    assert.equal(problem(RECORDED.workout), null); // status 0x81: toggle bit only
    assert.equal(hidProblem(null), null);
});

test('a 0x7E length byte that is already right (or corrupt) still parses, and never loops', { timeout: 1000 }, () => {
    // 4 reply bytes precede the wrapper, but its length byte (3) is correct.
    assert.deepEqual(hidParseResponse(bytes('01 91 02 aa bb 7e 03 ed 01 05')).cmds.get('pm:ed'), [5]);
    // Length runs past the end of the payload.
    assert.deepEqual(hidParseResponse(bytes('01 7e 09 ed 01')).cmds.get('pm:ed'), []);
});

test('hidFirstKey names the reply key a frame must contain', () => {
    assert.equal(hidFirstKey(HID_CONNECT_FRAMES[0]), '91');
    assert.equal(hidFirstKey(HID_CONNECT_FRAMES[1]), 'pm:80');
    assert.equal(hidFirstKey(HID_STROKE_FRAME), 'b4');
    assert.equal(hidFirstKey(hidErgNumberFrame(1)), 'pm:50');
});

test('a correct 0x7E length after a short prefix is kept, not "corrected" into a cut', () => {
    // 2 bytes precede the wrapper; its length (3) is already right. Corrected (1) would split ed's data.
    assert.deepEqual(hidParseResponse(bytes('01 b4 00 7e 03 ed 01 05')).cmds.get('pm:ed'), [5]);
    // The recorded quirk still wins where it applies (several 0x7E wrappers in a row).
    assert.deepEqual([...hidParseResponse(bytes(RECORDED.connect2)).cmds.keys()],
        ['pm:8a', 'pm:8b', 'pm:94', 'pm:95', 'pm:ef', 'pm:ed']);
});

test('hidEventType: stroke frame replies (even cut short) and stroke stats are strokes; workout replies are workouts', () => {
    const type = hex => hidEventType(hidParseResponse(bytes(hex)));
    assert.equal(type('01 b4 03 00 00 58 1a 03 bf 01 01'), 'stroke');
    assert.equal(type('01 b4 03 00 00 58'), 'stroke');            // cut before the 0x1A part
    assert.equal(type(RECORDED.workout), 'workout');              // has b4 too, but starts with a0
    // Stroke frame: power, then stroke state, stroke stats, force plot (empty) and error value.
    assert.equal(type('01 b4 03 00 00 58 1a 1c bf 01 01 6e 10 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 6b 01 00 c9 02 00 00'), 'stroke');
});

// One stroke's 0x6B reads via 0x1A, monitor C, firmware 178 (--dump, Dec
// 2026), read after the drive. The 4th says 0 bytes; the bytes after its
// count are stale and must be ignored.
const FORCE_READS = [
    '20 14 00 14 00 2c 00 54 00 54 00 62 00 71 00 77 00 77 00 7d 00 86 00 87 00 87 00 89 00 8e 00 8f 00',
    '20 8f 00 8f 00 92 00 8e 00 88 00 86 00 85 00 7f 00 7f 00 83 00 7b 00 77 00 77 00 73 00 74 00 71 00',
    '1c 6f 00 6b 00 6b 00 6d 00 64 00 5f 00 57 00 4c 00 40 00 32 00 23 00 13 00 07 00 06 00 00 74 00 71',
    '00 00 00 00 6b 00 6b 00 6d 00 64 00 5f 00 57 00 4c 00 40 00 32 00 23 00 13 00 07 00 06 74 00 71 00',
].map(bytes);
const FORCE_CURVE = [20, 20, 44, 84, 84, 98, 113, 119, 119, 125, 134, 135, 135, 137, 142, 143, 143, 143, 146, 142,
    136, 134, 133, 127, 127, 131, 123, 119, 119, 115, 116, 113, 111, 107, 107, 109, 100, 95, 87, 76, 64, 50, 35,
    19, 7, 6];

// Runs [strokeState, read] pairs through one curve; returns the finished curves.
const runCurve = (steps, curve = { values: [] }) =>
    steps.map(([state, read]) => hidForceCurveStep(curve, read, state)).filter(Boolean);
// A read of k points (values 1..k), like the PM5's count-then-values reply.
const pts = k => [k * 2, ...Array.from({ length: k }, (_, i) => [i + 1, 0]).flat()];

test('hidForceCurveStep joins a stroke\'s 0x6B reads and finishes at the empty one after the drive (recorded)', () => {
    const curve = { values: [] };
    const out = [[2, FORCE_READS[0]], [3, FORCE_READS[1]], [4, FORCE_READS[2]], [4, FORCE_READS[3]]]
        .map(([st, b]) => hidForceCurveStep(curve, b, st));
    assert.deepEqual(out.slice(0, 3), [null, null, null]);
    assert.deepEqual(out[3], FORCE_CURVE);
    assert.equal(Math.max(...out[3]), 146);  // lbf, a normal peak
    assert.deepEqual(curve.values, []);      // ready for the next stroke
    assert.equal(hidForceCurveStep(curve, FORCE_READS[3], 4), null); // nothing collected: no curve
    assert.equal(hidForceCurveStep(curve, undefined, 4), null);      // no 0x6B in the reply
});

test('hidForceCurveStep waits out an empty read mid-drive, in the dwell, or without a stroke state', () => {
    const curve = { values: [] };
    hidForceCurveStep(curve, FORCE_READS[0], 2);
    assert.equal(hidForceCurveStep(curve, FORCE_READS[3], 2), null);         // still driving
    hidForceCurveStep(curve, FORCE_READS[1], 2);
    assert.equal(hidForceCurveStep(curve, FORCE_READS[3], undefined), null); // reply cut before 0xBF
    hidForceCurveStep(curve, FORCE_READS[2], 3);
    assert.equal(hidForceCurveStep(curve, FORCE_READS[3], 3), null);         // dwell: last point still to come
    assert.deepEqual(hidForceCurveStep(curve, FORCE_READS[3], 4), FORCE_CURVE);
});

// Read sequences traced on monitor A (firmware 39, Jan 2027, --force-trace),
// one stroke-frame poll each; these used to give a 1-2 point curve.
test('hidForceCurveStep keeps the point that lands after an empty dwell read (traced)', () => {
    const steps = [[4, pts(0)], [2, pts(5)], [2, pts(6)], [2, pts(6)], [2, pts(13)], [2, pts(7)], [2, pts(6)],
        [3, pts(0)], [4, pts(1)], [4, pts(0)], [4, pts(0)]];
    assert.deepEqual(runCurve(steps).map(c => c.length), [44]);
});

test('hidForceCurveStep keeps points that land before strokeState says 2 (traced)', () => {
    const steps = [[2, pts(13)], [3, pts(3)], [4, pts(1)], [4, pts(0)],             // previous stroke
        [4, pts(0)], [4, pts(2)], [2, pts(6)], [2, pts(6)], [2, pts(13)], [2, pts(7)], [2, pts(6)],
        [3, pts(3)], [4, pts(1)], [4, pts(0)]];
    const curves = runCurve(steps);
    assert.deepEqual(curves.map(c => c.length), [17, 44]);
    assert.deepEqual(curves[1].slice(0, 3), [1, 2, 1]); // the two early points lead the curve
});

test('hidForceCurveStep finishes the last stroke when the piece ends (state back to 1)', () => {
    assert.deepEqual(runCurve([[2, pts(13)], [3, pts(5)], [1, pts(0)]]).map(c => c.length), [18]);
});

test('the workout frame asks for the distance shown (PM 0xA3)', () => {
    assert.ok(HID_WORKOUT_FRAME.some(c => c[0] === 0x1a && c.slice(2).includes(0xa3)));
});

test('hidHeldWorkTime keeps the time when a Just Row stops, not across workouts', () => {
    // Monitor C, Jan 2027: standard 0xA0 went 35, 37, then 0 while workoutState stayed 1.
    let last = 0;
    const seen = [[35, 1], [37, 1], [0, 1], [0, 1]].map(([t, s]) => (last = hidHeldWorkTime(last, t, s)));
    assert.deepEqual(seen, [35, 37, 37, 37]);
    assert.equal(hidHeldWorkTime(37, 0, 0), 0);   // waiting to begin: a new workout
    assert.equal(hidHeldWorkTime(37, 0, 10), 0);  // workout ended
    assert.equal(hidHeldWorkTime(0, 0, 1), 0);    // nothing to hold yet
    assert.equal(hidHeldWorkTime(37, 2, 1), 2);   // non-zero passes through
    assert.equal(hidHeldWorkTime(37, 0, undefined), 37); // reply cut short before the state: keep it
});

// An EventTarget that counts its listeners.
class CountingTarget extends EventTarget {
    listeners = 0;
    addEventListener(...args)    { this.listeners++; super.addEventListener(...args); }
    removeEventListener(...args) { this.listeners--; super.removeEventListener(...args); }
}

// Never replies to a query; report() sends one workout reply.
class FakeDevice extends CountingTarget {
    opened = false;
    async open()  { this.opened = true; }
    async close() { this.opened = false; }
    async sendReport() {}
    report() {
        const data = new DataView(Uint8Array.from(hidBuildFrame([bytes(RECORDED.workout)])).buffer);
        this.dispatchEvent(Object.assign(new Event('inputreport'), { reportId: PM5HID.REPORT_ID, data }));
    }
}

function fakeNavigator(t, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, 'navigator', original) : delete globalThis.navigator);
}

// Like the browser, hands back the same device on every connect.
function fakeHid(t) {
    const device = new FakeDevice();
    const hid = new CountingTarget();
    hid.requestDevice = async () => [device];
    fakeNavigator(t, { hid });
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    return { device, hid };
}

// connect(), skipping the 2 s wait for each unanswered query.
async function connect(t, monitor) {
    let done = false;
    const connecting = monitor.connect().finally(() => { done = true; });
    while (!done) {
        await new Promise(setImmediate);
        if (!done) t.mock.timers.tick(2000);
    }
    return connecting;
}

for (const reuse of [false, true]) {
    test(`one report gives one event after reconnecting (${reuse ? 'same' : 'new'} PM5HID)`, async t => {
        const { device, hid } = fakeHid(t);
        let events = 0;
        const build = () => {
            const m = new PM5HID();
            m.addEventListener('workout', () => events++);
            return m;
        };
        let monitor = build();
        for (let i = 0; i < 3; i++) {
            if (i && !reuse) monitor = build();
            await connect(t, monitor);
            events = 0;
            device.report();
            assert.equal(events, 1, `connection ${i + 1}`);
            monitor.disconnect();
            device.report();
            assert.equal(events, 1, 'no events once disconnected');
            assert.deepEqual([device.listeners, hid.listeners], [0, 0]);
        }
    });
}

test('unplugging fires disconnected once and leaves no listeners', async t => {
    const { device, hid } = fakeHid(t);
    const monitor = new PM5HID();
    let disconnects = 0;
    monitor.addEventListener('disconnected', () => disconnects++);
    await connect(t, monitor);

    const unplug = d => hid.dispatchEvent(Object.assign(new Event('disconnect'), { device: d }));
    unplug(new FakeDevice()); // some other HID device
    assert.equal(disconnects, 0);
    unplug(device);
    unplug(device);
    assert.equal(disconnects, 1);
    assert.equal(monitor.connected(), false);
    assert.deepEqual([device.listeners, hid.listeners], [0, 0]);
});

test('disconnect() without Web HID still fires disconnected', async t => {
    fakeNavigator(t, {}); // Firefox, Safari
    const monitor = new PM5HID();
    let disconnects = 0;
    monitor.addEventListener('disconnected', () => disconnects++);
    await assert.rejects(monitor.connect());
    monitor.disconnect();
    assert.equal(disconnects, 1);
});

test('disconnect() from a disconnected handler fires no second event', async t => {
    fakeHid(t);
    const monitor = new PM5HID();
    let disconnects = 0;
    monitor.addEventListener('disconnected', () => { disconnects++; monitor.disconnect(); });
    for (const want of [1, 2]) { // and again after reconnecting
        await connect(t, monitor);
        monitor.disconnect();
        assert.equal(disconnects, want);
    }
});

test('disconnect() while the picker is open cancels the connection', async t => {
    const { device } = fakeHid(t);
    const monitor = new PM5HID();
    const seen = [];
    for (const type of ['connecting', 'connected', 'disconnected']) monitor.addEventListener(type, () => seen.push(type));
    const connecting = connect(t, monitor);
    monitor.disconnect();
    await connecting;
    assert.deepEqual(seen, ['connecting', 'disconnected']);
    assert.equal(device.opened, false);
});

test('disconnect() from a connected handler ends quietly, with no events after', async t => {
    const { device, hid } = fakeHid(t);
    const monitor = new PM5HID();
    let events = 0;
    monitor.addEventListener('workout', () => events++);
    monitor.addEventListener('connected', () => monitor.disconnect());
    await connect(t, monitor); // used to reject with a TypeError
    device.report();
    assert.equal(events, 0);
    assert.equal(monitor.connected(), false);
    assert.equal(hid.listeners, 0);
});
