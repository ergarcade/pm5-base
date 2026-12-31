const formatCardTitle = type =>
    type.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

const el = sel => document.querySelector(sel);

// Transport id -> how to build it and whether the browser supports it.
// Both classes share the same EventTarget-native API (connect/disconnect/
// connected + connecting/connected/disconnected events + static
// MESSAGE_EVENTS), so everything below is transport-agnostic.
const TRANSPORTS = {
    bluetooth: { label: 'Bluetooth', build: () => new PM5(),    supported: () => !!navigator.bluetooth },
    usb:       { label: 'USB',       build: () => new PM5HID(), supported: () => !!navigator.hid },
    mock:      { label: 'Mock (Bluetooth)', build: () => buildMock('ble'), supported: () => true },
    mockUsb:   { label: 'Mock (USB)',       build: () => buildMock('hid'), supported: () => true },
};

// `emulate` shapes reduced samples (CSV) like that transport's events. A JSON
// recording already carries its own transport's events, so it ignores it.
function buildMock(emulate) {
    const file = el('#mock-file').files[0];
    const source = !file
        ? { loadSamples: () => csvSource.loadFromUrl('../lib/mock-data/concept2-result-44214428.csv') }
        : file.name.endsWith('.json')
        ? { loadEvents: () => eventsSource.loadFromFile(file) }
        : { loadSamples: () => csvSource.loadFromFile(file) };
    return new PM5Mock({ ...source, emulate, speed: Number(el('#mock-speed').value), loop: true });
}

// The `connected` fields short enough for the header line, with their short
// labels. Everything the transport reports goes in the Device card.
const INFO_LABELS = {
    model: 'Model', firmwareVersion: 'FW', serial: 'SN',
    firmwareRevision: 'FW', hardwareRevision: 'HW',
    manufacturerName: 'MNF', serialNumber: 'SN',
    modelNumber: 'Model', ergMachineType: 'Machine',
};

let monitor = null;
let deviceInfo = null; // last `connected` data, so the Device card survives a layout toggle
// Force-curve plot scale: only grows, so strokes compare at a glance. Reset on connect.
const CURVE_SCALE = { x: 49, y: 150 };
let curveScale = { ...CURVE_SCALE };

const hasValue = v => v !== undefined && v !== null && v !== '';

const setMonitorInfo = (data) => {
    el('#monitor-information').textContent = Object.entries(data ?? {})
        .filter(([k, v]) => k in INFO_LABELS && hasValue(v))
        .map(([k, v]) => `${INFO_LABELS[k]}: ${pm5fields[k]?.printable(v) ?? v}`)
        .join(' | ');
};

// One card for all device info, in either layout; it's not a metric.
const renderDeviceCard = () => {
    if (!deviceInfo) return;
    const div = getOrCreateCard('device', 'Device');
    for (const [k, v] of Object.entries(deviceInfo)) {
        if (k in pm5fields && hasValue(v)) setField(div, k, v);
    }
};

const cbConnecting = () => {
    el('#connect').innerText = 'Connecting';
    el('#connect').disabled = true;
    el('#transport').disabled = true;
    el('#mock-file').disabled = true;
    el('#monitor-information').textContent = 'Please wait...';
};

const cbConnected = (event) => {
    el('#connect').innerText = 'Disconnect';
    el('#connect').disabled = false;
    setMonitorInfo(event.data);
    deviceInfo = event.data;
    curveScale = { ...CURVE_SCALE };
    renderDeviceCard();

    // The GATT/HID link is up now, so it's safe to subscribe to this
    // transport's data events (BLE starts characteristic notifications here).
    // Instance-first: PM5Mock's event shape depends on its `emulate` option,
    // so it sets MESSAGE_EVENTS per-instance; PM5/PM5HID have no instance
    // field and fall back to their static list, unchanged.
    const events = monitor.MESSAGE_EVENTS ?? monitor.constructor.MESSAGE_EVENTS;
    for (const type of events) {
        monitor.addEventListener(type, cbMessage);
    }
};

const cbDisconnected = () => {
    el('#connect').innerText = 'Connect';
    el('#connect').disabled = false;
    el('#transport').disabled = false;
    el('#mock-file').disabled = false;
    el('#monitor-information').textContent = '';
    monitor = null;
    deviceInfo = null;
};

const getOrCreateCard = (id, title) => {
    let div = document.getElementById(id);
    if (!div) {
        div = document.createElement('div');
        div.id = id;
        div.className = 'card';

        const t = document.createElement('h3');
        t.className = 'card-title';
        t.textContent = title;
        div.appendChild(t);

        el('#notifications').appendChild(div);
    }
    return div;
};

// `ergMachineType` is only relevant to the pace fields' printable (bike vs
// rower/ski pace unit); every other field's printable ignores the extra
// arg. It's undefined unless this event happens to carry it itself --
// BLE's additional-status bundles ergMachineType alongside currentPace/
// averagePace in the same payload, so it's simplest to just read it off
// the same event rather than tracking it as separate running state.
const setField = (div, k, v, ergMachineType) => {
    let s = div.querySelector(`.field-value.${k}`);
    if (!s) {
        const p = document.createElement('div');
        p.className = 'field';

        const desc = document.createElement('span');
        desc.className = 'field-label';
        desc.textContent = pm5fields[k].label;

        s = document.createElement('span');
        s.className = `field-value ${k}`;

        p.appendChild(desc);
        p.appendChild(s);
        div.appendChild(p);

        p.addEventListener('click', () => p.classList.toggle('highlight'));
    }
    s.textContent = pm5fields[k].printable(v, ergMachineType);
};

// The latest force curve as a line in its card: x = point, y = lbf, on
// curveScale (the most points and highest peak since connect), with a
// gridline every 50 lbf.
const SVG_NS = 'http://www.w3.org/2000/svg';
const drawForceCurve = (div, values) => {
    let svg = div.querySelector('svg.force-curve');
    if (!svg) {
        svg = document.createElementNS(SVG_NS, 'svg');
        svg.classList.add('force-curve');
        svg.setAttribute('preserveAspectRatio', 'none');
        svg.append(document.createElementNS(SVG_NS, 'path'), document.createElementNS(SVG_NS, 'polyline'));
        div.appendChild(svg);
    }
    const X = curveScale.x = Math.max(curveScale.x, values.length - 1);
    const Y = curveScale.y = Math.max(curveScale.y, ...values);
    svg.setAttribute('viewBox', `0 0 ${X} ${Y}`);
    let grid = '';
    for (let g = 50; g < Y; g += 50) grid += `M0,${Y - g}H${X}`;
    svg.querySelector('path').setAttribute('d', grid);
    svg.querySelector('polyline').setAttribute('points', values.map((v, i) => `${i},${Y - v}`).join(' '));
};

// Two card layouts: grouped by the transport's event type (matches how the
// data actually arrives on the wire), or split so each metric gets its own
// card (a demo/debugging aid, not a protocol distinction).
const cbMessage = (event) => {
    if (el('#split-metrics').checked) {
        for (const [k, v] of Object.entries(event.data)) {
            if (!(k in pm5fields)) continue;
            const card = getOrCreateCard(`metric-${k}`, pm5fields[k].label);
            setField(card, k, v, event.data.ergMachineType);
            if (k === 'forceCurve') drawForceCurve(card, v);
        }
        return;
    }

    const div = getOrCreateCard(event.type, formatCardTitle(event.type));
    for (const [k, v] of Object.entries(event.data)) {
        if (k in pm5fields) setField(div, k, v, event.data.ergMachineType);
    }
    if (event.data.forceCurve) drawForceCurve(div, event.data.forceCurve);
};

document.addEventListener('DOMContentLoaded', () => {
    const transportSel = el('#transport');
    const speedSel = el('#mock-speed');
    const fileSel = el('#mock-file');

    // Flag unsupported transports and default to the first supported one.
    let firstSupported = null;
    for (const [id, t] of Object.entries(TRANSPORTS)) {
        const opt = transportSel.querySelector(`option[value="${id}"]`);
        if (!opt) continue;
        if (t.supported()) {
            firstSupported ??= id;
        } else {
            opt.disabled = true;
            opt.textContent += ' (unsupported)';
        }
    }
    if (firstSupported) transportSel.value = firstSupported;

    // The speed control and file picker only apply to Mock.
    const syncMockControlsVisibility = () => {
        const isMock = transportSel.value.startsWith('mock');
        speedSel.hidden = !isMock;
        fileSel.hidden = !isMock;
    };
    syncMockControlsVisibility();
    transportSel.addEventListener('change', syncMockControlsVisibility);

    // Live speed changes take effect immediately if Mock is connected.
    speedSel.addEventListener('change', () => monitor?.setSpeed?.(Number(speedSel.value)));

    // Switching card layout mid-session would otherwise leave stale cards
    // from the old layout alongside the new ones; clear and let the next
    // data event rebuild from scratch.
    el('#split-metrics').addEventListener('change', () => {
        el('#notifications').replaceChildren();
        renderDeviceCard();
    });

    el('#connect').addEventListener('click', () => {
        if (monitor?.connected()) {
            monitor.disconnect();
            return;
        }

        const t = TRANSPORTS[transportSel.value];
        if (!t.supported()) {
            alert(`${t.label} is not supported by this browser.`);
            return;
        }

        // Clear any cards from a previous session's transport.
        el('#notifications').replaceChildren();

        monitor = t.build();
        monitor.addEventListener('connecting', cbConnecting);
        monitor.addEventListener('connected', cbConnected);
        monitor.addEventListener('disconnected', cbDisconnected);
        initWakeLockIndicator(monitor);

        monitor.connect()
            .then(() => { if (!monitor?.connected()) cbDisconnected(); })  // picker cancelled
            .catch((error) => {
                console.log(error);
                cbDisconnected();
                el('#monitor-information').textContent = error.message;
            });
    });

    initInfoModal();
    createWakeLockIndicator(); // shows the default (inactive) icon before any monitor exists
});
