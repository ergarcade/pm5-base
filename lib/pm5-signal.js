// Turns PM5 events from any transport into the numbers most products want:
// watts, stroke rate, pace, distance, time, and whether anyone is rowing. No DOM.

const STOPPED_AFTER_MS = 4000;  // distance unchanged this long = stopped

class PM5Signal {
    watts = 0;
    strokeRate = 0;
    // Null until the monitor says. All three keep their last value when rowing stops.
    pace = null;        // seconds per 500 m, whatever the machine
    distance = null;    // metres
    time = null;        // seconds
    machine = undefined; // ergMachineType: a BikeErg shows pace per 1000 m
    #movedAt = -Infinity;
    #hasStrokePower = false;

    // `data` is a PM5 event's data, `now` a millisecond clock.
    update(data, now) {
        if (!data) return;

        // BLE: strokePower is this stroke, averagePower is the whole workout.
        // They arrive in separate messages, so once strokePower has been seen
        // averagePower is ignored for good. Mock only ever sends averagePower.
        if (data.strokePower !== undefined) {
            this.#hasStrokePower = true;
            this.watts = data.strokePower;
        } else if (data.power !== undefined) {
            this.watts = data.power;
        } else if (data.averagePower !== undefined && !this.#hasStrokePower) {
            this.watts = data.averagePower;
        }

        this.strokeRate = data.strokeRate ?? data.cadence ?? this.strokeRate;

        // Pace reads 0 when stopped, which isn't a pace.
        const pace = data.currentPace ?? data.pace;
        if (pace > 0) this.pace = pace;
        this.time = data.elapsedTime ?? data.workTime ?? this.time;
        this.machine = data.ergMachineType ?? this.machine;

        const distance = data.distance ?? data.workDistance;
        if (distance !== undefined && distance !== this.distance) {
            // Only going up is rowing. The first reading is a baseline (a
            // monitor left showing 2000 m isn't being rowed), and a drop is
            // the monitor being reset.
            if (this.distance !== null && distance > this.distance) this.#movedAt = now;
            this.distance = distance;
        }
    }

    rowing(now) {
        return now - this.#movedAt < STOPPED_AFTER_MS;
    }
}

// ponytail: export shim so test/ can import under node; a no-op in the browser.
if (typeof module !== 'undefined') {
    module.exports = { PM5Signal };
}
