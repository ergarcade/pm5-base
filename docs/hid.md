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
  transport. Unknown keys are skipped.
- **Frames:** `HID_CONNECT_FRAMES`, `HID_STROKE_FRAME`, `HID_WORKOUT_FRAME`
  and `HID_ROTATING_FRAMES`. Each is a list of command byte arrays. They send
  **only commands confirmed on hardware** (pinned by a test). See "Waiting
  for live verification" below.
- **`PM5HID`:** the transport class. It handles Web HID I/O, the poll timer and
  event dispatch.

## Polling

| When | Frame | Event |
|---|---|---|
| Once, on connect | reset, then each of `HID_CONNECT_FRAMES`, then `GET_ERG_NUMBER` (it needs the HW address) | merged into `connected` data |
| Ticks 1, 3 and 4 of every 5 (100 ms each) | `HID_STROKE_FRAME` | `stroke` |
| Tick 0 of every 5 (every 500 ms) | `HID_WORKOUT_FRAME` | `workout` |
| Tick 2 of every 5 | the next of `HID_ROTATING_FRAMES` (one frame for now: stroke stats and error value) | `stroke` |

A reply is a `stroke` event if it contains `pm:bf` (stroke state), stroke
stats (`pm:6e`), or power (`b4`) without work time (`a0`), so a stroke reply
cut short still counts (`hidEventType`). Anything else is a `workout` event. `workout`
events include `status`, the PM's CSAFE state.

`ergMachineType` (0xED) is sent in the workout frame, alongside pace, so
`pm5printables.pace` can show `/1000m` on a BikeErg over HID too.

## Hardware findings (monitor C: HW 613, firmware 8200-000372-169)

Monitors are listed in `docs/monitors.md`. Firmware 39 (monitor A, HW 412)
answers every command the transport sends, idle: both connect frames,
`GET_ERG_NUMBER`, and the stroke, workout and rotating frames, with no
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
- **Commands that need a live workout:** about 60 PM gets were rejected by a
  PM5 that wasn't attached to an erg, both idle and during Just Row. Their
  decoders are written from the spec, but they aren't sent. See below.
- **Left out:**
  - `GET_CURRENT_WORKOUT_HASH` (0x72): the PM5 drops the whole frame and
    never replies.
  - `GET_HEARTBEATDATA` (0x6C): it drains a buffer the way the force plot
    does, so it's tracked with that in #23.

## Waiting for live verification

These have decoders in `HID_DECODERS` (marked unverified) and `pm5fields`
entries, but no frame sends them. Once `docs/hid-live-test.md` confirms one,
add it to the frame named here and add its key to `CONFIRMED` in `test/pm5-hid.test.mjs`. Use `hidCfg(cmd)` for
0x7E, or `hidPm(0x7f, cmd)`. Check the reply still fits (the test does).

- **Workout frame (units only):** PM 0xA0 work time, 0xA3 work distance and
  0xCF rest time answer, but their units are assumed. They're left out
  because `elapsedTime`/`distance` are what apps read first. Put them back
  in the 0x1A part of `HID_WORKOUT_FRAME` once the dump's units frames
  confirm them.
- **Connect frame:** 0x81 HW version, 0x83 tick timebase, 0x9D CPU tick rate,
  0x8C language, 0xEB calibration verified; users 0x52, 0x54, 0x55, 0x56,
  0x57 (take a user number).
- **Stroke frame:** 0xEC flywheel speed, 0xA8 stroke pace, 0xA9 stroke
  power, 0xAA caloric burn rate, 0xB3 stroke rate, 0xC0 stroke rate state,
  0xC2 encoder period, 0xC7 tick time.
- **New rotating frame, totals:** 0xAF, 0xB0, 0xB1, 0xB2, 0xB5, 0xA4, 0xA1,
  0xA5, 0xE8, 0xE9, 0xBE. Add 0xED too, since 0xAF is a pace.
- **New rotating frame, splits:** 0xAB, 0xAC, 0xAD, 0xAE, 0xB4, 0xB9, 0xBA,
  0xBB, 0xBC, plus 0xED.
- **Existing rotating frame:** rest 0xA2, 0xA6, 0xA7, 0xBD; heart rate 0xB6,
  0xB7, 0xB8, 0xC3; state 0x93, 0x8F, 0x86.
- **New rotating frame, device:** 0x97, 0x84, 0xEA, 0x85, 0x92, 0xC8, 0xCA,
  0xCB, 0xCC, 0xCD, 0x99.

## Probing a command

`internal-tools`' `tools/hid-probe` sends raw frames from the command line
using this file's framing code:

```
node probe.mjs 7e 01 ed            # PM_GET_ERGMACHINETYPE via GETPMCFG
node probe.mjs --verify stroke     # try each unverified stroke command
node probe.mjs --dump              # everything, over a short interval workout
```

`--dump` (and its Bluetooth counterpart, `tools/ble-dump`) is how the live
checks are run: see `docs/hid-live-test.md`.

`PM5HID` also warns once in the console (`hidProblem`) when a reply says the
PM5 rejected a command (status bits 4–5 = 1) or the error value is
non-zero, so a bad command shows up off the PM5's screen too.
