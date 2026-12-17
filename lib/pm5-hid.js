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
function hidParseResponse(payload) {
    if (!payload?.length) return null;
    const status = payload[0] & 0x0f;
    const cmds   = new Map();
    let i = 1;

    while (i < payload.length) {
        const at  = i;
        const cmd = payload[i++];
        let   len = payload[i++];
        if (HID_PM_WRAPPERS.includes(cmd)) {
            // Firmware quirk (PM5, seen on hardware): the 0x7E/0x7F length byte
            // also counts every response byte before the wrapper (status
            // excluded), so it is only right when the wrapper comes first.
            // 0x1A's length byte is correct.
            if (cmd !== 0x1a) len -= at - 1;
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

    return { status, cmds };
}

// ── Response decoders ───────────────────────────────────────────────
//
// One entry per response key (see hidParseResponse): bytes -> fields.
// Byte order follows each command's own spec table: standard CSAFE and most
// 0x1A replies are LSB-first, 0x7E/0x7F replies MSB-first (confirmed on a
// PM5: PRODUCTCONFIGURATION's SW revision reads 169, matching the firmware,
// and HW_ADDRESS reads the USB serial number). Units come from the spec's
// BLE tables, which name the matching CSAFE command for each field.
//
// TODO(live): entries marked "unverified" were rejected (status 0x10) by a
// PM5 that wasn't attached to an erg, so neither their route nor their
// units are confirmed. docs/hid-live-test.md lists what to check.

const hidBE    = b => b.reduce((n, x) => n * 256 + x, 0);
const hidLE    = b => b.reduceRight((n, x) => n * 256 + x, 0);
const hidF32   = b => new DataView(Uint8Array.from(b).buffer).getFloat32(0);
const hidAscii = b => String.fromCharCode(...b).replace(/\0[\s\S]*$/, '').trim();

const HID_DECODERS = {
    // Standard CSAFE (confirmed)
    '91': b => ({ model: b[2], firmwareVersion: String(hidLE(b.slice(5, 7))) }),
    '94': b => ({ serial: hidAscii(b) }),
    'a0': b => ({ workTime: b[0] * 3600 + b[1] * 60 + b[2] }),       // h, m, s
    'a1': b => ({ workDistance: hidLE(b.slice(0, 2)) }),              // metres (+ unit byte)
    'a6': b => ({ pace: hidPaceSeconds(hidLE(b.slice(0, 2))) }),      // sec/500m (+ unit byte)
    'b4': b => ({ power: hidLE(b.slice(0, 2)) }),                     // watts (+ unit byte)
    'a3': b => ({ calories: hidLE(b.slice(0, 2)) }),
    'a7': b => ({ cadence: hidLE(b.slice(0, 2)) }),                   // spm (+ unit byte)
    'b0': b => ({ heartRate: b[0] }),
    '92': b => ({ csafeId: hidAscii(b) }),
    '93': b => ({ csafeUnits: b[0] }),                                // 0 metric, 1 imperial
    '9b': b => ({ odometer: hidLE(b.slice(0, 4)) }),                  // metres (+ unit byte)
    '9c': b => ({ errorCode: hidLE(b) }),
    'a4': b => ({ program: b[0] }),
    'ab': b => ({ userWeight: hidLE(b.slice(0, 2)), userWeightUnit: b[2], userAge: b[3], userGender: b[4] }),
    '70': b => ({ maxRxFrame: b[0], maxTxFrame: b[1], minInterframe: b[2] }), // GETCAPS, code 0

    // PM via 0x1A (route confirmed)
    'pm:89': b => ({ workoutType: b[0] }),
    'pm:8d': b => ({ workoutState: b[0] }),
    'pm:bf': b => ({ strokeState: b[0] }),
    'pm:c1': b => ({ dragFactor: b[0] }),
    'pm:8e': b => ({ intervalType: b[0] }),
    'pm:9f': b => ({ intervalCount: b[0] }),
    // TODO(live): units assumed from BLE (0.01 s, 0.1 m); 5th byte is a
    // fractional part the spec doesn't define, ignored for now.
    'pm:a0': b => ({ elapsedTime: hidLE(b.slice(0, 4)) * 0.01 }),
    'pm:a3': b => ({ distance: hidLE(b.slice(0, 4)) * 0.1 }),
    'pm:cf': b => ({ restTime: hidLE(b) * 0.01 }),                    // TODO(live): 0.01 s assumed
    'pm:c9': b => ({ errorValue: hidBE(b) }),
    // TODO(live): byte order (spec says MSB-first) and units (from BLE).
    'pm:6e': b => ({
        strokeDistance:     hidBE(b.slice(0, 2)) * 0.01,
        driveTime:          b[2] * 0.01,
        strokeRecoveryTime: hidBE(b.slice(3, 5)) * 0.01,
        driveLength:        b[5] * 0.01,
        strokeCount:        hidBE(b.slice(6, 8)),
        peakDriveForce:     hidBE(b.slice(8, 10)) * 0.1,              // lbf
        impulseDriveForce:  hidBE(b.slice(10, 12)) * 0.1,
        averageDriveForce:  hidBE(b.slice(12, 14)) * 0.1,             // lbf
        workPerStroke:      hidBE(b.slice(14, 16)) * 0.1,             // J
    }),

    // PM via 0x7E/0x7F, route confirmed
    'pm:ed': b => ({ ergMachineType: b[0] }),
    'pm:80': b => ({ fwExeVersion: hidAscii(b) }),
    'pm:82': b => ({ hwAddress: hidBE(b) }),
    'pm:9a': b => ({
        pmBaseHwRevision:    hidBE(b.slice(0, 2)),
        pmBaseSwRevision:    hidBE(b.slice(2, 4)),
        swBuildNumber:       b[4],
        lcdMfgId:            b[5],
        maxRaceParticipants: b[9],
    }),
    'pm:8a': b => ({ displayType: b[0] }),
    'pm:8b': b => ({ displayUnits: b[0] }),
    'pm:95': b => ({ communicationState: b[0] }),
    // Spec says 16 bytes; the PM5 returned 1.
    'pm:94': b => ({ screenContentVersion: b.length === 1 ? b[0] : hidAscii(b) }),
    'pm:ef': b => ({ fwUpdateInfoType: hidBE(b.slice(0, 2)), fwUpdateStatus: hidBE(b.slice(2, 4)) }),
    'pm:50': b => ({ ergNumber: b[0] }),

    // PM via 0x7E/0x7F, unverified
    'pm:81': b => ({ hwVersion: hidAscii(b) }),
    'pm:83': b => ({ tickTimebase: hidF32(b) }),
    'pm:9d': b => ({ cpuTickRate: b[0] }),
    'pm:8c': b => ({ languageType: b[0] }),
    'pm:eb': b => ({ dfCalibrationVerified: b[0] }),
    'pm:52': b => ({ userIdString: hidAscii(b) }),
    'pm:54': b => ({ userId: hidBE(b.slice(1, 5)) }),
    'pm:55': b => ({
        userProfileWeight: hidBE(b.slice(1, 3)),
        userProfileDob:    `${hidBE(b.slice(5, 7))}-${b[4]}-${b[3]}`,
        userProfileGender: b[7],
    }),
    'pm:56': b => ({ hrBeltMfgId: b[1], hrBeltDeviceType: b[2], hrBeltId: hidBE(b.slice(3, 5)) }),
    'pm:57': b => ({ extendedHrBeltMfgId: b[1], extendedHrBeltDeviceType: b[2], extendedHrBeltId: hidBE(b.slice(3, 7)) }),

    'pm:ec': b => ({ flywheelSpeed: hidBE(b) }),                      // rpm
    'pm:a8': b => ({ currentPace: hidBE(b) * 0.01 }),
    'pm:a9': b => ({ strokePower: hidBE(b) }),
    'pm:aa': b => ({ strokeCaloricBurnRate: hidBE(b) }),
    'pm:b3': b => ({ strokeRate: b[0] }),
    'pm:c0': b => ({ strokeRateState: b[0] }),
    'pm:c2': b => ({ encoderPeriod: hidF32(b) }),
    'pm:c7': b => ({ tickTime: hidBE(b) }),

    'pm:af': b => ({ averagePace: hidBE(b) * 0.01 }),
    'pm:b0': b => ({ averagePower: hidBE(b) }),
    'pm:b1': b => ({ totalAverageCaloricBurnRate: hidBE(b) }),
    'pm:b2': b => ({ totalCalories: hidBE(b) }),
    'pm:b5': b => ({ avgStrokeRate: b[0] }),
    'pm:a4': b => ({ totalWorkDistance: hidBE(b) }),
    'pm:a1': b => ({ projectedWorkTime: hidBE(b) }),
    'pm:a5': b => ({ projectedWorkDistance: hidBE(b) }),
    'pm:e8': b => ({
        workoutDurationType: b[0],
        // Time durations are 0.01 s, as on BLE; others are whole units.
        workoutDuration: hidBE(b.slice(1, 5)) * (b[0] === 0 ? 0.01 : 1),
    }),
    'pm:e9': b => ({ workOther: hidBE(b) }),
    'pm:be': b => ({ targetPaceTime: hidBE(b) * 0.01 }),

    'pm:ab': b => ({ splitAveragePace: hidBE(b) * 0.01 }),
    'pm:ac': b => ({ splitAveragePower: hidBE(b) }),
    'pm:ad': b => ({ splitAverageCaloricBurnRate: hidBE(b) }),
    'pm:ae': b => ({ splitAverageCalories: hidBE(b) }),
    'pm:b4': b => ({ splitIntervalAverageStrokeRate: b[0] }),
    'pm:b9': b => ({ splitIntervalTime: hidBE(b) * 0.1 }),
    'pm:ba': b => ({ lastSplitTime: hidBE(b) * 0.1 }),
    'pm:bb': b => ({ splitIntervalDistance: hidBE(b) }),
    'pm:bc': b => ({ lastSplitDistance: hidBE(b) }),

    'pm:a2': b => ({ totalRestTime: hidBE(b) * 0.01 }),
    'pm:a6': b => ({ restDistance: hidBE(b) }),
    'pm:a7': b => ({ totalRestDistance: hidBE(b) }),
    'pm:bd': b => ({ lastRestDistance: hidBE(b) }),
    'pm:b6': b => ({ averageHeartRate: b[0] }),
    'pm:b7': b => ({ endingHeartRate: b[0] }),
    'pm:b8': b => ({ restAverageHeartRate: b[0] }),
    'pm:c3': b => ({ heartRateState: b[0] }),
    'pm:93': b => ({ rowingState: b[0] }),
    'pm:8f': b => ({ operationalState: b[0] }),
    'pm:86': b => ({ screenType: b[0], screenValue: b[1], screenStatus: b[2] }),

    'pm:97': b => ({ batteryLevelPercent: b[0] }),
    'pm:84': b => ({ hrmStatus: b[0], hrmMfgId: b[1], hrmDeviceType: b[2], hrmDeviceNumber: hidBE(b.slice(3, 5)) }),
    'pm:ea': b => ({ extendedHrmStatus: b[0], extendedHrmMfgId: b[1], extendedHrmDeviceType: b[2], extendedHrmDeviceNumber: hidBE(b.slice(3, 7)) }),
    'pm:85': b => ({
        dateTime: `${hidBE(b.slice(5, 7))}-${String(b[3]).padStart(2, '0')}-${String(b[4]).padStart(2, '0')} ` +
                  `${b[0]}:${String(b[1]).padStart(2, '0')} ${b[2] ? 'PM' : 'AM'}`,
    }),
    'pm:92': b => ({ powerUpState: b[0] }),
    'pm:c8': b => ({ errorType: b[0] }),
    'pm:ca': b => ({ statusType: b[0] }),
    'pm:cb': b => ({ statusValue: b[0] }),
    'pm:cc': b => ({ epmStatus: b[0] }),
    'pm:cd': b => ({ displayUpdateTime: hidBE(b) }),
    'pm:99': b => ({ internalLogStartAddress: hidBE(b.slice(0, 4)), internalLogLastEntryLength: hidBE(b.slice(4, 6)) }),
};

// Fields for every known key in a parsed response; unknown keys are skipped.
function hidDecode(resp) {
    const out = {};
    for (const [k, b] of resp?.cmds ?? []) {
        if (k in HID_DECODERS) Object.assign(out, HID_DECODERS[k](b));
    }
    return out;
}

// ── Request frames ──────────────────────────────────────────────────
//
// The PM5 stops processing a frame at the first command it rejects: nothing
// after it is answered (seen on hardware). So in every frame, confirmed
// commands come first and unverified ones last, and unverified PM commands
// each get their own wrapper. Each frame's reply must fit one 120-byte
// report (pinned by test/pm5-hid.test.mjs).

const hidPm = (wrapper, cmd, ...data) =>
    data.length ? [wrapper, data.length + 2, cmd, data.length, ...data] : [wrapper, 1, cmd];
const hidCfg  = (cmd, ...data) => hidPm(0x7e, cmd, ...data);
const hidData = (cmd, ...data) => hidPm(0x7f, cmd, ...data);
// Machine type travels with every frame that carries a pace, so the pace
// printable can switch to /1000m on a bike.
const HID_MACHINE_TYPE = hidCfg(0xed);

const HID_RESET = [[0x81]];

// Read once at connect; merged into the `connected` event's data.
const HID_CONNECT_FRAMES = [
    [[0x91], [0x94], [0x92], [0x93], [0x9b], [0x9c], [0xa4], [0xab], [0x70, 1, 0]],
    [hidCfg(0x80), hidCfg(0x82), hidCfg(0x9a), hidCfg(0x81), hidCfg(0x83), hidCfg(0x9d)],
    [hidCfg(0x8a), hidCfg(0x8b), hidCfg(0x94), hidCfg(0x95), hidCfg(0xef), HID_MACHINE_TYPE, hidCfg(0x8c), hidCfg(0xeb)],
    // User number 0. TODO(live): check what user number the PM5 expects.
    [hidCfg(0x52, 0), hidCfg(0x54, 0), hidCfg(0x55, 0), hidCfg(0x56, 0), hidCfg(0x57, 0)],
];
// GET_ERG_NUMBER takes the HW address (from 0x82) as its argument.
const hidErgNumberFrame = hwAddress =>
    [hidCfg(0x50, hwAddress >>> 24, (hwAddress >>> 16) & 0xff, (hwAddress >>> 8) & 0xff, hwAddress & 0xff)];

// Every poll that isn't a workout poll (see #poll).
const HID_STROKE_FRAME = [
    [0xb4], [0x1a, 1, 0xbf], HID_MACHINE_TYPE,
    hidData(0xec), hidData(0xa8), hidData(0xa9), hidData(0xaa), hidData(0xb3), hidData(0xc0),
    hidData(0xc2), hidData(0xc7),
];

// Every 500 ms.
const HID_WORKOUT_FRAME = [
    [0xa0], [0xa1], [0xa6], [0xb4], [0xa3], [0xa7], [0xb0],
    [0x1a, 8, 0xc1, 0x89, 0x8d, 0x8e, 0x9f, 0xa0, 0xa3, 0xcf],
    HID_MACHINE_TYPE,
];

// Taken in turn, one every 500 ms, so each refreshes every 2 s.
const HID_ROTATING_FRAMES = [
    [   // totals and projections
        HID_MACHINE_TYPE,
        hidData(0xaf), hidData(0xb0), hidData(0xb1), hidData(0xb2), hidData(0xb5), hidData(0xa4),
        hidData(0xa1), hidData(0xa5), hidCfg(0xe8), hidCfg(0xe9), hidData(0xbe),
    ],
    [   // splits
        HID_MACHINE_TYPE,
        hidData(0xab), hidData(0xac), hidData(0xad), hidData(0xae), hidData(0xb4), hidData(0xb9),
        hidData(0xba), hidData(0xbb), hidData(0xbc),
    ],
    [   // stroke stats, rest, heart rate, state
        [0x1a, 3, 0x6e, 1, 0],
        hidData(0xa2), hidData(0xa6), hidData(0xa7), hidData(0xbd), hidData(0xb6), hidData(0xb7),
        hidData(0xb8), hidData(0xc3), hidCfg(0x93), hidCfg(0x8f), hidCfg(0x86),
    ],
    [   // device status
        [0x1a, 1, 0xc9],
        hidCfg(0x97), hidCfg(0x84), hidCfg(0xea), hidCfg(0x85), hidCfg(0x92), hidData(0xc8),
        hidData(0xca), hidData(0xcb), hidData(0xcc), hidData(0xcd), hidCfg(0x99),
    ],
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
        // one frame at a time, so replies can't interleave.
        await this.#query(HID_RESET);
        const info = {};
        for (const frame of HID_CONNECT_FRAMES) Object.assign(info, hidDecode(await this.#query(frame)));
        if (info.hwAddress !== undefined) {
            Object.assign(info, hidDecode(await this.#query(hidErgNumberFrame(info.hwAddress))));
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
    // Sends one frame and resolves with the next parsed reply, or null
    // after a second (a frame the PM5 drops entirely gets no reply).

    #query(commands) {
        return new Promise((resolve) => {
            const done = (resp) => {
                clearTimeout(timer);
                this.#device?.removeEventListener('inputreport', handler);
                resolve(resp);
            };
            const timer   = setTimeout(() => done(null), 1000);
            const handler = (e) => {
                if (e.reportId !== PM5HID.REPORT_ID) return;
                done(hidParseResponse(hidParseFrame(new Uint8Array(e.data.buffer))));
            };
            this.#device.addEventListener('inputreport', handler);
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
        const resp = hidParseResponse(hidParseFrame(new Uint8Array(event.data.buffer)));
        if (!resp || resp.cmds.size === 0) return; // status-only frame

        // Only the stroke frame asks for stroke state.
        if (resp.cmds.has('pm:bf')) {
            this.#dispatch('stroke', hidDecode(resp));
        } else {
            this.#dispatch('workout', { status: resp.status, ...hidDecode(resp) });
        }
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
        hidPaceSeconds, hidBuildFrame, hidParseFrame, hidParseResponse, hidDecode, HID_DECODERS,
        HID_CONNECT_FRAMES, HID_STROKE_FRAME, HID_WORKOUT_FRAME, HID_ROTATING_FRAMES, hidErgNumberFrame,
    };
}
