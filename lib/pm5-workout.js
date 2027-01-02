'use strict';

/*
 * Programs a workout on the PM5 over Bluetooth, leaving it on the "prepare to
 * row" screen:
 *
 *  await programWorkout(monitor, [{ time: 60, rest: 30 }, { distance: 200, rest: 60, pace: 120 }]);
 *  await programWorkout(monitor, { distance: 5000, split: 1000 });
 *  await programWorkout(monitor, { time: 1200 });
 *
 * Without a `split`, a piece gets five equal ones (or as few as the minimum
 * split allows). Whole seconds and metres; `pace` is the target in seconds per 500 m.
 * A list is always sent as variable intervals, even when they're all equal:
 * the PM5's fixed-interval type repeats until stopped.
 *
 * Bluetooth only: the PM5 refuses these commands over USB without a Concept2
 * password (docs/hid.md). Load after pm5-ble.js and pm5-hid.js.
 *
 * Byte layouts are the spec's "Proprietary CSAFE Workout Configuration"
 * examples, limits its Table 19.
 */

const WORKOUT_MAX_COUNT = 50; // splits, and intervals

function workoutBytes(n, size) {
    return Array.from({ length: size }, (_, i) => Math.floor(n / 256 ** (size - 1 - i)) % 256);
}

function workoutCheck(name, value, min, max) {
    if (!Number.isInteger(value) || value < min || value > max)
        throw new RangeError(`${name} must be a whole number from ${min} to ${max}, got ${value}`);
}

// Time goes as 0.01 s, distance as metres, behind a byte saying which.
function workoutDuration(command, isTime, n) {
    return [command, 5, ...(isTime ? [0x00, ...workoutBytes(n * 100, 4)] : [0x80, ...workoutBytes(n, 4)])];
}

// Checks a piece or interval has one of time/distance, within limits, and
// nothing unexpected. Returns whether it's timed.
function workoutIsTimed(piece, what, extras, maxTime) {
    const unknown = Object.keys(piece ?? {}).filter(k => !['time', 'distance', ...extras].includes(k));
    if (unknown.length) throw new RangeError(`${what}: ${unknown.join(', ')} not supported`);
    const isTime = piece?.time !== undefined;
    if (isTime === (piece?.distance !== undefined)) throw new RangeError(`${what} needs either time or distance`);
    if (isTime) workoutCheck(`${what} time`, piece.time, 20, maxTime);
    else workoutCheck(`${what} distance`, piece.distance, 100, 999999);
    return isTime;
}

const WORKOUT_CONFIGURE = [0x14, 1, 1];
const WORKOUT_PREPARE_TO_ROW = [0x13, 2, 1, 1];

function workoutInterval(interval, i) {
    const what = `Interval ${i + 1}`;
    const isTime = workoutIsTimed(interval, what, ['rest', 'pace'], 359999);
    const { time, distance, rest = 0, pace } = interval;
    workoutCheck(`${what} rest`, rest, 0, 595);
    if (pace !== undefined && !(pace > 0 && pace < 3600))
        throw new RangeError(`${what} pace must be seconds per 500 m, got ${pace}`);
    return [
        0x18, 1, i,
        ...(i === 0 ? [0x01, 1, 8] : []),  // workout type: variable interval
        0x17, 1, isTime ? 0 : 1,
        ...workoutDuration(0x03, isTime, isTime ? time : distance),
        0x04, 2, ...workoutBytes(rest, 2),
        ...(pace === undefined ? [] : [0x06, 4, ...workoutBytes(Math.round(pace * 100), 4)]),
        ...WORKOUT_CONFIGURE,
    ];
}

function workoutPiece(piece) {
    const isTime = workoutIsTimed(piece, 'Workout', ['split'], 35999);
    const total = isTime ? piece.time : piece.distance;
    const minSplit = isTime ? 20 : 100;
    const { split = Math.max(minSplit, Math.ceil(total / 5)) } = piece;
    workoutCheck('Split', split, minSplit, total);
    if (Math.ceil(total / split) > WORKOUT_MAX_COUNT) throw new RangeError(`More than ${WORKOUT_MAX_COUNT} splits`);
    return [
        // Fixed time or distance, with splits. The no-splits types (4 and 2)
        // are accepted but put a "workouttype is invalid" error on screen.
        0x01, 1, isTime ? 5 : 3,
        ...workoutDuration(0x03, isTime, total),
        ...workoutDuration(0x05, isTime, split),
        ...WORKOUT_CONFIGURE,
    ];
}

// The CSAFE frames for a workout, each a command list for PM5.csafe().
// Throws a RangeError if the PM5 couldn't take it.
function workoutFrames(workout) {
    const isList = Array.isArray(workout);
    if (isList) workoutCheck('Interval count', workout.length, 1, WORKOUT_MAX_COUNT);
    const parts = [...(isList ? workout.map(workoutInterval) : [workoutPiece(workout)]), WORKOUT_PREPARE_TO_ROW];

    // Fill each frame with whole parts. 120 bytes, less 2 flags, a checksum
    // (2 if stuffed) and the 2-byte wrapper; bytes 0xf0-0xf3 are sent as two.
    const room = 114;
    const size = bytes => bytes.reduce((n, b) => n + (b >= 0xf0 && b <= 0xf3 ? 2 : 1), 0);
    const bodies = [[]];
    for (const part of parts) {
        if (size(bodies.at(-1)) + size(part) > room) bodies.push([]);
        bodies.at(-1).push(...part);
    }
    return bodies.map(body => [[0x76, body.length, ...body]]);
}

async function programWorkout(monitor, workout) {
    const frames = workoutFrames(workout);
    if (!monitor.csafe) throw new Error('Programming a workout needs a Bluetooth connection');
    const state = (await monitor.csafe([[0x1a, 1, 0x8d]])).cmds.get('pm:8d')?.[0];
    if (state >= 1 && state <= 9) throw new Error('A workout is already under way on the PM5');
    for (const frame of frames) {
        const reply = await monitor.csafe(frame);
        if (!reply.cmds.get('76')?.length) throw new Error('The PM5 ignored the workout');
    }
}

// Export shim for the node tests; a no-op in the browser.
if (typeof module !== 'undefined') {
    module.exports = { workoutFrames, programWorkout };
}
