// Programming workouts. No Bluetooth needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { workoutFrames, programWorkout } = require('../lib/pm5-workout.js');
const { hidBuildFrame, hidParseFrame } = require('../lib/pm5-hid.js');
const bytes = s => s.trim().split(/\s+/).map(x => parseInt(x, 16));

test('single pieces match the spec examples', () => {
    assert.deepEqual(workoutFrames({ distance: 2000, split: 400 }),
        [[bytes('76 18 01 01 03 03 05 80 00 00 07 D0 05 05 80 00 00 01 90 14 01 01 13 02 01 01')]]);
    assert.deepEqual(workoutFrames({ time: 1200, split: 240 }),
        [[bytes('76 18 01 01 05 03 05 00 00 01 D4 C0 05 05 00 00 00 5D C0 14 01 01 13 02 01 01')]]);
});

// Never the no-splits types (2 and 4): a PM5 accepts them, then shows an error.
test('without a split, five equal ones, no shorter than the minimum', () => {
    const same = (a, b) => assert.deepEqual(workoutFrames(a), workoutFrames(b));
    same({ distance: 5000 }, { distance: 5000, split: 1000 });
    same({ time: 1800 }, { time: 1800, split: 360 });
    same({ distance: 5001 }, { distance: 5001, split: 1001 });
    same({ distance: 100 }, { distance: 100, split: 100 });
    same({ time: 30 }, { time: 30, split: 20 });
});

test("intervals with target paces match the spec's v500m/1:00r...4 example", () => {
    const pace = 100;
    assert.deepEqual(workoutFrames([{ distance: 500, rest: 60, pace }, { time: 180, pace }, { distance: 1000, pace }, { time: 300, rest: 120, pace }]),
        [[bytes(`76 6F 18 01 00 01 01 08 17 01 01 03 05 80 00 00 01 F4 04 02 00 3C 06 04 00 00 27 10 14 01 01
            18 01 01 17 01 00 03 05 00 00 00 46 50 04 02 00 00 06 04 00 00 27 10 14 01 01
            18 01 02 17 01 01 03 05 80 00 00 03 E8 04 02 00 00 06 04 00 00 27 10 14 01 01
            18 01 03 17 01 00 03 05 00 00 00 75 30 04 02 00 78 06 04 00 00 27 10 14 01 01 13 02 01 01`)]]);
});

// Both frames were accepted by monitor B (Jan 2027).
test('six intervals: the two frames a PM5 accepted', () => {
    const frames = workoutFrames([{ time: 60, rest: 30 }, { distance: 200, rest: 30 }, { time: 80, rest: 30 },
        { distance: 300, rest: 30 }, { time: 100, rest: 30 }, { distance: 400, rest: 30 }]);
    assert.deepEqual(frames, [
        [bytes(`76 67 18 01 00 01 01 08 17 01 00 03 05 00 00 00 17 70 04 02 00 1e 14 01 01
            18 01 01 17 01 01 03 05 80 00 00 00 c8 04 02 00 1e 14 01 01 18 01 02 17 01 00 03 05 00 00 00 1f 40 04 02 00 1e 14 01 01
            18 01 03 17 01 01 03 05 80 00 00 01 2c 04 02 00 1e 14 01 01 18 01 04 17 01 00 03 05 00 00 00 27 10 04 02 00 1e 14 01 01`)],
        [bytes('76 18 18 01 05 17 01 01 03 05 80 00 00 01 90 04 02 00 1e 14 01 01 13 02 01 01')],
    ]);
});

test('50 intervals full of stuffed bytes still fit their frames', () => {
    // 0xf0f0 m: two stuffed bytes; rest 0xf0: one.
    const frames = workoutFrames(Array.from({ length: 50 }, () => ({ distance: 0xf0f0, rest: 0xf0, pace: 120 })));
    for (const f of frames) assert.deepEqual(hidParseFrame(hidBuildFrame(f)), f.flat());
});

test('refuses what the PM5 would', () => {
    const bad = [[], undefined, {}, { time: 60, distance: 100 }, { time: 19 }, { time: 36000 }, { distance: 99 }, { distance: 1e6 },
        { distance: 500.5 }, { time: '60' }, { distance: 2000, split: 2001 }, { distance: 2000, split: 50 }, { distance: 5100, split: 100 },
        { distance: 2000, pace: 120 }, [{ time: 60, rest: 596 }], [{ time: 60, rest: -1 }], [{ time: 60, pace: 0 }],
        [{ time: 60, split: 20 }], [{ rest: 60 }], [null], Array(51).fill({ time: 60 })];
    for (const w of bad) assert.throws(() => workoutFrames(w), RangeError, JSON.stringify(w));
});

// A monitor answering the state read with `state`, and workouts with `ack`.
function fake(state, ack = [0x18]) {
    const sent = [];
    return { sent, csafe: async commands => {
        sent.push(commands);
        return { cmds: new Map(commands[0][0] === 0x1a ? [['pm:8d', [state]]] : [['76', ack]]) };
    } };
}

test('programWorkout checks the state, then sends every frame in order', async () => {
    const m = fake(0);
    const workout = Array(6).fill({ time: 60, rest: 30 });
    await programWorkout(m, workout);
    assert.deepEqual(m.sent, [[[0x1a, 1, 0x8d]], ...workoutFrames(workout)]);
});

test('programWorkout sends nothing when it cannot work', async () => {
    const rowing = fake(1);
    await assert.rejects(programWorkout(rowing, { time: 60 }), /under way/);
    assert.equal(rowing.sent.length, 1);
    const idle = fake(0);
    await assert.rejects(programWorkout(idle, { time: 1 }), RangeError);
    assert.equal(idle.sent.length, 0);
    await assert.rejects(programWorkout({}, { time: 60 }), /needs a Bluetooth/);
    await assert.rejects(programWorkout(fake(0, []), { time: 60 }), /ignored/);
});
