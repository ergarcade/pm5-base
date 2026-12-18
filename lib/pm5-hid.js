// Standard CSAFE_GETPACE_CMD (0xA6) reports Stroke Pace at 1 sec/500m
// resolution (CSAFE spec Appendix B, "Time and Distance Displayed" -- pace is
// 1sec resolution, unlike the PM-specific BLE additional-status pace fields,
// which are a *different* command (CSAFE_PM_GET_STROKE_500MPACE) with a
// 0.01 sec lsb). No scaling needed here -- confirmed against recorded HID
// workouts by cross-checking the raw value against Watts = 2.8/pace^3 (pace
// in sec/meter), which matched 1:1.
function hidPaceSeconds(raw) {
    return raw;
}

// ── CSAFE framing (pure, exported for tests and the internal-tools HID probe) ──

const HID_REPORT_SIZE = 120;  // HID report payload size (excludes report ID byte)
const HID_START_FLAG  = 0xf1;
const HID_STOP_FLAG   = 0xf2;
const HID_STUFF_FLAG  = 0xf3;
// Wrappers whose payload is a list of PM sub-commands rather than plain data:
// SETUSERCFG1, GETPMCFG, GETPMDATA.
const HID_PM_WRAPPERS = [0x1a, 0x7e, 0x7f];

// commands: array of byte arrays, concatenated into one frame.
function hidBuildFrame(commands) {
    const payload = commands.flat();
    let checksum = 0;
    for (const b of payload) checksum ^= b;
    payload.push(checksum);

    const stuffed = [];
    for (const b of payload) {
        if (b >= 0xf0 && b <= 0xf3) stuffed.push(HID_STUFF_FLAG, b - 0xf0);
        else stuffed.push(b);
    }

    const frame = new Uint8Array(HID_REPORT_SIZE);
    frame[0] = HID_START_FLAG;
    frame.set(stuffed, 1);
    frame[stuffed.length + 1] = HID_STOP_FLAG;
    return frame;
}

// Returns the unstuffed payload without checksum, or null if malformed.
function hidParseFrame(data) {
    if (data[0] !== HID_START_FLAG) return null;
    const stopIdx = data.indexOf(HID_STOP_FLAG, 1);
    if (stopIdx < 0) return null;

    const out = [];
    for (let i = 1; i < stopIdx; i++) {
        out.push(data[i] === HID_STUFF_FLAG ? data[++i] + 0xf0 : data[i]);
    }

    let chk = 0;
    for (const b of out) chk ^= b;
    if (chk !== 0) { console.warn('PM5HID: checksum mismatch'); return null; }

    return out.slice(0, -1);
}

// Response frame payload (after hidParseFrame):
//   byte 0:  status: bits 0-3 the PM's CSAFE state (kept), bits 4-5 the
//            frame's status (0x10 = a command was rejected), bit 7 a
//            frame toggle
//   byte 1+: command responses, each:
//     standard:     [cmd] [data_len] [data...]            -> key 'a0'
//     PM wrapper:   [0x1a|0x7e|0x7f] [total_len]
//                     then repeated [pm_cmd] [data_len] [data...] -> key 'pm:ed'
// The usable length of a 0x7E/0x7F wrapper whose data starts at `i`: the
// quirk-corrected one or the raw one, whichever is non-empty and ends exactly
// on a sub-command boundary within the payload. Neither: the corrected one if
// it isn't negative, else the raw one (the old behaviour, clipped later).
function hidPmLength(payload, i, raw, prefix) {
    const fits = len => {
        if (len <= 0 || i + len > payload.length) return false;
        let j = i;
        while (j < i + len) j += 2 + (payload[j + 1] ?? 0);
        return j === i + len;
    };
    const corrected = raw - prefix;
    if (fits(corrected)) return corrected;
    if (fits(raw)) return raw;
    return corrected >= 0 ? corrected : raw;
}

function hidParseResponse(payload) {
    if (!payload?.length) return null;
    const status   = payload[0] & 0x0f;
    // Bits 4-5 = 1: the PM5 rejected a command in this frame (seen on
    // hardware on the rejected frame's own reply; the spec says "previous").
    const rejected = (payload[0] & 0x30) === 0x10;
    const cmds     = new Map();
    let i = 1;

    while (i < payload.length) {
        const at  = i;
        const cmd = payload[i++];
        let   len = payload[i++];
        if (HID_PM_WRAPPERS.includes(cmd)) {
            // Firmware quirk (PM5, seen on hardware): the 0x7E/0x7F length byte
            // also counts every response byte before the wrapper (status
            // excluded), so it is only right when the wrapper comes first.
            // 0x1A's length byte is correct. In case a firmware reports it
            // correctly, use whichever reading (corrected first) spans whole
            // sub-commands exactly; never step backwards, which would loop.
            if (cmd !== 0x1a) len = hidPmLength(payload, i, len, at - 1);
            const end = Math.min(i + len, payload.length);
            while (i < end) {
                const pmCmd   = payload[i++];
                const dataLen = payload[i++];
                cmds.set(`pm:${pmCmd.toString(16)}`, payload.slice(i, i + dataLen));
                i += dataLen;
            }
            i = end;
        } else {
            cmds.set(cmd.toString(16), payload.slice(i, i + len));
            i += len;
        }
    }

    return { status, rejected, cmds };
}

// ── Response decoders ───────────────────────────────────────────────
//
// One entry per response key (see hidParseResponse): [minLen, bytes -> fields].
// minLen is the fewest reply bytes the decoder needs; hidDecode skips (and
// warns once about) a shorter reply rather than decoding garbage.
// Byte order follows each command's own spec table: standard CSAFE and most
// 0x1A replies are LSB-first, 0x7E/0x7F replies MSB-first (confirmed on a
// PM5: PRODUCTCONFIGURATION's SW revision reads 169, matching the firmware,
// and HW_ADDRESS reads the USB serial number). Units come from the spec's
// BLE tables, which name the matching CSAFE command for each field.
//
// TODO(live): entries marked "unverified" were rejected by a PM5 that
// wasn't attached to an erg, so neither their route nor their units are
// confirmed, and they aren't sent yet (see "Request frames" below).
// docs/hid-live-test.md lists what to check.

const hidBE    = b => b.reduce((n, x) => n * 256 + x, 0);
const hidLE    = b => b.reduceRight((n, x) => n * 256 + x, 0);
const hidF32   = b => new DataView(Uint8Array.from(b).buffer).getFloat32(0);
const hidAscii = b => String.fromCharCode(...b).replace(/\0[\s\S]*$/, '').trim();

const HID_DECODERS = {
    // Standard CSAFE (confirmed)
    '91': [7, b => ({ model: b[2], firmwareVersion: String(hidLE(b.slice(5, 7))) })],
    '94': [1, b => ({ serial: hidAscii(b) })],
    'a0': [3, b => ({ workTime: b[0] * 3600 + b[1] * 60 + b[2] })],       // h, m, s
    'a1': [3, b => ({ workDistance: hidLE(b.slice(0, 2)) })],              // metres (+ unit byte)
    'a6': [3, b => ({ pace: hidPaceSeconds(hidLE(b.slice(0, 2))) })],      // sec/500m (+ unit byte)
    'b4': [3, b => ({ power: hidLE(b.slice(0, 2)) })],                     // watts (+ unit byte)
    'a3': [2, b => ({ calories: hidLE(b.slice(0, 2)) })],
    'a7': [3, b => ({ cadence: hidLE(b.slice(0, 2)) })],                   // spm (+ unit byte)
    'b0': [1, b => ({ heartRate: b[0] })],
    '92': [1, b => ({ csafeId: hidAscii(b) })],
    '93': [1, b => ({ csafeUnits: b[0] })],                                // 0 metric, 1 imperial
    '9b': [5, b => ({ odometer: hidLE(b.slice(0, 4)) })],                  // metres (+ unit byte)
    '9c': [3, b => ({ errorCode: hidLE(b) })],
    'a4': [1, b => ({ program: b[0] })],
    'ab': [5, b => ({ userWeight: hidLE(b.slice(0, 2)), userWeightUnit: b[2], userAge: b[3], userGender: b[4] })],
    '70': [3, b => ({ maxRxFrame: b[0], maxTxFrame: b[1], minInterframe: b[2] })], // GETCAPS, code 0

    // PM via 0x1A (route confirmed)
    'pm:89': [1, b => ({ workoutType: b[0] })],
    'pm:8d': [1, b => ({ workoutState: b[0] })],
    'pm:bf': [1, b => ({ strokeState: b[0] })],
    'pm:c1': [1, b => ({ dragFactor: b[0] })],
    'pm:8e': [1, b => ({ intervalType: b[0] })],
    'pm:9f': [1, b => ({ intervalCount: b[0] })],
    // TODO(live): units assumed from BLE (0.01 s, 0.1 m); 5th byte is a
    // fractional part the spec doesn't define, ignored for now.
    'pm:a0': [5, b => ({ elapsedTime: hidLE(b.slice(0, 4)) * 0.01 })],
    'pm:a3': [5, b => ({ distance: hidLE(b.slice(0, 4)) * 0.1 })],
    'pm:cf': [2, b => ({ restTime: hidLE(b) * 0.01 })],                    // TODO(live): 0.01 s assumed
    'pm:c9': [2, b => ({ errorValue: hidLE(b) })],                   // LSB-first via 0x1A; 128 = PM5 "Code 128"
    // TODO(live): byte order (spec says MSB-first) and units (from BLE).
    'pm:6e': [16, b => ({
        strokeDistance:     hidBE(b.slice(0, 2)) * 0.01,
        driveTime:          b[2] * 0.01,
        strokeRecoveryTime: hidBE(b.slice(3, 5)) * 0.01,
        driveLength:        b[5] * 0.01,
        strokeCount:        hidBE(b.slice(6, 8)),
        peakDriveForce:     hidBE(b.slice(8, 10)) * 0.1,              // lbf
        impulseDriveForce:  hidBE(b.slice(10, 12)) * 0.1,
        averageDriveForce:  hidBE(b.slice(12, 14)) * 0.1,             // lbf
        workPerStroke:      hidBE(b.slice(14, 16)) * 0.1,             // J
    })],

    // PM via 0x7E/0x7F, route confirmed
    'pm:ed': [1, b => ({ ergMachineType: b[0] })],
    'pm:80': [1, b => ({ fwExeVersion: hidAscii(b) })],
    'pm:82': [4, b => ({ hwAddress: hidBE(b) })],
    'pm:9a': [10, b => ({
        pmBaseHwRevision:    hidBE(b.slice(0, 2)),
        pmBaseSwRevision:    hidBE(b.slice(2, 4)),
        swBuildNumber:       b[4],
        lcdMfgId:            b[5],
        maxRaceParticipants: b[9],
    })],
    'pm:8a': [1, b => ({ displayType: b[0] })],
    'pm:8b': [1, b => ({ displayUnits: b[0] })],
    'pm:95': [1, b => ({ communicationState: b[0] })],
    // Spec says 16 bytes; the PM5 returned 1.
    'pm:94': [1, b => ({ screenContentVersion: b.length === 1 ? b[0] : hidAscii(b) })],
    'pm:ef': [4, b => ({ fwUpdateInfoType: hidBE(b.slice(0, 2)), fwUpdateStatus: hidBE(b.slice(2, 4)) })],
    'pm:50': [1, b => ({ ergNumber: b[0] })],

    // PM via 0x7E/0x7F, unverified
    'pm:81': [1, b => ({ hwVersion: hidAscii(b) })],
    'pm:83': [4, b => ({ tickTimebase: hidF32(b) })],
    'pm:9d': [1, b => ({ cpuTickRate: b[0] })],
    'pm:8c': [1, b => ({ languageType: b[0] })],
    'pm:eb': [1, b => ({ dfCalibrationVerified: b[0] })],
    'pm:52': [1, b => ({ userIdString: hidAscii(b) })],
    'pm:54': [5, b => ({ userId: hidBE(b.slice(1, 5)) })],
    'pm:55': [8, b => ({
        userProfileWeight: hidBE(b.slice(1, 3)),
        userProfileDob:    `${hidBE(b.slice(5, 7))}-${b[4]}-${b[3]}`,
        userProfileGender: b[7],
    })],
    'pm:56': [5, b => ({ hrBeltMfgId: b[1], hrBeltDeviceType: b[2], hrBeltId: hidBE(b.slice(3, 5)) })],
    'pm:57': [7, b => ({ extendedHrBeltMfgId: b[1], extendedHrBeltDeviceType: b[2], extendedHrBeltId: hidBE(b.slice(3, 7)) })],

    'pm:ec': [2, b => ({ flywheelSpeed: hidBE(b) })],                      // rpm
    'pm:a8': [4, b => ({ currentPace: hidBE(b) * 0.01 })],
    'pm:a9': [4, b => ({ strokePower: hidBE(b) })],
    'pm:aa': [4, b => ({ strokeCaloricBurnRate: hidBE(b) })],
    'pm:b3': [1, b => ({ strokeRate: b[0] })],
    'pm:c0': [1, b => ({ strokeRateState: b[0] })],
    'pm:c2': [4, b => ({ encoderPeriod: hidF32(b) })],
    'pm:c7': [4, b => ({ tickTime: hidBE(b) })],

    'pm:af': [4, b => ({ averagePace: hidBE(b) * 0.01 })],
    'pm:b0': [4, b => ({ averagePower: hidBE(b) })],
    'pm:b1': [4, b => ({ totalAverageCaloricBurnRate: hidBE(b) })],
    'pm:b2': [4, b => ({ totalCalories: hidBE(b) })],
    'pm:b5': [1, b => ({ avgStrokeRate: b[0] })],
    'pm:a4': [4, b => ({ totalWorkDistance: hidBE(b) })],
    'pm:a1': [4, b => ({ projectedWorkTime: hidBE(b) })],
    'pm:a5': [4, b => ({ projectedWorkDistance: hidBE(b) })],
    'pm:e8': [5, b => ({
        workoutDurationType: b[0],
        // Time durations are 0.01 s, as on BLE; others are whole units.
        workoutDuration: hidBE(b.slice(1, 5)) * (b[0] === 0 ? 0.01 : 1),
    })],
    'pm:e9': [4, b => ({ workOther: hidBE(b) })],
    'pm:be': [4, b => ({ targetPaceTime: hidBE(b) * 0.01 })],

    'pm:ab': [4, b => ({ splitAveragePace: hidBE(b) * 0.01 })],
    'pm:ac': [4, b => ({ splitAveragePower: hidBE(b) })],
    'pm:ad': [4, b => ({ splitAverageCaloricBurnRate: hidBE(b) })],
    'pm:ae': [4, b => ({ splitAverageCalories: hidBE(b) })],
    'pm:b4': [1, b => ({ splitIntervalAverageStrokeRate: b[0] })],
    'pm:b9': [4, b => ({ splitIntervalTime: hidBE(b) * 0.1 })],
    'pm:ba': [4, b => ({ lastSplitTime: hidBE(b) * 0.1 })],
    'pm:bb': [4, b => ({ splitIntervalDistance: hidBE(b) })],
    'pm:bc': [4, b => ({ lastSplitDistance: hidBE(b) })],

    'pm:a2': [4, b => ({ totalRestTime: hidBE(b) * 0.01 })],
    'pm:a6': [2, b => ({ restDistance: hidBE(b) })],
    'pm:a7': [4, b => ({ totalRestDistance: hidBE(b) })],
    'pm:bd': [4, b => ({ lastRestDistance: hidBE(b) })],
    'pm:b6': [1, b => ({ averageHeartRate: b[0] })],
    'pm:b7': [1, b => ({ endingHeartRate: b[0] })],
    'pm:b8': [1, b => ({ restAverageHeartRate: b[0] })],
    'pm:c3': [1, b => ({ heartRateState: b[0] })],
    'pm:93': [1, b => ({ rowingState: b[0] })],
    'pm:8f': [1, b => ({ operationalState: b[0] })],
    'pm:86': [3, b => ({ screenType: b[0], screenValue: b[1], screenStatus: b[2] })],

    'pm:97': [1, b => ({ batteryLevelPercent: b[0] })],
    'pm:84': [5, b => ({ hrmStatus: b[0], hrmMfgId: b[1], hrmDeviceType: b[2], hrmDeviceNumber: hidBE(b.slice(3, 5)) })],
    'pm:ea': [7, b => ({ extendedHrmStatus: b[0], extendedHrmMfgId: b[1], extendedHrmDeviceType: b[2], extendedHrmDeviceNumber: hidBE(b.slice(3, 7)) })],
    'pm:85': [7, b => ({
        dateTime: `${hidBE(b.slice(5, 7))}-${String(b[3]).padStart(2, '0')}-${String(b[4]).padStart(2, '0')} ` +
                  `${b[0]}:${String(b[1]).padStart(2, '0')} ${b[2] ? 'PM' : 'AM'}`,
    })],
    'pm:92': [1, b => ({ powerUpState: b[0] })],
    'pm:c8': [1, b => ({ errorType: b[0] })],
    'pm:ca': [1, b => ({ statusType: b[0] })],
    'pm:cb': [1, b => ({ statusValue: b[0] })],
    'pm:cc': [1, b => ({ epmStatus: b[0] })],
    'pm:cd': [4, b => ({ displayUpdateTime: hidBE(b) })],
    'pm:99': [6, b => ({ internalLogStartAddress: hidBE(b.slice(0, 4)), internalLogLastEntryLength: hidBE(b.slice(4, 6)) })],
};

// Keys already warned about, so a bad reply polled at 10 Hz warns once.
const hidWarned = new Set();

// Fields for every known key in a parsed response; unknown keys are skipped.
function hidDecode(resp) {
    const out = {};
    for (const [k, b] of resp?.cmds ?? []) {
        if (!(k in HID_DECODERS)) continue;
        const [minLen, decode] = HID_DECODERS[k];
        if (b.length < minLen) {
            if (!hidWarned.has(k)) {
                hidWarned.add(k);
                console.warn(`PM5HID: ${k} reply is ${b.length} bytes, expected at least ${minLen}; skipped`);
            }
            continue;
        }
        Object.assign(out, decode(b));
    }
    return out;
}

// The response key of a frame's first command: what its reply must contain.
function hidFirstKey(frame) {
    const c = frame[0];
    return HID_PM_WRAPPERS.includes(c[0]) ? `pm:${c[2].toString(16)}` : c[0].toString(16);
}

// Which event a reply becomes. Stroke frame: power (b4) and stroke state;
// workout frame: starts with work time (a0). A stroke reply cut short
// before its stroke state is still a stroke, and so is the rotating stroke
// stats reply (pm:6e), so `workout` events always carry the workout fields.
const hidEventType = resp =>
    resp.cmds.has('pm:bf') || resp.cmds.has('pm:6e') || (resp.cmds.has('b4') && !resp.cmds.has('a0')) ? 'stroke' : 'workout';

// What a reply says went wrong on the PM5, or null. A rejected command also
// raises "Code 128" on its screen; the error value (0xC9) is that code.
function hidProblem(resp) {
    if (!resp) return null;
    if (resp.rejected) return 'PM5 rejected a command (its screen shows "Code 128")';
    const e = resp.cmds.get('pm:c9');
    if (e?.length >= 2 && hidLE(e)) return `PM5 error value ${hidLE(e)} (its screen shows "Code ${hidLE(e)}")`;
    return null;
}

// ── Request frames ──────────────────────────────────────────────────
//
// Only commands confirmed on hardware are sent. A PM5 that rejects a command
// shows "Code 128" on its screen until someone presses Continue, and stops
// answering the rest of that frame (both seen on hardware). The decoders
// above for unverified commands stay ready; docs/hid.md lists the frames to
// add each one back to once docs/hid-live-test.md confirms it. Each frame's
// reply must fit one 120-byte report (pinned by test/pm5-hid.test.mjs).

const hidPm = (wrapper, cmd, ...data) =>
    data.length ? [wrapper, data.length + 2, cmd, data.length, ...data] : [wrapper, 1, cmd];
const hidCfg = (cmd, ...data) => hidPm(0x7e, cmd, ...data);

const HID_RESET = [[0x81]];

// Read once at connect; merged into the `connected` event's data.
const HID_CONNECT_FRAMES = [
    [[0x91], [0x94], [0x92], [0x93], [0x9b], [0x9c], [0xa4], [0xab], [0x70, 1, 0]],
    [hidCfg(0x80), hidCfg(0x82), hidCfg(0x9a), hidCfg(0x8a), hidCfg(0x8b), hidCfg(0x94), hidCfg(0x95),
     hidCfg(0xef), hidCfg(0xed)],
];
// GET_ERG_NUMBER takes the HW address (from 0x82) as its argument.
const hidErgNumberFrame = hwAddress =>
    [hidCfg(0x50, hwAddress >>> 24, (hwAddress >>> 16) & 0xff, (hwAddress >>> 8) & 0xff, hwAddress & 0xff)];

// Every poll that isn't a workout or rotating poll (see #poll).
const HID_STROKE_FRAME = [[0xb4], [0x1a, 1, 0xbf]];

// Every 500 ms. Machine type rides along with pace, so the pace printable
// can switch to /1000m on a bike.
// PM work time/distance (0xA0/0xA3) and rest time (0xCF) answer, but their
// units are unverified, and apps prefer `elapsedTime`/`distance` over the
// standard `workTime`/`workDistance`, so they stay out until
// docs/hid-live-test.md confirms the units.
const HID_WORKOUT_FRAME = [
    [0xa0], [0xa1], [0xa6], [0xb4], [0xa3], [0xa7], [0xb0],
    [0x1a, 5, 0xc1, 0x89, 0x8d, 0x8e, 0x9f],
    hidCfg(0xed),
];

// Taken in turn, one every 500 ms. One frame for now; verified commands
// from docs/hid.md's list get their own frames here.
const HID_ROTATING_FRAMES = [
    [[0x1a, 3, 0x6e, 1, 0], [0x1a, 1, 0xc9]],   // stroke stats, error value
];

class PM5HID extends EventTarget {

    // Data-event types app.js subscribes to for this transport.
    static MESSAGE_EVENTS = ['workout', 'stroke'];

    static VENDOR_ID = 0x17a4;
    static REPORT_ID = 0x02;

    #device      = null;
    #pollTimer   = null;
    #pollCounter = 0;

    // ── Public API ──────────────────────────────────────────────────

    async connect() {
        this.#dispatch('connecting');
        hidWarned.clear(); // warn again in this session, e.g. about a new Code 128

        const devices = await navigator.hid.requestDevice({
            filters: [{ vendorId: PM5HID.VENDOR_ID }],
        });
        if (!devices.length) return;

        const device = devices[0];
        await device.open();
        this.#device = device;

        navigator.hid.addEventListener('disconnect', ({ device: d }) => {
            if (d === this.#device) this.#handleDisconnect();
        });

        // Reset, then read the one-off device info before polling starts,
        // one frame at a time, so replies can't interleave. Each await is a
        // chance to be disconnected (unplugged, or Disconnect clicked): stop
        // quietly if so.
        await this.#query(HID_RESET, null);
        const info = {};
        for (const frame of HID_CONNECT_FRAMES) {
            const resp = await this.#query(frame);
            if (!this.#device) return;
            Object.assign(info, hidDecode(resp));
        }
        if (info.hwAddress !== undefined) {
            const resp = await this.#query(hidErgNumberFrame(info.hwAddress));
            if (!this.#device) return;
            Object.assign(info, hidDecode(resp));
        }
        this.#dispatch('connected', info);

        this.#device.addEventListener('inputreport', e => this.#onInputReport(e));
        this.#startPolling();
    }

    disconnect() {
        this.#stopPolling();
        this.#device?.close();
        this.#device = null;
        this.#dispatch('disconnected');
    }

    connected() {
        return this.#device !== null && this.#device.opened;
    }

    // ── One-shot query ──────────────────────────────────────────────
    //
    // Sends one frame and resolves with its parsed reply: the next one that
    // holds `expect` (default: the frame's first command), so a late reply
    // to an earlier frame can't be taken for this one. Null after 2 s (replies
    // take milliseconds), or at once if disconnected. `expect` null accepts any reply (RESET's is
    // status-only).

    #query(commands, expect = hidFirstKey(commands)) {
        const device = this.#device; // still the one to unhook from if disconnect nulls #device
        if (!device) return Promise.resolve(null);
        return new Promise((resolve) => {
            const done = (resp) => {
                clearTimeout(timer);
                device.removeEventListener('inputreport', handler);
                resolve(resp);
            };
            const timer   = setTimeout(() => done(null), 2000);
            const handler = (e) => {
                if (e.reportId !== PM5HID.REPORT_ID) return;
                const resp = this.#parse(e);
                if (expect === null || resp?.cmds.has(expect)) done(resp);
            };
            device.addEventListener('inputreport', handler);
            this.#sendFrame(hidBuildFrame(commands));
        });
    }

    // ── Polling ─────────────────────────────────────────────────────
    //
    // 100 ms ticks: tick 0 of every 5 is the workout frame, tick 2 the next
    // rotating frame, the rest the stroke frame.

    #startPolling() {
        this.#pollCounter = 0;
        this.#pollTimer = setInterval(() => this.#poll(), 100);
    }

    #stopPolling() {
        if (this.#pollTimer !== null) {
            clearInterval(this.#pollTimer);
            this.#pollTimer = null;
        }
    }

    async #poll() {
        if (!this.connected()) return;
        const n = this.#pollCounter++;
        const frame =
            n % 5 === 0 ? HID_WORKOUT_FRAME :
            n % 5 === 2 ? HID_ROTATING_FRAMES[Math.floor(n / 5) % HID_ROTATING_FRAMES.length] :
            HID_STROKE_FRAME;
        await this.#sendFrame(hidBuildFrame(frame));
    }

    async #sendFrame(frame) {
        if (!this.connected()) return;
        try {
            await this.#device.sendReport(PM5HID.REPORT_ID, frame);
        } catch (err) {
            console.error('PM5HID: sendReport failed:', err);
        }
    }

    // ── Input report handler ─────────────────────────────────────────

    #onInputReport(event) {
        if (event.reportId !== PM5HID.REPORT_ID) return;
        const resp = this.#parse(event);
        if (!resp || resp.cmds.size === 0) return; // status-only frame

        if (hidEventType(resp) === 'stroke') {
            this.#dispatch('stroke', hidDecode(resp));
        } else {
            this.#dispatch('workout', { status: resp.status, ...hidDecode(resp) });
        }
    }

    // Parses a reply and warns once per kind of PM5 problem it reports, so a
    // rejected command shows in the console, not only on the PM5's screen.
    #parse(event) {
        const resp = hidParseResponse(hidParseFrame(new Uint8Array(event.data.buffer)));
        const problem = hidProblem(resp);
        if (problem && !hidWarned.has(problem)) {
            hidWarned.add(problem);
            console.warn(`PM5HID: ${problem}`);
        }
        return resp;
    }

    // ── Disconnect ───────────────────────────────────────────────────

    #handleDisconnect() {
        this.#stopPolling();
        this.#device = null;
        this.#dispatch('disconnected');
    }

    // ── Event dispatch ───────────────────────────────────────────────

    #dispatch(type, data = null) {
        const event  = new Event(type);
        event.data   = data;
        this.dispatchEvent(event);
    }
}

// ponytail: export shim so test/pm5-hid.test.mjs (and internal-tools'
// hid-probe) can import the pure helpers under node; a no-op in the browser
// (no `module`).
if (typeof module !== 'undefined') {
    module.exports = {
        hidPaceSeconds, hidBuildFrame, hidParseFrame, hidParseResponse, hidDecode, hidProblem, hidFirstKey, hidEventType, HID_DECODERS,
        HID_CONNECT_FRAMES, HID_STROKE_FRAME, HID_WORKOUT_FRAME, HID_ROTATING_FRAMES, hidErgNumberFrame,
    };
}
