import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { PM5Connection } = createRequire(import.meta.url)('../lib/pm5-connection.js');

// A monitor whose connect() finishes when the test says so.
class FakeMonitor extends EventTarget {
    MESSAGE_EVENTS = ['stroke'];
    up = false;
    hangups = 0;
    connect() { this.fire('connecting'); return new Promise((resolve, reject) => Object.assign(this, { resolve, reject })); }
    connected() { return this.up; }
    disconnect() { this.hangups++; this.up = false; this.fire('disconnected'); }
    fire(type, data) { const e = new Event(type); e.data = data; this.dispatchEvent(e); }
    succeed() { this.up = true; this.fire('connected'); this.resolve(); }
}
const setup = () => {
    const log = [], note = name => value => log.push(value === undefined ? name : `${name}:${value?.message ?? value}`);
    return { log, link: new PM5Connection({ connecting: note('connecting'), connected: note('connected'), disconnected: note('disconnected'), failed: note('failed'), message: e => note('message')(e.data) }) };
};

test('connect, data, disconnect', async () => {
    const { log, link } = setup(), m = new FakeMonitor(), done = link.open(m);
    m.succeed(); await done;
    m.fire('stroke', 200);
    m.disconnect();
    m.fire('stroke', 300);
    assert.deepEqual(log, ['connecting', 'connected', 'message:200', 'disconnected']);
    assert.equal(link.monitor, null);
});

test('an unplugged attempt that settles late leaves the new one alone', async () => {
    const { log, link } = setup(), old = new FakeMonitor(), fresh = new FakeMonitor();
    const oldDone = link.open(old);
    old.fire('disconnected');               // unplugged mid-handshake
    const freshDone = link.open(fresh);     // user tries again at once
    old.resolve(); await oldDone;           // the old query times out
    assert.equal(link.monitor, fresh);
    fresh.succeed(); await freshDone;
    fresh.fire('stroke', 180);
    assert.deepEqual(log, ['connecting', 'disconnected', 'connecting', 'connected', 'message:180']);
});

test('a dropped monitor that still says connected is hung up, unless a newer one shares the device', async () => {
    const { log, link } = setup(), old = new FakeMonitor();
    let heard = false;
    const done = link.open(old, m => m.addEventListener('connected', () => { heard = true; }));
    old.fire('disconnected');
    old.succeed(); await done;
    assert.equal(old.hangups, 1);
    assert.equal(heard, false, 'the wake lock never hears of it');
    assert.ok(!log.includes('connected'));

    const older = new FakeMonitor(), fresh = new FakeMonitor();
    link.open(older); older.fire('disconnected');
    link.open(fresh); fresh.succeed(); older.succeed();
    assert.equal(older.hangups, 0);
    assert.equal(link.monitor, fresh);
});

test('a cancelled picker is quiet, a real failure is reported', async () => {
    const cancelled = setup(), m1 = new FakeMonitor(), d1 = cancelled.link.open(m1);
    m1.resolve(); await d1;                 // USB resolves with nothing chosen
    assert.deepEqual(cancelled.log, ['connecting', 'disconnected']);

    const bt = setup(), m2 = new FakeMonitor(), d2 = bt.link.open(m2);
    m2.reject(Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' })); await d2;
    assert.deepEqual(bt.log, ['connecting', 'disconnected']);

    const bad = setup(), m3 = new FakeMonitor(), d3 = bad.link.open(m3);
    m3.up = true; m3.reject(new Error('timed out')); await d3;
    assert.deepEqual(bad.log, ['connecting', 'failed:timed out', 'disconnected']);
    assert.equal(m3.hangups, 1, 'a half-open device is closed so the next try can open it');
});

test('no Bluetooth adapter is reported, though Chrome names it like a cancelled picker', async () => {
    const { log, link } = setup(), m = new FakeMonitor(), done = link.open(m);
    m.reject(Object.assign(new Error('Bluetooth adapter not available.'), { name: 'NotFoundError' })); await done;
    assert.deepEqual(log, ['connecting', 'failed:Bluetooth adapter not available.', 'disconnected']);
});
