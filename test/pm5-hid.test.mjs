// Pure-data checks for the HID transport's framing, parsing and decoding.
// No hardware, no DOM. The "recorded" replies were captured from a PM5
// (firmware 8200-000372-169) over USB with internal-tools' hid-probe, idle
// and not attached to an erg, so every live value is zero. connect1 and
// connect2 (status 0x11) were taken while those frames still ended in
// commands the PM5 rejects.
//   node --test test/pm5-hid.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const {
    hidPaceSeconds, hidBuildFrame, hidParseFrame, hidParseResponse, hidDecode, hidProblem, hidFirstKey, hidEventType, HID_DECODERS,
    HID_CONNECT_FRAMES, HID_STROKE_FRAME, HID_WORKOUT_FRAME, HID_ROTATING_FRAMES, hidErgNumberFrame,
} = createRequire(import.meta.url)('../lib/pm5-hid.js');

const bytes = hex => hex.trim().split(/\s+/).map(h => parseInt(h, 16));
const decode = hex => hidDecode(hidParseResponse(bytes(hex)));

const RECORDED = {
    connect0: '01 91 07 16 02 05 65 02 a9 00 94 09 34 33 30 35 30 31 36 31 30 92 05 30 30 30 30 30 93 01 00 9b 05 00 00 00 00 24 9c 03 80 00 00 a4 01 00 ab 05 19 03 28 00 00 70 03 78 78 32',
    connect1: '11 7e 12 80 10 38 32 30 30 2d 30 30 30 33 37 32 2d 31 36 39 00 7e 1a 82 04 19 a8 ee ea 7e 28 9a 0a 02 65 00 a9 00 07 00 00 00 00',
    connect2: '11 7e 03 8a 01 00 7e 08 8b 01 01 7e 0d 94 01 00 7e 12 95 01 00 7e 1a ef 04 00 00 00 01 7e 1f ed 01 00',
    workout:  '81 a0 03 00 00 00 a1 03 00 00 24 a6 03 00 00 39 b4 03 00 00 58 a3 02 00 00 a7 03 00 00 54 b0 01 00 1a 21 c1 01 00 89 01 01 8d 01 00 8e 01 ff 9f 01 00 a0 05 00 00 00 00 00 a3 05 00 00 00 00 00 cf 02 00 00 7e 46 ed 01 00',
};

test('hidPaceSeconds passes the raw CSAFE_GETPACE_CMD value through unscaled (1 sec/500m lsb)', () => {
    assert.equal(hidPaceSeconds(0), 0);
    assert.equal(hidPaceSeconds(237), 237); // ~3:57/500m, seen in a real recording
    assert.equal(hidPaceSeconds(90), 90);   // world-record-ish pace, plausible whole-second value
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
        elapsedTime: 0, distance: 0, restTime: 0, ergMachineType: 0,
    });
});

test('hidDecode scales and orders multi-byte values (synthetic replies)', () => {
    const d = Object.fromEntries(Object.entries(HID_DECODERS).map(([k, [, decode]]) => [k, decode]));
    assert.deepEqual(d['a0']([1, 2, 3]), { workTime: 3723 });
    assert.ok(Math.abs(d['pm:a0']([0x10, 0x27, 0, 0, 0]).elapsedTime - 100) < 1e-9); // 10000 x 0.01 s, LSB-first
    assert.ok(Math.abs(d['pm:a3']([0xe8, 0x03, 0, 0, 0]).distance - 100) < 1e-9);    // 1000 x 0.1 m
    assert.deepEqual(d['pm:ec']([0x03, 0xe8]), { flywheelSpeed: 1000 });              // MSB-first
    assert.ok(Math.abs(d['pm:a8']([0, 0, 0x2f, 0x44]).currentPace - 121) < 1e-9);    // 12100 x 0.01 s
    assert.ok(Math.abs(d['pm:e8']([0, 0, 0, 0x75, 0x30]).workoutDuration - 300) < 1e-9); // time, 0.01 s
    assert.equal(d['pm:e8']([0x80, 0, 0, 0x07, 0xd0]).workoutDuration, 2000);        // distance, metres
    assert.equal(d['pm:c2']([0x3f, 0xc0, 0, 0]).encoderPeriod, 1.5);                  // big-endian float
    assert.equal(d['pm:85']([9, 5, 1, 12, 18, 0x07, 0xea]).dateTime, '2026-12-18 9:05 PM');
    const s = d['pm:6e']([0x02, 0x58, 0x50, 0x00, 0x96, 0x8c, 0x00, 0x2a, 0x0f, 0xa0, 0, 0, 0x07, 0xd0, 0x03, 0xe8]);
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
    near(s.strokeDistance, 6); near(s.driveTime, 0.8); near(s.strokeRecoveryTime, 1.5);
    near(s.driveLength, 1.4); near(s.peakDriveForce, 400); near(s.averageDriveForce, 200);
    near(s.workPerStroke, 100);
    assert.equal(s.strokeCount, 42);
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
    'pm:80': 16, 'pm:81': 16, 'pm:82': 4, 'pm:83': 4, 'pm:9a': 10, 'pm:9d': 1,
    'pm:8a': 1, 'pm:8b': 1, 'pm:8c': 1, 'pm:94': 16, 'pm:95': 1, 'pm:ef': 4, 'pm:eb': 1, 'pm:ed': 1,
    'pm:52': 10, 'pm:54': 5, 'pm:55': 8, 'pm:56': 5, 'pm:57': 7, 'pm:50': 1,
    'pm:bf': 1, 'pm:ec': 2, 'pm:a8': 4, 'pm:a9': 4, 'pm:aa': 4, 'pm:b3': 1, 'pm:c0': 1, 'pm:c2': 4, 'pm:c7': 4,
    'pm:c1': 1, 'pm:89': 1, 'pm:8d': 1, 'pm:8e': 1, 'pm:9f': 1, 'pm:a0': 5, 'pm:a3': 5, 'pm:cf': 2,
    'pm:af': 4, 'pm:b0': 4, 'pm:b1': 4, 'pm:b2': 4, 'pm:b5': 1, 'pm:a4': 4, 'pm:a1': 4, 'pm:a5': 4,
    'pm:e8': 5, 'pm:e9': 4, 'pm:be': 4,
    'pm:ab': 4, 'pm:ac': 4, 'pm:ad': 4, 'pm:ae': 4, 'pm:b4': 1, 'pm:b9': 4, 'pm:ba': 4, 'pm:bb': 4, 'pm:bc': 4,
    'pm:6e': 16, 'pm:a2': 4, 'pm:a6': 2, 'pm:a7': 4, 'pm:bd': 4, 'pm:b6': 1, 'pm:b7': 1, 'pm:b8': 1,
    'pm:c3': 1, 'pm:93': 1, 'pm:8f': 1, 'pm:86': 3,
    'pm:97': 1, 'pm:84': 5, 'pm:ea': 7, 'pm:85': 7, 'pm:92': 1, 'pm:c8': 1, 'pm:c9': 2,
    'pm:ca': 1, 'pm:cb': 1, 'pm:cc': 1, 'pm:cd': 4, 'pm:99': 6,
};

// Commands that answered on the PM5. The rest are unverified and must not
// be sent (see lib/pm5-hid.js "Request frames").
const CONFIRMED = new Set([
    '91', '94', '92', '93', '9b', '9c', 'a4', 'ab', '70', 'a0', 'a1', 'a6', 'b4', 'a3', 'a7', 'b0',
    'pm:89', 'pm:8d', 'pm:bf', 'pm:c1', 'pm:8e', 'pm:9f', 'pm:a0', 'pm:a3', 'pm:cf', 'pm:c9', 'pm:6e',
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
    ...Object.fromEntries(HID_ROTATING_FRAMES.map((f, i) => [`rotating${i}`, f])),
};

test('every frame is decodable and its request and reply fit one 120-byte report', () => {
    for (const [name, frame] of Object.entries(FRAMES)) {
        hidBuildFrame(frame); // throws RangeError if the request overflows
        const { keys, size } = analyse(frame);
        for (const k of keys) {
            assert.ok(k in REPLY_LEN, `${name}: no reply length for ${k}`);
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

test('every decoder (sent or waiting for live verification) emits only pm5fields keys', () => {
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
    // Rotating frame: stroke stats + error value (recorded, firmware 178).
    assert.equal(type('01 1a 16 6e 10 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 c9 02 00 00'), 'stroke');
});
