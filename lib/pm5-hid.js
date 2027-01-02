// Standard CSAFE_GETPACE_CMD (0xA6) reports pace in whole seconds per km
// on a PM5, not per 500 m. Checked on a rower over USB (Jan 2027): raw 247
// next to 185 W, and Watts = 2.8 / (raw / 1000)^3 matched every sample
// from 29 to 210 W; the PM5 showed 2:03/500m. Halved here so `pace` is
// sec/500m like BLE's (a BikeErg's /1000m printable doubles it back).
function hidPaceSeconds(raw) {
    return raw / 2;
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
// Only commands that answered on hardware have decoders, plus heart rate,
// which isn't checked yet (no belt) and isn't sent. About 50 other PM gets
// in the spec are refused over USB on firmware 39 and 178; most answer over
// Bluetooth (docs/hid.md, docs/ble.md).

const hidBE    = b => b.reduce((n, x) => n * 256 + x, 0);
const hidLE    = b => b.reduceRight((n, x) => n * 256 + x, 0);
const hidAscii = b => String.fromCharCode(...b).replace(/\0[\s\S]*$/, '').trim();

const HID_DECODERS = {
    // Standard CSAFE (confirmed)
    '91': [7, b => ({ model: b[2], firmwareVersion: String(hidLE(b.slice(5, 7))) })],
    '94': [1, b => ({ serial: hidAscii(b) })],
    'a0': [3, b => ({ workTime: b[0] * 3600 + b[1] * 60 + b[2] })],       // h, m, s
    'a1': [3, b => ({ workDistance: hidLE(b.slice(0, 2)) })],              // metres (+ unit byte)
    'a6': [3, b => ({ pace: hidPaceSeconds(hidLE(b.slice(0, 2))) })],      // sec/km on the wire, sec/500m out (+ unit byte)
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
    // Confirmed on a working erg (monitors A, B, C; docs/hid.md). 0xA0 and
    // 0xA3: the 4-byte value holds only whole seconds (x0.01 s) or whole
    // metres (x0.1 m); the 5th byte adds the hundredths or tenths.
    // Both are what the PM5 shows: 0xA0 counts down in a timed piece, 0xA3
    // in a fixed-distance piece (#27), so neither is the elapsed value.
    'pm:a0': [5, b => ({ displayTime: (hidLE(b.slice(0, 4)) + b[4]) * 0.01 })],
    'pm:a3': [5, b => ({ displayDistance: (hidLE(b.slice(0, 4)) + b[4]) * 0.1 })],
    'pm:cf': [2, b => ({ restTime: hidLE(b) })],                          // whole seconds, counts down
    'pm:c9': [2, b => ({ errorValue: hidLE(b) })],                   // LSB-first via 0x1A; 128 = PM5 "Code 128"
    // LSB-first, though the spec says MSB-first. Matches BLE's stroke data.
    'pm:6e': [16, b => ({
        strokeDistance:     hidLE(b.slice(0, 2)) * 0.01,
        driveTime:          b[2] * 0.01,
        strokeRecoveryTime: hidLE(b.slice(3, 5)) * 0.01,
        driveLength:        b[5] * 0.01,
        strokeCount:        hidLE(b.slice(6, 8)),
        peakDriveForce:     hidLE(b.slice(8, 10)) * 0.01,             // lbf
        impulseDriveForce:  hidLE(b.slice(10, 12)) * 0.01,            // lbf·s, ≈ averageDriveForce × driveTime
        averageDriveForce:  hidLE(b.slice(12, 14)) * 0.01,            // lbf
        workPerStroke:      hidLE(b.slice(14, 16)),                   // J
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

    // Heart rate (0x1A/0x7E/0x7F): not tried yet, needs a belt (#26).
    'pm:b6': [1, b => ({ averageHeartRate: b[0] })],
    'pm:b7': [1, b => ({ endingHeartRate: b[0] })],
    'pm:b8': [1, b => ({ restAverageHeartRate: b[0] })],
    'pm:c3': [1, b => ({ heartRateState: b[0] })],
    'pm:84': [5, b => ({ hrmStatus: b[0], hrmMfgId: b[1], hrmDeviceType: b[2], hrmDeviceNumber: hidBE(b.slice(3, 5)) })],
    'pm:ea': [7, b => ({ extendedHrmStatus: b[0], extendedHrmMfgId: b[1], extendedHrmDeviceType: b[2], extendedHrmDeviceNumber: hidBE(b.slice(3, 7)) })],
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

// ── Force curve ─────────────────────────────────────────────────────
//
// GET_FORCEPLOTDATA (0x6B, asked for 32 bytes) drains a buffer: each reply
// is a count byte, then that many bytes of 16-bit LSB-first force values in
// lbf. The PM5 fills it as the drive goes (~45 points a stroke). Traced on
// monitor A (Jan 2027): the last point lands as recovery starts, after a
// read that can say 0 in the dwell (strokeState 3), and the next stroke's
// first points can land late in recovery, before strokeState says 2.
// So a curve is done at the first empty read after its drive (2 or 3 seen)
// once the state is past it; points that arrive before a drive belong to
// that drive. Returns the finished values, or null. Mutates `curve`.
// ponytail: no cut at the next drive's start (it took those early points);
// two strokes would merge only if a whole recovery passed with no empty read.
function hidForceCurveStep(curve, bytes, strokeState) {
    if (!bytes?.length) return null;
    if (strokeState === 2 || strokeState === 3) curve.drove = true;
    const n = bytes[0];
    for (let i = 1; i + 1 <= n && i + 1 < bytes.length; i += 2) curve.values.push(bytes[i] | (bytes[i + 1] << 8));
    if (n || !curve.drove || !curve.values.length || strokeState === undefined || strokeState === 2 || strokeState === 3) return null;
    const done = curve.values;
    curve.values = [];
    curve.drove = false;
    return done;
}

// Standard 0xA0 (workTime) drops to 0 about 2 s after rowing stops in a
// Just Row, though the workout is still running (workoutState 1) and the
// screen still shows the time (Jan 2027, #27). Keeps the last time then.
// A timed piece holds it anyway. A reply missing the state (cut short)
// holds too, so the kept time isn't lost. Returns the workTime to report.
const hidHeldWorkTime = (last, workTime, workoutState) =>
    workTime === 0 && (workoutState === 1 || workoutState === undefined) && last > 0 ? last : workTime;

// The response key of a frame's first command: what its reply must contain.
function hidFirstKey(frame) {
    const c = frame[0];
    return HID_PM_WRAPPERS.includes(c[0]) ? `pm:${c[2].toString(16)}` : c[0].toString(16);
}

// Which event a reply becomes. Stroke frame: power (b4), then stroke state,
// stroke stats, a force-plot read and the error value; workout frame: starts
// with work time (a0). A stroke reply cut short is still a stroke, so
// `workout` events always carry the workout fields.
const hidEventType = resp =>
    resp.cmds.has('pm:bf') || (resp.cmds.has('b4') && !resp.cmds.has('a0')) ? 'stroke' : 'workout';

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
// answering the rest of that frame (both seen on hardware). Each frame's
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

// Every poll that isn't a workout poll (see #poll). Stroke stats ride
// along so the reply that finishes a force curve carries its stroke count
// (0x6E's drive counter goes up as the drive ends).
const HID_STROKE_FRAME = [[0xb4], [0x1a, 8, 0xbf, 0x6e, 1, 0, 0x6b, 1, 32, 0xc9]];

// Every 500 ms. Machine type rides along with pace, so the pace printable
// can switch to /1000m on a bike.
// PM 0xA0/0xA3/0xCF add the time and distance shown, and rest time.
const HID_WORKOUT_FRAME = [
    [0xa0], [0xa1], [0xa6], [0xb4], [0xa3], [0xa7], [0xb0],
    [0x1a, 8, 0xc1, 0x89, 0x8d, 0x8e, 0x9f, 0xa0, 0xa3, 0xcf],
    hidCfg(0xed),
];


class PM5HID extends EventTarget {

    // Data-event types app.js subscribes to for this transport.
    static MESSAGE_EVENTS = ['workout', 'stroke', 'force-curve'];

    static VENDOR_ID = 0x17a4;
    static REPORT_ID = 0x02;

    #device      = null;
    #active      = false; // from 'connecting' to 'disconnected'
    #pollTimer   = null;
    #pollCounter = 0;
    #curve       = { values: [] };
    #t0          = 0;
    #workTime    = 0;

    // ── Public API ──────────────────────────────────────────────────

    async connect() {
        this.#active = true;
        this.#dispatch('connecting');
        hidWarned.clear(); // warn again in this session, e.g. about a new Code 128

        const devices = await navigator.hid.requestDevice({
            filters: [{ vendorId: PM5HID.VENDOR_ID }],
        });
        if (!devices.length) return;

        const device = devices[0];
        await device.open();
        if (!this.#active) { device.close(); return; } // disconnected while opening
        this.#device = device;

        navigator.hid.addEventListener('disconnect', this.#onUnplug);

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
        this.#t0 = Date.now();
        this.#curve = { values: [] };
        this.#workTime = 0;
        this.#dispatch('connected', info);
        if (!this.#device) return; // a handler disconnected

        this.#device.addEventListener('inputreport', this.#onInputReport);
        this.#startPolling();
    }

    // Does nothing once disconnected, so it's safe in a 'disconnected' handler.
    disconnect() {
        this.#device?.close();
        this.#handleDisconnect();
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
    // 100 ms ticks: tick 0 of every 5 is the workout frame, the rest the
    // stroke frame.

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
        const frame = n % 5 === 0 ? HID_WORKOUT_FRAME : HID_STROKE_FRAME;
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
    //
    // An arrow field, like #onUnplug, so #handleDisconnect can remove it: the
    // browser returns the same device on reconnecting, listeners and all.

    #onInputReport = (event) => {
        if (event.reportId !== PM5HID.REPORT_ID) return;
        const resp = this.#parse(event);
        if (!resp || resp.cmds.size === 0) return; // status-only frame

        if (hidEventType(resp) === 'stroke') {
            const data = hidDecode(resp);
            this.#dispatch('stroke', data);
            if (resp.cmds.has('pm:6b')) {
                const forceCurve = hidForceCurveStep(this.#curve, resp.cmds.get('pm:6b'), data.strokeState);
                if (forceCurve) this.#dispatch('force-curve', { forceCurve, strokeCount: data.strokeCount, t: Date.now() - this.#t0 });
            }
        } else {
            const data = hidDecode(resp);
            if (data.workTime !== undefined)
                data.workTime = this.#workTime = hidHeldWorkTime(this.#workTime, data.workTime, data.workoutState);
            this.#dispatch('workout', { status: resp.status, ...data });
        }
    };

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

    #onUnplug = ({ device }) => {
        if (device === this.#device) this.#handleDisconnect();
    };

    #handleDisconnect() {
        if (!this.#active) return;
        this.#active = false;
        this.#stopPolling();
        navigator.hid?.removeEventListener('disconnect', this.#onUnplug);
        this.#device?.removeEventListener('inputreport', this.#onInputReport);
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
// hid-probe) can import the class and pure helpers under node; a no-op in the browser
// (no `module`).
if (typeof module !== 'undefined') {
    module.exports = {
        PM5HID,
        hidPaceSeconds, hidBuildFrame, hidParseFrame, hidParseResponse, hidDecode, hidProblem, hidFirstKey, hidEventType, HID_DECODERS,
        hidForceCurveStep, hidHeldWorkTime,
        HID_CONNECT_FRAMES, HID_STROKE_FRAME, HID_WORKOUT_FRAME, hidErgNumberFrame,
    };
}
