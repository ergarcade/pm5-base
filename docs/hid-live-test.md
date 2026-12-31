# HID live-test checklist (issues #19 and #26)

**Done in Dec 2026** on monitors A, B and C, except heart rate. Results are
in `docs/hid.md` ("Checked on a working erg"). Kept for re-running on a
new firmware or with a heart-rate belt.

Do this before merging the issue #19 PR. Everything below is implemented
from the spec, but the PM5 used so far wasn't attached to an erg, so it
rejected these commands or answered with zeros. In the code, each item is a
`TODO(live)` or an "unverified" section in `lib/pm5-hid.js`. Unverified
commands aren't sent by the transport yet.

**Every rejected command shows "Code 128-37" on the PM5**, which pauses the
workout until you press Continue. The dump and `--verify` turn that screen
off for their run and back on at the end, Ctrl-C included. If a run is
killed outright, turn it back on with `node probe.mjs 1a 03 27 01 01`.

## Running it: two dumps per monitor

Three PM5s are in use (#26): two on firmware 39 (HW 412 and 502) and one on
firmware 178 (HW 613). Run both dumps on each one, attached to an erg.

1. Set up a short interval workout on the PM5, e.g. 2 × 1:00 work / 1:00
   rest. Don't start it yet.
2. **USB:** close any browser tab using the PM5, plug it in, then from the
   workspace root: `cd tools/hid-probe && npm install` (once), then
   `node probe.mjs --dump`. Start rowing when it says to, and row to the
   end of the workout. It writes `dump-usb-<serial>-<date>.json`.
3. **Bluetooth:** unplug USB, set up the same workout, serve the workspace
   root (`python3 -m http.server 8000`) and open
   `http://localhost:8000/tools/ble-dump/` in Chrome. Connect, row the
   workout, then Stop & download. It saves `dump-ble-<serial>-<date>.json`.
4. Hand over both files. Heart rate is left out for now.

The sections below are what the dumps are checked for.

## Units and byte order of commands that already answer

| Check | Probe | Expect |
|---|---|---|
| `GET_WORKTIME` 0xA0 units, and what the 5th byte is | `1a 01 a0` alongside standard `a0` | 4-byte LSB-first ×0.01 s ≈ standard work time. If it reads 100× too big or small, fix the scale. |
| `GET_WORKDISTANCE` 0xA3 units | `1a 01 a3` alongside standard `a1` | ×0.1 m ≈ standard distance; counts down in a fixed-distance piece |
| `GET_RESTTIME` 0xCF units | `1a 01 cf` during an interval rest | ×0.01 s ≈ rest timer |
| `GET_STROKESTATS` 0x6E byte order and units | `1a 03 6e 01 00` | drive length ≈ 1.2–1.6 m, drive time ≈ 0.6–1.0 s, stroke count rising by 1 per stroke. Decoded MSB-first, as both spec tables say. If values look byte-swapped (stroke count 42 shows as 10752), compare `7f 03 6e 01 00`: if that one reads right, route 0x6E via 0x7F; otherwise decode the 0x1A reply with `hidLE`, as 0xC9 needed. |
| `GET_ERGMACHINETYPE` 0xED on a BikeErg | `7e 01 ed` | 192–194, and pace shows `/1000m` in the example |

## Commands rejected while idle

The dump tries each of these on its own, route by route (0x7E or 0x7F
first, then the other, then 0x1A), and keeps every attempt's reply and the
error value after it. `node probe.mjs --verify [group ...]` does the same
for single groups, printing one line per command. Check each decoded
value looks right (hints below).

- **Stroke frame:** flywheel speed 0xEC (rpm, rises on the drive), stroke
  pace 0xA8 (×0.01 s ≈ the PM's pace), stroke power 0xA9, caloric burn rate
  0xAA, stroke rate 0xB3, stroke rate state 0xC0, encoder period 0xC2 (float),
  tick time 0xC7.
  `7f 01 ec`, `7f 01 a8`, …
- **Totals:** 0xAF (pace ×0.01 s), 0xB0, 0xB1, 0xB2, 0xB5, 0xA4, 0xA1,
  0xA5, 0xE8 (duration type + duration), 0xE9, 0xBE.
- **Splits** (needs a workout with splits): 0xAB, 0xAC, 0xAD, 0xAE, 0xB4,
  0xB9 and 0xBA (×0.1 s assumed), 0xBB, 0xBC.
- **Rest** (needs an interval workout): 0xA2 (×0.01 s assumed), 0xA6, 0xA7,
  0xBD.
- **Heart rate** (wear a belt; not in the dump for now): 0xB6, 0xB7, 0xB8,
  0xC3, 0x84, 0xEA.
- **State:** 0x93 rowing state (1 while rowing), 0x8F, 0x86.
- **Device:** 0x97 battery, 0x85 date/time (compare with the PM's clock),
  0x92, 0xC8, 0xCA, 0xCB, 0xCC, 0xCD, 0x99.
- **Connect-time:** 0x81 HW version, 0x83 tick timebase (float), 0x9D,
  0x8C, 0xEB.
- **Users:** 0x52, 0x54, 0x55, 0x56, 0x57 with user number 0. If they're
  rejected, try 1. A user has to exist on the PM5.

## Force curve (#23, #26)

- USB: the dump's `forceCurves` and its `force 0x6b` records. Idle, all
  three monitors accept 0x6B and answer 0 bytes, so only data read during
  a drive proves support.
- Bluetooth: settled while idle. Only monitor C (firmware 178) has `0x003D`
  (`docs/monitors.md`). Its notifications in the rowing dump show the data
  format.

## Afterwards

- Move each verified decoder from "unverified" to "route confirmed" in
  `lib/pm5-hid.js`, add it to the frame `docs/hid.md` names, and add its key
  to `CONFIRMED` in `test/pm5-hid.test.mjs`.
- Connect in the example over USB and check the PM5 shows no error.
- Save a non-zero reply for each group as a recorded fixture in the test.
- Note each monitor's hardware revision and firmware next to its findings
  in `docs/hid.md` and `docs/ble.md` (#26).
- Untick "(values unverified)" on issue #19.
