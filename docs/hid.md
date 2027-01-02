# HID (USB) transport: protocol notes

How `lib/pm5-hid.js` talks to a PM5 over USB, and what real hardware showed
that the CSAFE spec (`docs/csafe-spec.txt`, see README) doesn't say.

## Layout of `lib/pm5-hid.js`

- **Framing (pure, exported):** `hidBuildFrame`, `hidParseFrame` and
  `hidParseResponse`. They handle the 0xF1/0xF2 frame flags, byte-stuffing and
  the XOR checksum. `hidParseResponse` returns `{ status, cmds }`, where each
  `cmds` key is `'a0'` for a standard command or `'pm:a0'` for a PM
  sub-command, whatever the wrapper (0x1A, 0x7E or 0x7F).
- **`HID_DECODERS` and `hidDecode(resp)`:** one decoder per response key,
  turning bytes into fields in canonical units (seconds, metres, watts). Each
  entry is `[minLen, decode]`. If a reply is shorter than `minLen`, `hidDecode`
  skips it and warns once per key, so a wrong guess shows up as a warning
  rather than `NaN`. Enum fields get labels from the spec's Appendix A in
  `pm5-fields.js`; enums the spec doesn't define print raw. Keys
  reuse the BLE names wherever the quantity matches (`elapsedTime`,
  `intervalType`, `driveLength`, …), so apps get the same field from either
  transport. Unknown keys are skipped. Only commands that answered on
  hardware have decoders, plus heart rate (not checked yet).
- **Frames:** `HID_CONNECT_FRAMES`, `HID_STROKE_FRAME`, `HID_WORKOUT_FRAME`
  and `hidErgNumberFrame`. Each is a list of command byte arrays. They send
  **only commands confirmed on hardware** (pinned by a test).
- **`PM5HID`:** the transport class. It handles Web HID I/O, the poll timer and
  event dispatch.

## Polling

| When | Frame | Event |
|---|---|---|
| Once, on connect | reset, then each of `HID_CONNECT_FRAMES`, then `GET_ERG_NUMBER` (it needs the HW address) | merged into `connected` data |
| Ticks 1–4 of every 5 (100 ms each) | `HID_STROKE_FRAME`: power, then via 0x1A stroke state, stroke stats (0x6E), one force-plot read (0x6B) and the error value | `stroke`, and `force-curve` when a curve completes |
| Tick 0 of every 5 (every 500 ms) | `HID_WORKOUT_FRAME` | `workout` |

A reply is a `stroke` event if it contains `pm:bf` (stroke state) or
power (`b4`) without work time (`a0`), so a stroke reply
cut short still counts (`hidEventType`). Anything else is a `workout` event. `workout`
events include `status`, the PM's CSAFE state.

**Force curve:** each stroke-frame reply's 0x6B part goes through
`hidForceCurveStep`, which collects the points (up to 16 per read). The
PM5 fills the 0x6B buffer as the drive goes. A curve is done at the first
empty read after its drive (stroke state 2 or 3 seen) once the state is
past it (4, or 0/1 when the piece ends). Points that arrive before a drive
belong to that drive. Why, from `hid-probe --force-trace` on monitor A
(Jan 2027, 29 strokes): the last point lands as recovery starts, often
after a read that said 0 in the dwell (state 3), and in 4 strokes the
first 1–2 points landed late in recovery, before the state said 2. The
earlier rule (done at an empty read in state 3, or when the next drive
started) split those into 1–2 point curves: 39 curves for 29 strokes. The
`force-curve` event is `{ forceCurve: [lbf…], strokeCount, t }`:
`strokeCount` comes from 0x6E in the same reply (its drive counter goes up
as the drive ends; restarts each interval), `t` is ms since connect.
Bluetooth sends the same event (`docs/ble.md`).

**Pace:** standard 0xA6 is whole seconds per km, not per 500 m. On a
rower (Jan 2027) raw 247 sat next to 185 W with the PM5 showing 2:03/500m,
and `Watts = 2.8 / (raw / 1000)³` matched every sample from 29 to 210 W.
`hidPaceSeconds` halves it, so `pace` is sec/500m like BLE's.

`ergMachineType` (0xED) is sent in the workout frame, alongside pace, so
`pm5printables.pace` can show `/1000m` on a BikeErg over HID too.

The workout frame also carries PM 0xA0, 0xA3 and 0xCF through 0x1A, as
`displayTime`, `displayDistance` and `restTime`. Both display values are
what the PM5's screen shows: `displayTime` counts down in a timed piece and
`displayDistance` in a fixed-distance piece (100 m: 90.8 down to 6.9 while
0xA1 went 9 to 93, #27). Elapsed time and distance are the standard
`workTime` and `workDistance`.

Standard 0xA0 (`workTime`) drops to 0 about 2 s after rowing stops in a
Just Row (strokeState 1), while workoutState stays 1 and the screen still
shows the time (PM 0xA0 held 37.53; Jan 2027, monitor C). In a timed piece
it holds instead (47 while the screen counted down to 0). The transport
keeps the last `workTime` in that case (`hidHeldWorkTime`).

## Hardware findings (monitor C: HW 613, firmware 8200-000372-169)

Monitors are listed in `docs/monitors.md`. Firmware 39 (monitor A, HW 412)
answers every command the transport sends, idle: both connect frames,
`GET_ERG_NUMBER`, and the stroke and workout frames, with no
rejection and error value 0.


- **A rejected command raises an error on the PM5's screen.** The PM5 shows
  "Code 128-37 The PM5 may have a problem…" until someone presses Continue,
  and `GET_ERRORVALUE` (0xC9) reads 128. Bisected on hardware: 0x81
  (HW_VERSION) and 0xEC (FLYWHEELSPEED) each raise it on their own, and
  confirmed commands don't. This is why only confirmed commands are sent.
- **The error screen can be turned off.** `SET_SCREENERRORMODE` (0x27, via
  0x1A: `1a 03 27 01 00` off, `... 01 01` on) is accepted. Off, a rejection
  shows nothing on screen, and reading the error value returns it once and
  clears it. On, the value stays latched until Continue. Toggling the mode
  shows nothing by itself. A run of `--verify` dismissed a Code 128 that was
  already on screen. Once, pressing Continue while runs were toggling the
  mode brought up "Code 0-37" (the cleared value); it went away with
  Continue and wasn't reproduced. The probe's `--verify` turns the screen
  off for its run. `PM5HID` leaves it on.
- **The frame stops at the first rejected command.** The PM5 doesn't answer
  that command or anything after it in the frame, and sets bit 0x10 in the
  status byte of that frame's own reply (the spec says the next one's).
  Through 0x1A, unsupported commands are ignored instead: the wrapper
  answers with no data and nothing is raised.
- **The 0x7E/0x7F length byte also counts the bytes before it.** It includes
  every reply byte before the wrapper (status excluded), so it's only right
  when the wrapper comes first. `hidParseResponse` corrects for it, but keeps
  the raw length when only that one spans whole sub-commands, in case a
  firmware gets it right. 0x1A's
  length byte is right.
- **Status byte:** bits 0–3 are the CSAFE state (1 Ready, 5 In Use, …),
  bits 4–5 are the frame status, and bit 7 is a toggle. `hidParseResponse`
  keeps only bits 0–3.
- **Wrappers:** 0x1A carries several sub-commands in one wrapper. Some
  commands answer only through 0x7E/0x7F (0xED and most config gets), even
  though the issue's audit expected 0x1A. 0x6E (stroke stats) answers through
  all three.
- **Byte order:** 0x7E/0x7F replies are MSB-first, as the spec says.
  `PRODUCTCONFIGURATION`'s SW revision reads 169, matching the firmware, and
  `HW_ADDRESS` reads the USB serial number. Standard CSAFE replies are
  LSB-first.
- **`GET_ERRORVALUE` (0xC9) through 0x1A is LSB-first,** as the 0x1A table
  says, though the proprietary table lists it MSB-first. `80 00` reads 128,
  matching the code on screen.
- **Firmware 178 behaves the same.** After the PM5 was updated to
  8200-000372-178.069, connect and polling were unchanged, and `--verify`
  showed the same 60 commands rejected while idle.
- **Most PM gets are refused over USB.** About 50 PM gets from the
  spec were rejected through 0x7E and 0x7F and answered empty through 0x1A,
  on all three monitors (firmware 39 and 178; Dec 2026 dumps, see below).
  Each was tried in one phase, whichever suits it: idle, rowing or resting.
  Their decoders were removed. They aren't missing: 58 of hid-probe's 60
  (`commands.mjs`) answer over Bluetooth on monitor B (Jan 2027, `docs/ble.md`).
  The spec's Table 3 gives USB the full proprietary command set only after
  authenticating with a Concept2 password, and Bluetooth without one.
- **Workouts can't be programmed over USB**, for what looks like the same
  reason. On monitor B (Jan 2027) the spec's 2:00/:30 example was rejected
  through 0x76 ("Code 128-1" on screen) and ignored through 0x1A. Use
  Bluetooth (`lib/pm5-workout.js`).
- **Left out:**
  - `GET_CURRENT_WORKOUT_HASH` (0x72): the PM5 drops the whole frame and
    never replies.
  - `GET_HEARTBEATDATA` (0x6C): it drains a buffer the way the force plot
    does, so it's tracked with the heart-rate gets in #29.

## Checked on a working erg (Dec 2026)

`hid-probe --dump` on monitors A, B and C during 2 × 1:00 work / 1:00 rest
(variable intervals), cross-checked against the standard commands in the
same reply and against each monitor's Bluetooth dump of the same workout.

| Command (via 0x1A) | Finding |
|---|---|
| 0x6E `GET_STROKESTATS` | **LSB-first**, though the spec says MSB-first. Distances, times and stroke count match BLE's stroke data (0x0035). Peak and average force are ×0.01 lbf (peak 134 vs BLE 129–147). Impulse is ×0.01 lbf·s: it has no BLE counterpart, but it matches average force × drive time to within ~1 lbf·s (69.3 vs 93.85 × 0.73 = 68.5). Work per stroke is whole joules (~470–510 J; BLE says ~480–520 J in 0.1 J). |
| 0xA0 `GET_WORKTIME` | The time the PM5 shows: **counts down** in a timed interval (21.04 s while standard 0xA0 said 38 s elapsed of 1:00). The 4-byte value holds only whole seconds (×0.01 s, always a multiple of 100); the 5th byte adds the hundredths. |
| 0xA3 `GET_WORKDISTANCE` | The distance the PM5 shows: **counts down** in a fixed-distance piece, and matches standard 0xA1 otherwise (timed piece, Just Row). ×0.1 m: the 4-byte value holds only whole metres; the 5th byte adds the tenths. Resets each interval, like 0xA1. |
| 0xCF `GET_RESTTIME` | **Whole seconds**, counting down: 60 at the start of each 1:00 rest (read once per rest, 6 rests). |
| 0x6B `GET_FORCEPLOTDATA` | Returns the force curve on **all three monitors**, firmware 39 included (BLE has it on C only): 43–47 points per stroke, 16-bit, in lbs, peak ~140 like BLE's peak force. Read after each drive until it answers 0 bytes. The transport reads it every stroke-frame poll, during the drive too: the points arrive as the drive goes (see Polling). |
| Every other PM get in the spec, except heart rate | No answer over USB on any route on any monitor (above). |

Heart rate (0xB6, 0xB7, 0xB8, 0xC3, 0x84, 0xEA) wasn't tried: it needs a
belt. Its decoders are kept, unsent.

## Probing a command

`internal-tools`' `tools/hid-probe` sends raw frames from the command line
using this file's framing code:

```
node probe.mjs 7e 01 ed            # PM_GET_ERGMACHINETYPE via GETPMCFG
node probe.mjs --verify stroke     # try each stroke command the spec lists
node probe.mjs --dump              # everything, over a short interval workout
```

`--dump` (and its Bluetooth counterpart, `tools/ble-dump`) is how the live
checks are run: see `docs/hid-live-test.md`.

`PM5HID` also warns once in the console (`hidProblem`) when a reply says the
PM5 rejected a command (status bits 4–5 = 1) or the error value is
non-zero, so a bad command shows up off the PM5's screen too.
