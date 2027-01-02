'use strict';

/*
 * EventTarget-native API (matches PM5HID so app.js is transport-agnostic):
 *
 *  const m = new PM5();
 *  m.addEventListener('connecting',   () => { });
 *  m.addEventListener('connected',    e  => { });  // e.data = monitor info
 *  m.addEventListener('disconnected', () => { });
 *
 *  // connect() prompts the device picker, so it needs a user gesture:
 *  document.querySelector('#connect').addEventListener('click', () => {
 *      m.connected() ? m.disconnect() : m.connect();
 *  });
 *
 *  // After 'connected', subscribe to the data events:
 *  for (const t of PM5.MESSAGE_EVENTS) m.addEventListener(t, e => { }); // e.data
 */

/*
 * From the Concept2 Performance Monitor Bluetooth Smart Communications
 * Interface Definition spec, v1.25, 8/29/17 11:19AM.
 *
 * Verify discovered services:
 * - https://googlechrome.github.io/samples/web-bluetooth/discover-services-and-characteristics.html
 *
 * Inspired from https://github.com/GoogleChromeLabs/rowing-monitor
 */
const services = {
    discovery:   { id: 'ce060000-43e5-11e4-916c-0800200c9a66' },
    information: { id: 'ce060010-43e5-11e4-916c-0800200c9a66' },
    control:     { id: 'ce060020-43e5-11e4-916c-0800200c9a66' },
    rowing:      { id: 'ce060030-43e5-11e4-916c-0800200c9a66' }
};

const characteristics = {
    informationService: {
        serialNumber:     { id: 'ce060012-43e5-11e4-916c-0800200c9a66', service: services.information },
        hardwareRevision: { id: 'ce060013-43e5-11e4-916c-0800200c9a66', service: services.information },
        firmwareRevision: { id: 'ce060014-43e5-11e4-916c-0800200c9a66', service: services.information },
        manufacturerName: { id: 'ce060015-43e5-11e4-916c-0800200c9a66', service: services.information },
        modelNumber:      { id: 'ce060011-43e5-11e4-916c-0800200c9a66', service: services.information },
        ergMachineType:   { id: 'ce060016-43e5-11e4-916c-0800200c9a66', service: services.information },
        attMtu:           { id: 'ce060017-43e5-11e4-916c-0800200c9a66', service: services.information },
        llDle:            { id: 'ce060018-43e5-11e4-916c-0800200c9a66', service: services.information }
    },
    controlService: {
        transmit: { id: 'ce060021-43e5-11e4-916c-0800200c9a66', service: services.control },
        receive:  { id: 'ce060022-43e5-11e4-916c-0800200c9a66', service: services.control }
    },
    rowingService: {
        generalStatus:                      { id: 'ce060031-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalStatus:                   { id: 'ce060032-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalStatus2:                  { id: 'ce060033-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        generalStatusRate:                  { id: 'ce060034-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        strokeData:                         { id: 'ce060035-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalStrokeData:               { id: 'ce060036-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        splitIntervalData:                  { id: 'ce060037-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalSplitIntervalData:        { id: 'ce060038-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        endOfWorkoutSummaryData:            { id: 'ce060039-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalEndOfWorkoutSummaryData:  { id: 'ce06003a-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        heartRateBeltInformation:           { id: 'ce06003b-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalEndOfWorkoutSummaryData2: { id: 'ce06003c-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        forceCurveData:                     { id: 'ce06003d-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalStatus3:                  { id: 'ce06003e-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        loggedWorkout:                      { id: 'ce06003f-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        additionalSplitIntervalData2:       { id: 'ce060042-43e5-11e4-916c-0800200c9a66', service: services.rowing },
        multiplexedInformation:             { id: 'ce060080-43e5-11e4-916c-0800200c9a66', service: services.rowing }
    }
};

// device.gatt.connect() can hang forever instead of rejecting -- seen when
// the OS Bluetooth stack still holds a bond/link from a previous session
// (e.g. a stray "Bluetooth device" left in the OS Bluetooth settings after
// an earlier disconnect). See https://github.com/GoogleChrome/samples/issues/668
// and README.md's "Known issue" note. Bounding it turns a stuck "Connecting"
// UI into an actionable error.
function withTimeout(promise, ms, message) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
    ]);
}

// Force curve (0x003D): one stroke's curve comes as several notifications.
// Byte 0: high nibble = notifications in this curve, low nibble = 16-bit
// values in this one; byte 1: sequence number from 0; then LSB-first values
// in lbf (docs/ble.md). `curve` collects them; returns the finished values
// on the last notification, else null. A gap in the sequence drops the
// curve rather than return a partial one. Mutates `curve`.
function bleForceCurveStep(curve, v) {
    const total = v[0] >> 4, n = v[0] & 0x0f, seq = v[1];
    if (seq === 0) { curve.values = []; curve.next = 0; }
    if (seq !== curve.next) { curve.values = []; curve.next = -1; return null; }
    for (let i = 0; i < n && 3 + 2 * i < v.length; i++) curve.values.push(v[2 + 2 * i] | (v[3 + 2 * i] << 8));
    curve.next++;
    if (curve.next < total) return null;
    const done = curve.values;
    curve.values = []; curve.next = -1;
    return done;
}

class PM5 extends EventTarget {

    // Data-event types app.js subscribes to for this transport. On real
    // hardware every rowing sub-message arrives multiplexed on 0x0080, so a
    // single event type carries all of them.
    // The force curve isn't multiplexed, and only firmware 1xx has it.
    static MESSAGE_EVENTS = ['multiplexed-information', 'force-curve'];

    // Event types whose characteristic some monitors lack: subscribing on
    // one of those logs and carries on instead of rejecting.
    static _optionalTypes = new Set(['force-curve']);

    // Maps event type name -> [rowingService characteristic key, handler method name]
    static _characteristicHandlers = {
        'general-status':                 ['generalStatus',                      '_cbGeneralStatus'],
        'additional-status':              ['additionalStatus',                   '_cbAdditionalStatus'],
        'additional-status2':             ['additionalStatus2',                  '_cbAdditionalStatus2'],
        'stroke-data':                    ['strokeData',                         '_cbStrokeData'],
        'additional-stroke-data':         ['additionalStrokeData',               '_cbAdditionalStrokeData'],
        'split-interval-data':            ['splitIntervalData',                  '_cbSplitIntervalData'],
        'additional-split-interval-data': ['additionalSplitIntervalData',        '_cbAdditionalSplitIntervalData'],
        'workout-end':                    ['endOfWorkoutSummaryData',             '_cbEndOfWorkoutSummaryData'],
        'additional-workout-end':         ['additionalEndOfWorkoutSummaryData',  '_cbAdditionalEndOfWorkoutSummaryData'],
        'heart-rate-belt-information':    ['heartRateBeltInformation',           '_cbHeartRateBeltInformation'],
        'additional-workout-end2':        ['additionalEndOfWorkoutSummaryData2', '_cbAdditionalEndOfWorkoutSummaryData2'],
        'additional-status3':             ['additionalStatus3',                  '_cbAdditionalStatus3'],
        'logged-workout':                 ['loggedWorkout',                      '_cbLoggedWorkout'],
        'additional-split-interval-data2': ['additionalSplitIntervalData2',      '_cbAdditionalSplitIntervalData2'],
        'multiplexed-information':        ['multiplexedInformation',             '_cbMultiplexedInformation'],
        // Only on firmware 1xx (not the 0-39 line, the spec's "PM5v1";
        // see docs/monitors.md), so it's in _optionalTypes.
        'force-curve':                    ['forceCurveData',                     '_cbForceCurveData'],
    };

    // Maps multiplexed characteristic byte -> handler method name
    static _multiplexedHandlers = {
        0x31: '_cbGeneralStatus',
        0x32: '_cbAdditionalStatus',
        0x33: '_cbAdditionalStatus2',
        0x35: '_cbStrokeData',
        0x36: '_cbAdditionalStrokeData',
        0x37: '_cbSplitIntervalData',
        0x38: '_cbAdditionalSplitIntervalData',
        0x39: '_cbEndOfWorkoutSummaryData',
        0x3a: '_cbAdditionalEndOfWorkoutSummaryData',
        0x3b: '_cbHeartRateBeltInformation',
        0x3c: '_cbAdditionalEndOfWorkoutSummaryData2',
        0x3e: '_cbAdditionalStatus3',
        0x3f: '_cbLoggedWorkout',
        0x42: '_cbAdditionalSplitIntervalData2',
    };

    constructor() {
        super();
        this._idObjectMap = new Map();  // service/characteristic id -> BT object cache
        this._listenerMap = new Map();  // characteristic id -> bound handler (for removal)
        this._typeListeners = new Map(); // data event type -> Set of callbacks
        this._typeOps = new Map();       // data event type -> last start/stop promise
        this._curve = { values: [], next: -1 }; // force curve being joined
        this._strokeCount = undefined;   // from the last stroke data, for the curve that follows it
        this._t0 = 0;                    // connect time, for force-curve `t`
        this._curveFeed = null;          // internal multiplexed listener for force-curve's stroke count
        this._csafeReady = null;         // promise: CSAFE replies are being listened for
        this._csafeQueue = Promise.resolve(); // the last csafe() call, settled
        this._csafePending = null;       // { buf, resolve, reject } for the frame in flight
    }

    // Runs a start/stop for `type` after the previous one has settled, so a
    // stop can't overtake the start it follows. A failure doesn't block the
    // next operation, but the caller still sees it.
    _queueTypeOp(type, op) {
        const run = (this._typeOps.get(type) ?? Promise.resolve()).catch(() => {}).then(op);
        this._typeOps.set(type, run);
        return run;
    }

    // Public lifecycle: matches PM5HID so app.js is transport-agnostic.
    // Emits 'connecting', then 'connected' (data = monitor info), and
    // 'disconnected' when the GATT link drops (or disconnect() is called).
    async connect() {
        this._dispatchLifecycle('connecting');
        await this.#openGatt();
        const info = await this.getMonitorInformation().catch(() => ({}));
        // The link can drop during the reads; 'disconnected' has already fired.
        if (!this.connected()) return;
        this._t0 = Date.now();
        this._dispatchLifecycle('connected', info);
    }

    _dispatchLifecycle(type, data = null) {
        const event = new Event(type);
        event.source = this;
        event.data = data;
        this.dispatchEvent(event);
    }

    // A data event type's characteristic notifies while it has listeners:
    // started for the first, stopped after the last, so extra listeners
    // neither duplicate events nor, when removed, silence the others. A start
    // that fails forgets its callback, so the next add tries again.
    addEventListener(type, callback) {
        // A curve takes its stroke count from the stroke data before it,
        // which arrives multiplexed: keep that flowing while anyone listens
        // for curves, whether or not they listen to it themselves.
        if (type === 'force-curve' && !this._curveFeed) {
            this._curveFeed = () => {};
            this.addEventListener('multiplexed-information', this._curveFeed)?.catch(() => {});
        }
        super.addEventListener(type, callback);
        const entry = PM5._characteristicHandlers[type];
        if (!entry) return;
        const set = this._typeListeners.get(type) ?? new Set();
        this._typeListeners.set(type, set);
        const first = set.size === 0;
        set.add(callback);
        if (!first) return Promise.resolve();
        const [charName, cbName] = entry;
        return this._queueTypeOp(type, () => this._setupCharacteristicValueListener(
            characteristics.rowingService[charName],
            (e) => this[cbName](e)
        )).catch(err => {
            set.delete(callback);
            if (set.size === 0) this._dropCurveFeed(type);
            // Only a missing characteristic is expected; anything else
            // (e.g. a transient GATT error) still reaches the caller.
            if (PM5._optionalTypes.has(type) && err?.name === 'NotFoundError') {
                console.log(`${type}: not available on this monitor`);
                return;
            }
            throw err;
        });
    }

    // Stops the internal stroke-data listener once nobody listens for curves.
    _dropCurveFeed(type) {
        if (type !== 'force-curve' || !this._curveFeed) return;
        const feed = this._curveFeed;
        this._curveFeed = null;
        this.removeEventListener('multiplexed-information', feed)?.catch(() => {});
    }

    removeEventListener(type, callback) {
        super.removeEventListener(type, callback);
        const entry = PM5._characteristicHandlers[type];
        const set = this._typeListeners.get(type);
        if (!entry || !set?.delete(callback) || set.size > 0) return Promise.resolve();
        this._dropCurveFeed(type);
        if (!this.connected()) return Promise.resolve();
        const [charName] = entry;
        return this._queueTypeOp(type, () =>
            this._teardownCharacteristicValueListener(characteristics.rowingService[charName]));
    }

    async #openGatt() {
        if (!navigator.bluetooth) {
            throw new Error('Bluetooth not available');
        }

        const device = await navigator.bluetooth.requestDevice({
            // Any of these (Chrome ORs filters). Firmware 178 can advertise
            // FTMS (0x1826) and device info instead of the discovery service,
            // so filtering on that alone leaves the chooser empty.
            filters: [
                { services: [services.discovery.id] },
                { services: [services.information.id] },
                { namePrefix: 'PM5' },
            ],
            optionalServices: [
                services.information.id,
                services.control.id,
                services.rowing.id
            ]
        });

        this.device = device;

        const onGattDisconnect = () => {
            this.device.removeEventListener('gattserverdisconnected', onGattDisconnect);
            this._idObjectMap.clear();
            this._listenerMap.clear();
            this._typeListeners.clear(); // a reconnect starts notifications afresh
            this._typeOps.clear();
            this._curveFeed = null;
            this._csafeReady = null;
            this._csafePending?.reject(new Error('PM5 disconnected before it replied'));
            this._dispatchLifecycle('disconnected');
        };
        this.device.addEventListener('gattserverdisconnected', onGattDisconnect);

        this.server = await withTimeout(
            device.gatt.connect(),
            15000,
            "Connection timed out. The PM5 may still be linked to this computer's Bluetooth "
                + "stack from a previous session -- check your OS Bluetooth device list, remove/"
                + 'forget any generic "Bluetooth device" entry for the PM5, then try again.'
        );
    }

    disconnect() {
        if (!this.connected()) {
            console.log("disconnect: wasn't connected");
            return;
        }
        this.device.gatt.disconnect();
    }

    connected() {
        return this.device?.gatt?.connected ?? false;
    }

    async _getService(service) {
        if (this._idObjectMap.has(service.id)) {
            return this._idObjectMap.get(service.id);
        }
        try {
            const s = await this.server.getPrimaryService(service.id);
            this._idObjectMap.set(service.id, s);
            return s;
        } catch (error) {
            console.log(`getPrimaryService(${service.id}) failed`);
            throw error;
        }
    }

    async _getCharacteristic(characteristic) {
        if (this._idObjectMap.has(characteristic.id)) {
            return this._idObjectMap.get(characteristic.id);
        }
        try {
            const service = await this._getService(characteristic.service);
            const c = await service.getCharacteristic(characteristic.id);
            this._idObjectMap.set(characteristic.id, c);
            return c;
        } catch (error) {
            console.log(`getCharacteristic(${characteristic.id}) failed: ${error}`);
            throw error;
        }
    }

    async _setupCharacteristicValueListener(characteristic, handler) {
        try {
            const c = await this._getCharacteristic(characteristic);
            await c.startNotifications();
            this._listenerMap.set(characteristic.id, handler);
            c.addEventListener('characteristicvaluechanged', handler);
        } catch (error) {
            console.log(`_setupCharacteristicValueListener(${characteristic.id}) failed: ${error}`);
            throw error;
        }
    }

    async _teardownCharacteristicValueListener(characteristic) {
        try {
            const c = await this._getCharacteristic(characteristic);
            await c.stopNotifications();
            const handler = this._listenerMap.get(characteristic.id);
            if (handler) {
                c.removeEventListener('characteristicvaluechanged', handler);
                this._listenerMap.delete(characteristic.id);
            }
        } catch (error) {
            console.log(`_teardownCharacteristicValueListener(${characteristic.id}) failed: ${error}`);
            throw error;
        }
    }

    _dispatch(type, e, data) {
        const event = new Event(type);
        event.source = this;
        event.raw = e.target.value;
        event.data = data;
        this.dispatchEvent(event);
    }

    _cbMultiplexedInformation(e) {
        const id = e.target.value.getUint8(0);
        const handlerName = PM5._multiplexedHandlers[id];
        if (handlerName) {
            this[handlerName](e, true);
        } else {
            console.log(`unhandled characteristic 0x${id.toString(16)}`);
        }
    }

    // 0x003d is not multiplexed. It follows the stroke data (0x0035) for
    // the same stroke, ~100 ms after it (seen on monitor C), so the curve
    // takes that stroke count.
    _cbForceCurveData(e) {
        const v = new Uint8Array(e.target.value.buffer, e.target.value.byteOffset, e.target.value.byteLength);
        const forceCurve = bleForceCurveStep(this._curve, v);
        if (forceCurve) {
            this._dispatch('force-curve', e, { forceCurve, strokeCount: this._strokeCount, t: Date.now() - this._t0 });
        }
    }

    /*
     * CSAFE equivalent commands:
     *
     * elapsedTime          = N/A
     * distance             = N/A
     * workoutType          = CSAFE_PM_GET_WORKOUTTYPE
     * intervalType         = CSAFE_PM_GET_INTERVALTYPE
     * workoutState         = CSAFE_PM_GET_WORKOUTSTATE
     * rowingState          = CSAFE_PM_GET_ROWINGSTATE
     * strokeState          = CSAFE_PM_GET_STROKESTATE
     * totalWorkDistance    = CSAFE_PM_GET_WORKDISTANCE
     * workoutDuration      = CSAFE_PM_GET_WORKOUTDURATION
     * workoutDurationType  = CSAFE_PM_GET_WORKOUTDURATION
     * dragFactor           = CSAFE_PM_GET_DRAGFACTOR
     */
    _extractGeneralStatus(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        const data = {
            elapsedTime:         (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            distance:            (v[o+3] + (v[o+4] << 8) + (v[o+5] << 16)) * 0.1,
            workoutType:         v[o+6],
            intervalType:        v[o+7],
            workoutState:        v[o+8],
            rowingState:         v[o+9],
            strokeState:         v[o+10],
            totalWorkDistance:   (v[o+11] + (v[o+12] << 8) + (v[o+13] << 16)),
            workoutDuration:     (v[o+14] + (v[o+15] << 8) + (v[o+16] << 16)),
            workoutDurationType: v[o+17],
            dragFactor:          v[o+18]
        };

        /*
         * C2 BT CID: page 11, 0x0031 characteristic
         * "Workout Duration Lo (if time, 0.01 sec lsb)"
         *
         * enum DurationTypes {
         *      CSAFE_TIME_DURATION     = 0,
         *      CSAFE_CALORIES_DURATION = 0x40,
         *      CSAFE_DISTANCE_DURATION = 0x80,
         *      CSAFE_WATTS_DURATION    = 0xc0
         * }
         */
        if (data.workoutDurationType == 0x0) {
            data.workoutDuration *= 0.01;
        }

        return data;
    }

    _cbGeneralStatus(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'general-status',
            e,
            this._extractGeneralStatus(e, multiplexed)
        );
    }

    /*
     * CSAFE equivalent commands:
     *
     * elapsedTime  = N/A
     * speed        = CSAFE_GETSPEED
     * strokeRate   = CSAFE_PM_GET_STROKESTATE
     * heartRate    = CSAFE_PM_GET_AVG_HEARTRATE
     * currentPace  = N/A
     * averagePace  = CSAFE_PM_GET_TOTAL_AVG_500MPACE
     * restDistance = CSAFE_PM_GET_RESTDISTANCE
     * restTime     = CSAFE_PM_GET_RESTTIME
     */
    _extractAdditionalStatus(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);
        const r = {
            elapsedTime:  (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            speed:        (v[o+3] + (v[o+4] << 8)) * 0.001,
            strokeRate:   v[o+5],
            heartRate:    v[o+6],
            currentPace:  (v[o+7] + (v[o+8] << 8)) * 0.01,
            averagePace:  (v[o+9] + (v[o+10] << 8)) * 0.01,
            restDistance: (v[o+11] + (v[o+12] << 8)),
            restTime:     (v[o+13] + (v[o+14] << 8) + (v[o+15] << 16)) * 0.01,
        };

        if (multiplexed) {
            r.averagePower   = v[o+16] + (v[o+17] << 8);
            r.ergMachineType = v[o+18];
        } else {
            r.ergMachineType = v[o+16];
        }

        return r;
    }

    _cbAdditionalStatus(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'additional-status',
            e,
            this._extractAdditionalStatus(e, multiplexed)
        );
    }

    /*
     * CSAFE equivalent commands:
     *
     * elapsedTime          = N/A
     * intervalCount        = CSAFE_PM_GET_WORKOUTINTERVALCOUNT
     * averagePower         = CSAFE_PM_GET_TOTAL_AVG_POWER
     * totalCalories        = CSAFE_PM_GET_TOTAL_AVG_CALORIES
     * splitAveragePace     = CSAFE_PM_GET_SPLIT_AVG_500MPACE
     * splitAveragePower    = CSAFE_PM_GET_SPLIT_AVG_POWER
     * splitAverageCalories = CSAFE_PM_GET_SPLIT_AVG_CALORIES
     * lastSplitTime        = CSAFE_PM_GET_LAST_SPLITTIME
     * lastSplitDistance    = CSAFE_PM_GET_LAST_SPLITDISTANCE
     */
    _extractAdditionalStatus2(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        const r = {
            elapsedTime:   (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            intervalCount: v[o+3],
        };

        if (!multiplexed) {
            r.averagePower = (v[o+4] + (v[o+5] << 8));
        }

        // Non-multiplexed has averagePower at o+4..5, shifting subsequent fields by 2 bytes
        const p = multiplexed ? 0 : 2;
        r.totalCalories       = (v[o+4+p]  + (v[o+5+p]  << 8));
        r.splitAveragePace    = (v[o+6+p]  + (v[o+7+p]  << 8)) * 0.01;
        r.splitAveragePower   = (v[o+8+p]  + (v[o+9+p]  << 8));
        r.splitAverageCalories= (v[o+10+p] + (v[o+11+p] << 8));
        r.lastSplitTime       = (v[o+12+p] + (v[o+13+p] << 8) + (v[o+14+p] << 16));
        r.lastSplitDistance   = (v[o+15+p] + (v[o+16+p] << 8) + (v[o+17+p] << 16));

        return r;
    }

    _cbAdditionalStatus2(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'additional-status2',
            e,
            this._extractAdditionalStatus2(e, multiplexed)
        );
    }

    /*
     * CSAFE equivalent commands:
     *
     * elapsedTime          = N/A
     * distance             = N/A
     * driveLength          = CSAFE_PM_GET_STROKESTATS
     * driveTime            = CSAFE_PM_GET_STROKESTATS
     * strokeRecoveryTime   = CSAFE_PM_GET_STROKESTATS
     * strokeDistance       = CSAFE_PM_GET_STROKESTATS
     * peakDriveForce       = CSAFE_PM_GET_STROKESTATS
     * averageDriveForce    = CSAFE_PM_GET_STROKESTATS
     * workPerStroke        = CSAFE_PM_GET_STROKESTATS
     * strokeCount          = CSAFE_PM_GET_STROKESTATS
     */
    _extractStrokeData(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        const r = {
            elapsedTime:       (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            distance:          (v[o+3] + (v[o+4] << 8) + (v[o+5] << 16)) * 0.1,
            driveLength:       v[o+6] * 0.01,
            driveTime:         v[o+7] * 0.01,
            strokeRecoveryTime:(v[o+8] + (v[o+9] << 8)) * 0.01,
            strokeDistance:    (v[o+10] + (v[o+11] << 8)) * 0.01,
            peakDriveForce:    (v[o+12] + (v[o+13] << 8)) * 0.1,   /* pounds */
            averageDriveForce: (v[o+14] + (v[o+15] << 8)) * 0.1,   /* pounds */
        };

        if (multiplexed) {
            r.strokeCount = (v[o+16] + (v[o+17] << 8));
        } else {
            r.workPerStroke = (v[o+16] + (v[o+17] << 8));
            r.strokeCount   = (v[o+18] + (v[o+19] << 8));
        }

        return r;
    }

    _cbStrokeData(e, multiplexed = false) {
        const data = this._extractStrokeData(e, multiplexed);
        this._strokeCount = data.strokeCount;
        this._dispatch(multiplexed ? 'multiplexed-information' : 'stroke-data', e, data);
    }

    /*
     * CSAFE equivalent commands:
     *
     * elapsedTime          = N/A
     * strokePower          = CSAFE_PM_GET_STROKE_POWER
     * strokeCaloricBurnRate= CSAFE_PM_GET_STROKE_CALORICBURNRATE
     * strokeCount          = CSAFE_PM_GET_STROKESTATS
     * projectedWorkTime    = N/A
     * projectedWorkDistance= N/A
     * workPerStroke        = N/A
     */
    _extractAdditionalStrokeData(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        const r = {
            elapsedTime:          (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            strokePower:          (v[o+3] + (v[o+4] << 8)),
            strokeCaloricBurnRate:(v[o+5] + (v[o+6] << 8)),
            strokeCount:          (v[o+7] + (v[o+8] << 8)),
            projectedWorkTime:    (v[o+9] + (v[o+10] << 8) + (v[o+11] << 16)),
            projectedWorkDistance:(v[o+12] + (v[o+13] << 8) + (v[o+14] << 16)),
        };

        if (multiplexed) {
            r.workPerStroke = (v[o+15] + (v[o+16] << 8));
        } else {
            r.projectedWorkOther = (v[o+15] + (v[o+16] << 8) + (v[o+17] << 16));
        }

        return r;
    }

    _cbAdditionalStrokeData(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'additional-stroke-data',
            e,
            this._extractAdditionalStrokeData(e, multiplexed)
        );
    }

    /*
     * CSAFE equivalent commands: all N/A
     */
    _extractSplitIntervalData(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        return {
            elapsedTime:           (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            distance:              (v[o+3] + (v[o+4] << 8) + (v[o+5] << 16)) * 0.1,
            splitIntervalTime:     (v[o+6] + (v[o+7] << 8) + (v[o+8] << 16)) * 0.1,
            splitIntervalDistance: (v[o+9] + (v[o+10] << 8) + (v[o+11] << 16)),
            intervalRestTime:      v[o+12] + (v[o+13] << 8),
            intervalRestDistance:  v[o+14] + (v[o+15] << 8),
            splitIntervalType:     v[o+16],
            splitIntervalNumber:   v[o+17]
        };
    }

    _cbSplitIntervalData(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'split-interval-data',
            e,
            this._extractSplitIntervalData(e, multiplexed)
        );
    }

    /*
     * CSAFE equivalent commands: all N/A
     */
    _extractAdditionalSplitIntervalData(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        return {
            elapsedTime:                    (v[o+0] + (v[o+1] << 8) + (v[o+2] << 16)) * 0.01,
            splitIntervalAverageStrokeRate: v[o+3],
            splitIntervalWorkHeartrate:     v[o+4],
            splitIntervalRestHeartRate:     v[o+5],
            splitIntervalAveragePace:       (v[o+6] + (v[o+7] << 8)) * 0.1,
            splitIntervalTotalCalories:     (v[o+8] + (v[o+9] << 8)),
            splitIntervalAverageCalories:   (v[o+10] + (v[o+11] << 8)),
            splitIntervalSpeed:             (v[o+12] + (v[o+13] << 8)) * 0.001,
            splitIntervalPower:             (v[o+14] + (v[o+15] << 8)),
            splitAverageDragFactor:         v[o+16],
            splitIntervalNumber:            v[o+17]
        };
    }

    _cbAdditionalSplitIntervalData(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'additional-split-interval-data',
            e,
            this._extractAdditionalSplitIntervalData(e, multiplexed)
        );
    }

    /*
     * CSAFE equivalent commands: all N/A
     */
    _extractEndOfWorkoutSummary(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        const r = {
            logEntryDate:      (v[o+0] + (v[o+1] << 8)),
            logEntryTime:      (v[o+2] + (v[o+3] << 8)),
            timeElapsed:       (v[o+4] + (v[o+5] << 8) + (v[o+6] << 16)) * 0.01,
            distance:          (v[o+7] + (v[o+8] << 8) + (v[o+9] << 16)) * 0.1,
            avgStrokeRate:     v[o+10],
            endingHeartRate:   v[o+11],
            averageHeartRate:  v[o+12],
            minHeartRate:      v[o+13],
            maxHeartRate:      v[o+14],
            dragFactorAverage: v[o+15],
            recoveryHeartRate: v[o+16],
            workoutType:       v[o+17],
        };

        if (!multiplexed) {
            r.averagePace = (v[o+18] + (v[o+19] << 8)) * 0.1;
        }

        return r;
    }

    _cbEndOfWorkoutSummaryData(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'workout-end',
            e,
            this._extractEndOfWorkoutSummary(e, multiplexed)
        );
    }

    _extractAdditionalEndOfWorkoutSummary(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        const r = {
            logEntryDate:      (v[o+0] + (v[o+1] << 8)),
            logEntryTime:      (v[o+2] + (v[o+3] << 8)),
        };

        if (!multiplexed) {
            r.splitIntervalType = v[o+4];
        }

        // Non-mux has splitIntervalType at o+4 (1 byte), shifting Size to o+5.
        // Multiplexed omits that byte, so Size starts at o+4.
        const s = multiplexed ? o+4 : o+5;
        r.splitIntervalSize  = (v[s+0] + (v[s+1] << 8));
        r.splitIntervalCount = v[s+2];
        r.totalCalories      = (v[s+3] + (v[s+4] << 8));
        r.watts              = (v[s+5] + (v[s+6] << 8));
        r.totalRestDistance  = (v[s+7] + (v[s+8] << 8) + (v[s+9] << 16));
        r.intervalRestTime   = (v[s+10] + (v[s+11] << 8));
        r.averageCalories    = (v[s+12] + (v[s+13] << 8));

        return r;
    }

    _cbAdditionalEndOfWorkoutSummaryData(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'additional-workout-end',
            e,
            this._extractAdditionalEndOfWorkoutSummary(e, multiplexed)
        );
    }

    _extractHeartRateBeltInformation(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        return {
            manufacturerId: v[o+0],
            deviceType:     v[o+1],
            beltId:         v[o+2] + (v[o+3] << 8) + (v[o+4] << 16) + (v[o+5] << 24)
        };
    }

    _cbHeartRateBeltInformation(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'heart-rate-belt-information',
            e,
            this._extractHeartRateBeltInformation(e, multiplexed)
        );
    }

    _extractAdditionalEndOfWorkoutSummaryData2(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);

        return {
            logEntryDate:                  (v[o+0] + (v[o+1] << 8)),
            logEntryTime:                  (v[o+2] + (v[o+3] << 8)),
            averagePace:                   (v[o+4] + (v[o+5] << 8)),
            gameIdentifierWorkoutVerified: v[o+6],
            gameScore:                     (v[o+7] + (v[o+8] << 8)),
            ergMachineType:                v[o+9],
            totalWattMinutes:              (v[o+10] + (v[o+11] << 8) + (v[o+12] << 16))
        };
    }

    _cbAdditionalEndOfWorkoutSummaryData2(e, multiplexed = false) {
        this._dispatch(
            multiplexed ? 'multiplexed-information' : 'additional-workout-end2',
            e,
            this._extractAdditionalEndOfWorkoutSummaryData2(e, multiplexed)
        );
    }

    // 0x003E, firmware 172+ (v0.31 spec). A 2025 spec revision added a
    // battery byte (19 bytes); the spec's multiplexed table still shows 18,
    // but firmware 178 sends the battery byte in both forms. So battery is
    // read only when the payload is long enough. Seen on hardware while
    // rowing (docs/ble.md): all but calibration, game and battery, which
    // read 0. Multiplexed watt-minutes are suspect: 4096 where 194 was due.
    _extractAdditionalStatus3(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);
        const b = v.length - o >= 19 ? 1 : 0; // battery byte present
        const data = {
            operationalState:         v[o+0],
            workoutVerificationState: v[o+1],
            screenNumber:             v[o+2] + (v[o+3] << 8),
            lastError:                v[o+4] + (v[o+5] << 8),
            calibrationMode:          v[o+6],
            calibrationState:         v[o+7],
            calibrationStatus:        v[o+8],
            gameId:                   v[o+9],
            gameScore:                v[o+10] + (v[o+11] << 8),
            totalWattMinutes:         v[o+b+12] + (v[o+b+13] << 8) + (v[o+b+14] << 16),
            splitWattMinutes:         v[o+b+15] + (v[o+b+16] << 8) + (v[o+b+17] << 16),
        };
        if (b) data.batteryLevelPercent = v[o+12];
        return data;
    }

    _cbAdditionalStatus3(e, multiplexed = false) {
        this._dispatch(multiplexed ? 'multiplexed-information' : 'additional-status3', e,
            this._extractAdditionalStatus3(e, multiplexed));
    }

    // 0x003F, firmware 172+. The 8-byte hash doesn't fit a JS number, so it's
    // a hex string (most significant byte first). Firmware 178 sends 19 bytes,
    // not the spec's 15; the last four were 0. Not seen multiplexed yet.
    _extractLoggedWorkout(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);
        return {
            workoutHash:        Array.from(v.slice(o, o + 8)).reverse().map(x => x.toString(16).padStart(2, '0')).join(''),
            internalLogAddress: (v[o+8] + (v[o+9] << 8) + (v[o+10] << 16) + (v[o+11] << 24)) >>> 0,
            workoutSize:        v[o+12] + (v[o+13] << 8),
            ergMachineType:     v[o+14],
        };
    }

    _cbLoggedWorkout(e, multiplexed = false) {
        this._dispatch(multiplexed ? 'multiplexed-information' : 'logged-workout', e,
            this._extractLoggedWorkout(e, multiplexed));
    }

    // 0x0042, firmware 178.30+. Seen only multiplexed, with a 4th byte the
    // spec doesn't list: the interval number, as in 0x0037.
    _extractAdditionalSplitIntervalData2(e, multiplexed = false) {
        const o = multiplexed ? 1 : 0;
        const v = new Uint8Array(e.target.value.buffer);
        const data = { splitWattMinutes: v[o] + (v[o+1] << 8) + (v[o+2] << 16) };
        if (v.length > o + 3) data.splitIntervalNumber = v[o+3];
        return data;
    }

    _cbAdditionalSplitIntervalData2(e, multiplexed = false) {
        this._dispatch(multiplexed ? 'multiplexed-information' : 'additional-split-interval-data2', e,
            this._extractAdditionalSplitIntervalData2(e, multiplexed));
    }

    // Strings are fixed-size fields, padded with NULs (e.g. "PM5" in 16 bytes).
    async _getStringCharacteristicValue(characteristic) {
        const decoder = new TextDecoder('utf-8');
        const c = await this._getCharacteristic(characteristic);
        const v = await c.readValue();
        return decoder.decode(v).replace(/\0+$/, '');
    }

    async _getUintCharacteristicValue(characteristic) {
        const c = await this._getCharacteristic(characteristic);
        const v = await c.readValue();
        return v.byteLength >= 2 ? v.getUint16(0, true) : v.getUint8(0);
    }

    // 0x0034: how often general and additional status notify. 0 = 1 s,
    // 1 = 500 ms (the PM's default), 2 = 250 ms, 3 = 100 ms. Not part of the
    // shared transport interface: call it as monitor.setStatusRate?.(3).
    async setStatusRate(rate) {
        if (![0, 1, 2, 3].includes(rate)) throw new RangeError(`status rate must be 0-3, got ${rate}`);
        const c = await this._getCharacteristic(characteristics.rowingService.generalStatusRate);
        await c.writeValueWithResponse(Uint8Array.of(rate));
    }

    async getStatusRate() {
        return this._getUintCharacteristicValue(characteristics.rowingService.generalStatusRate);
    }

    // Sends one CSAFE frame (a list of command byte arrays, as in pm5-hid.js)
    // and resolves with its parsed reply, { status, rejected, cmds }. Rejects
    // if the PM5 refuses a command (it also shows "Code 128"), doesn't reply
    // in 2 s, or disconnects. Calls queue: the PM5 handles one frame at a
    // time, ~0.2 s each. Needs pm5-hid.js loaded, for the framing. Bluetooth
    // only, so not part of the shared transport interface. See docs/ble.md.
    csafe(commands) {
        const run = this._csafeQueue.then(() => this._csafeExchange(commands));
        this._csafeQueue = run.catch(() => {});
        return run;
    }

    async _csafeExchange(commands) {
        if (typeof hidBuildFrame === 'undefined') throw new Error('PM5.csafe() needs lib/pm5-hid.js loaded');
        if (!this.connected()) throw new Error('PM5 not connected');
        const control = characteristics.controlService;
        this._csafeReady ??= this._setupCharacteristicValueListener(control.receive, e => this._cbCsafe(e));
        try {
            await this._csafeReady;
        } catch (err) {
            this._csafeReady = null; // so the next call tries again
            throw err;
        }
        const tx = await this._getCharacteristic(control.transmit);

        const padded = hidBuildFrame(commands);
        const frame = padded.slice(0, padded.indexOf(0xf2) + 1); // drop the USB padding
        const reply = new Promise((resolve, reject) => { this._csafePending = { buf: [], resolve, reject }; });
        reply.catch(() => {}); // a failed write throws first, leaving nobody to catch this
        try {
            // The characteristic takes at most 20 bytes per write.
            for (let i = 0; i < frame.length; i += 20) await tx.writeValueWithResponse(frame.slice(i, i + 20));
            // ponytail: takes the next reply as this frame's, so one over 2 s
            // late would be read as the following call's. None seen; match on
            // command ids if it happens.
            const resp = hidParseResponse(hidParseFrame(await withTimeout(reply, 2000, 'The PM5 did not reply')));
            if (!resp) throw new Error('The PM5 sent a malformed reply');
            if (resp.rejected) throw new Error('The PM5 rejected a command');
            return resp;
        } finally {
            this._csafePending = null;
        }
    }

    // A reply arrives in notifications of up to 20 bytes: 0xf1 ... 0xf2.
    _cbCsafe(e) {
        const pending = this._csafePending;
        if (!pending) return;
        const v = e.target.value;
        for (const b of new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) {
            if (b === 0xf1) pending.buf = [b];
            else if (pending.buf.length) pending.buf.push(b);
            if (b === 0xf2 && pending.buf.length) { pending.resolve(Uint8Array.from(pending.buf)); return; }
        }
    }

    getSerialNumber() {
        return this._getStringCharacteristicValue(characteristics.informationService.serialNumber);
    }

    getHardwareRevision() {
        return this._getStringCharacteristicValue(characteristics.informationService.hardwareRevision);
    }

    getFirmwareRevision() {
        return this._getStringCharacteristicValue(characteristics.informationService.firmwareRevision);
    }

    getManufacturerName() {
        return this._getStringCharacteristicValue(characteristics.informationService.manufacturerName);
    }

    // Every device-info read that works. Older firmware lacks some of these
    // characteristics (model number and machine type need 150+, MTU and DLE
    // 168.050+), so one missing read mustn't empty the rest.
    async getMonitorInformation() {
        const info = characteristics.informationService;
        const reads = {
            serialNumber:     () => this.getSerialNumber(),
            hardwareRevision: () => this.getHardwareRevision(),
            firmwareRevision: () => this.getFirmwareRevision(),
            manufacturerName: () => this.getManufacturerName(),
            modelNumber:      () => this._getStringCharacteristicValue(info.modelNumber),
            ergMachineType:   () => this._getUintCharacteristicValue(info.ergMachineType),
            attMtu:           () => this._getUintCharacteristicValue(info.attMtu),
            llDle:            () => this._getUintCharacteristicValue(info.llDle),
        };
        const keys = Object.keys(reads);
        const results = await Promise.allSettled(keys.map(k => reads[k]()));
        return Object.fromEntries(keys.flatMap((k, i) => results[i].status === 'fulfilled' ? [[k, results[i].value]] : []));
    }
}

// ponytail: export shim so test/pm5-ble.test.mjs can import the timeout
// helper and drive PM5's decoders under node; a no-op in the browser (no
// `module`).
if (typeof module !== 'undefined') {
    module.exports = { withTimeout, bleForceCurveStep, PM5 };
}
