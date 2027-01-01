const formatCardTitle = type =>
    type.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

const el = sel => document.querySelector(sel);

let deviceInfo = null; // last `connected` data, so the Device card survives a layout toggle
// Force-curve plot scale: only grows, so strokes compare at a glance. Reset on connect.
const CURVE_SCALE = { x: 49, y: 150 };
let curveScale = { ...CURVE_SCALE };

const hasValue = v => v !== undefined && v !== null && v !== '';

// One card for all device info, in either layout; it's not a metric.
const renderDeviceCard = () => {
    if (!deviceInfo) return;
    const div = getOrCreateCard('device', 'Device');
    for (const [k, v] of Object.entries(deviceInfo)) {
        if (k in pm5fields && hasValue(v)) setField(div, k, v);
    }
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
    const shell = createAppShell({
        name: 'pm5-base',
        readout: false,     // the cards already show everything
        theme: true,
        mockUsb: true,
        on: {
            connecting: () => el('#notifications').replaceChildren(),   // cards from the last session
            connected: info => {
                deviceInfo = info;
                curveScale = { ...CURVE_SCALE };
                renderDeviceCard();
            },
            disconnected: () => { deviceInfo = null; },
            message: cbMessage,
        },
    });

    // Switching card layout mid-session would otherwise leave stale cards
    // from the old layout alongside the new ones; clear and let the next
    // data event rebuild from scratch.
    shell.setting('split-metrics', () => {
        el('#notifications').replaceChildren();
        renderDeviceCard();
    });
});
