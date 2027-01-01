// The interface every product shares: title, info button and wake lock on the
// left of the header; Settings, Source and Connect on the right; live metrics
// bottom left; frame rate and credits bottom right. DOM-touching, like the
// rest of ui/. README.md has the markup it expects and a worked example.

/* global PM5, PM5HID, PM5Mock, PM5Connection, PM5Signal, csvSource, eventsSource, pm5fields, initInfoModal, createWakeLockIndicator, initWakeLockIndicator */

// Found relative to this file, so it works wherever a product keeps pm5-base.
const SHELL_SAMPLE = typeof document === 'undefined' ? '' : new URL('../lib/mock-data/concept2-result-44214428.csv', document.currentScript.src).href;

// What the readout says. `signal` is null when nothing is connected.
function readoutText(signal, now, fields = pm5fields) {
    const rowing = !!signal?.rowing(now);
    const [pace, unit] = signal?.pace ? fields.currentPace.printable(signal.pace, signal.machine).split('/') : ['–', '500m'];
    return {
        watts: rowing ? String(Math.round(signal.watts)) : '–',
        rate: rowing ? String(signal.strokeRate) : '–',
        pace,
        paceUnit: `/${unit}`,
        distance: signal?.distance == null ? '–' : Math.floor(signal.distance).toLocaleString(),
        time: signal?.time == null ? '–' : fields.workTime.printable(signal.time).replace(/^0?0?:?0?/, ''),
    };
}

// name:     prefix for remembered settings, unique to the product
// overlay:  the page is one full-window scene, so the header floats over it and fades while rowing
// readout:  false if the product already shows these numbers itself
// theme:    add a light/dark/system choice to Settings (the page's colours must use light-dark())
// mockUsb:  offer a second Mock that sends USB-shaped events
// on:       { connecting(), connected(info), disconnected(), message(event) }, all optional
function createAppShell({ name, overlay = false, readout = true, theme = false, mockUsb = false, on = {} }) {
    const el = sel => document.querySelector(sel);
    const add = (parent, html) => { parent.insertAdjacentHTML('beforeend', html); return parent.lastElementChild; };
    const write = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
    document.body.classList.toggle('overlay', overlay);
    // Browsers set to block site data throw here; then nothing is remembered.
    const recall = key => { try { return localStorage.getItem(key); } catch { return null; } };
    const remember = (key, value) => { try { localStorage.setItem(key, value); } catch { /* not remembered */ } };

    // ── Header ──────────────────────────────────────────────────────────
    const header = el('header');
    initInfoModal();
    createWakeLockIndicator();
    add(header, `<div id="controls">
        <button type="button" id="settings-button" popovertarget="settings">Settings</button>
        <button type="button" id="source-button" popovertarget="source">Source: <span id="source-name"></span></button>
        <button type="button" id="connect">Connect</button>
    </div>`);
    const message = add(header, '<p id="message" role="alert"></p>');

    // ── Settings ────────────────────────────────────────────────────────
    const settings = el('#settings') ?? add(document.body, '<div id="settings"></div>');
    settings.classList.add('panel');
    settings.popover = 'auto';
    settings.setAttribute('aria-label', 'Settings');

    // Wires up a control in the Settings panel and remembers it between
    // visits. `apply(value)` runs now and on every change, with a number,
    // string or boolean to suit the control. Any text it returns is shown in
    // the control's <output>.
    const setting = (id, apply) => {
        const input = el(`#${id}`), output = el(`output[for="${id}"]`), key = `${name}-${id}`;
        const check = input.type === 'checkbox', range = input.type === 'range', first = input.value;
        const saved = recall(key);
        if (saved !== null) {
            if (check) input.checked = saved === 'true';
            else { input.value = saved; if (!input.value) input.value = first; }     // a choice that no longer exists
        }
        const update = () => {
            if (range) input.style.setProperty('--fill', `${(input.value - input.min) / (input.max - input.min) * 100}%`);
            const text = apply(check ? input.checked : range ? Number(input.value) : input.value);
            if (output && text !== undefined) output.textContent = text;
        };
        input.addEventListener('input', () => { remember(key, check ? input.checked : input.value); update(); });
        update();
    };

    if (theme) {
        add(settings, '<label>Theme <select id="theme"><option value="">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>');
        setting('theme', scheme => { document.documentElement.style.colorScheme = scheme; });
    }

    // ── Source ──────────────────────────────────────────────────────────
    add(document.body, `<div id="source" class="panel" popover aria-label="Source">
        <label>Connect by <select id="transport"></select></label>
        <label class="mock-only">Replay speed <select id="mock-speed">${[1, 2, 4, 8, 16].map(n => `<option value="${n}">${n}x</option>`).join('')}</select></label>
        <label class="mock-only">Workout <span class="file-pick"><input type="file" id="mock-file" aria-label="Workout file to replay (Concept2 Logbook CSV or recorder JSON)" accept=".csv,.json"><span id="mock-file-name">Choose file…</span></span></label>
        <p class="mock-only">Without a file, a bundled workout plays.</p>
    </div>`);
    const select = el('#transport'), speed = el('#mock-speed'), file = el('#mock-file');
    const mock = emulate => {
        const chosen = file.files[0];
        const source = !chosen ? { loadSamples: () => csvSource.loadFromUrl(SHELL_SAMPLE) }
            : chosen.name.endsWith('.json') ? { loadEvents: () => eventsSource.loadFromFile(chosen) }
            : { loadSamples: () => csvSource.loadFromFile(chosen) };
        return new PM5Mock({ ...source, emulate, speed: Number(speed.value), loop: true });
    };
    const transports = {
        bluetooth: { label: 'Bluetooth', supported: !!navigator.bluetooth, build: () => new PM5() },
        usb: { label: 'USB', supported: !!navigator.hid, build: () => new PM5HID() },
        mock: { label: 'Mock', supported: true, build: () => mock('ble') },
        ...(mockUsb && { mockUsb: { label: 'Mock USB', supported: true, build: () => mock('hid') } }),
    };
    for (const [id, { label, supported }] of Object.entries(transports)) {
        const option = new Option(supported ? label : `${label} (unsupported)`, id);
        option.disabled = !supported;
        select.add(option);
    }
    select.value = Object.keys(transports).find(id => transports[id].supported);
    const showSource = () => {
        el('#source-name').textContent = transports[select.value].label;
        for (const row of document.querySelectorAll('.mock-only')) row.hidden = !select.value.startsWith('mock');
    };
    select.addEventListener('change', showSource);
    showSource();
    file.addEventListener('change', () => { el('#mock-file-name').textContent = file.files[0]?.name ?? 'Choose file…'; });
    speed.addEventListener('change', () => link.monitor?.setSpeed?.(Number(speed.value)));

    // ── Readout, frame rate and credits ─────────────────────────────────
    const metrics = {};
    if (readout) {
        const dl = add(document.body, '<dl id="readout"></dl>');
        for (const [id, label, wide] of [['watts', 'watts'], ['rate', 's/m'], ['pace', '/500m', true], ['distance', 'metres', true], ['time', 'time', true]]) {
            const row = add(dl, `<div${wide ? ' class="wide"' : ''}><dd>–</dd><dt>${label}</dt></div>`);
            metrics[id] = row.firstElementChild;
            if (id === 'pace') metrics.paceUnit = row.lastElementChild;
        }
    }
    const showReadout = now => {
        if (!readout) return;
        const text = readoutText(live ? signal : null, now);
        for (const id in metrics) write(metrics[id], text[id]);
    };
    const credit = el('#credit') ?? add(document.body, '<p id="credit"></p>');
    credit.insertAdjacentHTML('afterbegin', '<span id="fps"></span> ');
    const fps = el('#fps');
    let frames = 0, since = 0, readoutAt = 0;

    // ── Connection ──────────────────────────────────────────────────────
    let signal = new PM5Signal(), live = false;      // live: connected, not just trying to
    const button = el('#connect');
    const setBusy = (text, connecting, locked) => {
        button.textContent = text;
        button.disabled = connecting;
        select.disabled = file.disabled = locked;
    };
    const say = text => { message.textContent = text; };
    const link = new PM5Connection({
        connecting: () => { setBusy('Connecting', true, true); on.connecting?.(); },
        connected: info => {
            live = true;
            signal.update(info, performance.now());     // USB says what kind of erg it is only here
            setBusy('Disconnect', false, true);
            document.body.classList.add('live');
            on.connected?.(info);
        },
        disconnected: () => {
            live = false;
            setBusy('Connect', false, false);
            document.body.classList.remove('live');
            showReadout(performance.now());
            on.disconnected?.();
        },
        failed: error => { console.error(error); say(`Couldn't connect: ${error.message}`); },
        message: event => { signal.update(event.data, performance.now()); on.message?.(event); },
    });
    button.addEventListener('click', () => {
        if (link.monitor?.connected()) { link.monitor.disconnect(); return; }
        say('');
        signal = new PM5Signal();
        link.open(transports[select.value].build(), initWakeLockIndicator);
    });

    return {
        setting,
        say,
        get connected() { return live; },
        get signal() { return signal; },
        // Call once per drawn frame from the product's own loop, which is
        // what keeps the readout and frame rate up to date.
        frame(now) {
            if (!since) since = now;
            frames++;
            if (now - readoutAt >= 250) { readoutAt = now; showReadout(now); }
            if (now - since >= 1000) { write(fps, `${Math.round(frames * 1000 / (now - since))} fps`); since = now; frames = 0; }
        },
        // Call when the loop stops, so no stale frame rate is left showing.
        stopped() { since = frames = 0; write(fps, ''); },
    };
}

// ponytail: export shim so test/ can import the pure part under node; a no-op in the browser.
if (typeof module !== 'undefined') {
    module.exports = { readoutText };
}
