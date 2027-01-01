// Follows one monitor at a time through connect and disconnect. No DOM.
//
// Connecting takes seconds, and a monitor given up on can still report back
// after the user has started a new one. Everything here checks it is hearing
// from the current monitor, so an old attempt can't cancel a new one.

class PM5Connection {
    monitor = null;
    #on;

    // on: { connecting, connected(info), disconnected, failed(error), message(event) }
    constructor(on) { this.#on = on; }

    // `prepare(monitor)` runs after our own listeners are in place.
    open(monitor, prepare) {
        this.monitor = monitor;
        const current = () => this.monitor === monitor;
        const end = () => {
            if (!current()) return;
            this.monitor = null;
            this.#on.disconnected();
        };

        monitor.addEventListener('connecting', () => { if (current()) this.#on.connecting(); });
        monitor.addEventListener('connected', event => {
            if (!current()) {
                // Too late: keep it from anyone else listening, and hang up.
                // Not if there's a newer monitor: over Bluetooth both share
                // one device, so that would cut the new one off.
                event.stopImmediatePropagation();
                if (!this.monitor) monitor.disconnect();
                return;
            }
            // PM5Mock sets MESSAGE_EVENTS per instance; the others only have the static list.
            for (const type of monitor.MESSAGE_EVENTS ?? monitor.constructor.MESSAGE_EVENTS) {
                monitor.addEventListener(type, e => { if (current()) this.#on.message(e); });
            }
            this.#on.connected(event.data);
        });
        monitor.addEventListener('disconnected', end);
        prepare?.(monitor);

        return monitor.connect()
            .then(() => { if (!monitor.connected()) end(); })      // USB picker cancelled
            .catch(error => {
                if (!current()) return;
                // A cancelled Bluetooth picker is a NotFoundError, but so is a
                // missing adapter; only the message tells them apart.
                if (!(error?.name === 'NotFoundError' && /cancel/i.test(error.message))) this.#on.failed(error);
                if (monitor.connected()) monitor.disconnect();
                end();
            });
    }
}

// ponytail: export shim so test/ can import under node; a no-op in the browser.
if (typeof module !== 'undefined') {
    module.exports = { PM5Connection };
}
