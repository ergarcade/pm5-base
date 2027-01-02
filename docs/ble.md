# BLE transport: characteristics and hardware notes

What `lib/pm5-ble.js` reads from a PM5 over Web Bluetooth beyond the
original rowing notifications, and what real hardware showed. Byte layouts
come from the Concept2 PM CSAFE Communication Definition (`docs/csafe-spec.txt`,
v0.31), which includes the BLE attribute tables.

## Device info (read once, at connect)

`getMonitorInformation()` reads these and puts them in the `connected` data.
It uses `Promise.allSettled`, so a characteristic the firmware lacks only
drops its own key.

| UUID | Key | Notes |
|---|---|---|
| 0x0011 | `modelNumber` | string, NUL-padded ("PM5"); firmware 150+ |
| 0x0012 | `serialNumber` | string |
| 0x0013 | `hardwareRevision` | string |
| 0x0014 | `firmwareRevision` | string, e.g. `8200-000372-178.069` |
| 0x0015 | `manufacturerName` | string, NUL-padded |
| 0x0016 | `ergMachineType` | 1 byte, same enum as elsewhere; firmware 150+ |
| 0x0017 | `attMtu` | u16 LSB-first, 23–512; firmware 168.050+ |
| 0x0018 | `llDle` | u16 LSB-first, 27–251; firmware 168.050+ |

## Status sample rate (0x0034)

`setStatusRate(rate)` writes how often general and additional status
notify: 0 = 1 s, 1 = 500 ms (the PM's default), 2 = 250 ms, 3 = 100 ms.
`getStatusRate()` reads it back. These aren't part of the shared transport
interface, so call them as `monitor.setStatusRate?.(3)`.

## CSAFE commands (0x0021, 0x0022)

`monitor.csafe(commands)` writes a CSAFE frame to 0x0021 in pieces of up to
20 bytes, and joins the reply's notifications on 0x0022. Framing and parsing
are `pm5-hid.js`'s, so that file must be loaded. Calls queue, one frame in
flight at a time. It rejects if the PM5 refuses a command, doesn't reply in
2 s, or disconnects.

Checked on monitor B (firmware 39), idle, Jan 2027, with `tools/ble-csafe`:

- **Bluetooth gives access USB doesn't.** 58 of the 60 PM gets hid-probe lists
  as refused over USB answer here, through 0x7E (config) or 0x7F (data).
  Only 0x52 and 0x55 (user ID, user profile) came back empty. Most values
  were 0, so units and byte order are unchecked. The spec's Table 3 says USB
  needs a password for these and Bluetooth doesn't.
- **Flywheel speed (0xEC)** answers through 0x7F and 0x7E, not 0x1A. It read 0
  with the flywheel still; not yet checked while rowing.
- **Speed:** a short command takes about 0.2 s, so around 5 a second. A
  108-byte frame (six writes) took about 1.1 s.

## Programming a workout (`lib/pm5-workout.js`)

`programWorkout(monitor, workout)` sends the spec's "Proprietary CSAFE Workout
Configuration" frames through wrapper 0x76, ending on the "prepare to row"
screen. The PM5 acknowledges with the list of command ids it took.

- Monitor B accepted the fixed 2:00/:30 example, a variable 1:00/:30 then
  200m/1:00, and six variable intervals over two frames (five fill one
  frame). Its screen showed the right first work period; rests and the
  interval count don't show until rowed, so they're unchecked.
- It also accepted target paces (2:00) on intervals, and single pieces with
  splits (2000m/400m, 20:00/4:00, 500m/100m).
- **Don't use the no-splits workout types** (2 fixed distance, 4 fixed time).
  The PM5 accepts them with no error value, then shows "Rowchooser.sdf If you
  reached this message, then workouttype is invalid! 2" (or 4). So a piece
  without a `split` gets five equal ones, at least 100 m or 20 s each.
- The checksums printed in the spec's 2:00/:30, v500m and terminate examples are wrong.

## Notifications added for #20

| UUID | Event (direct) | Multiplexed id | Firmware |
|---|---|---|---|
| 0x003E additional status 3 | `additional-status3` | 0x3E | 172+ |
| 0x003F logged workout | `logged-workout` | 0x3F | 172+ |
| 0x0042 additional split/interval data 2 | `additional-split-interval-data2` | 0x42 | 178.30+ per spec |

- **0x3E:** operational state, workout verification, screen number, last
  error, BikeErg calibration mode/state/status, game id and score, battery %
  (when present), total and split watt-minutes. The battery byte was added
  in a 2025 spec revision. The spec's multiplexed table still shows 18
  bytes without it, but firmware 178 sends 19 data bytes in both forms. The
  decoder reads battery only when the payload is long enough.
- **0x3F:** the 8-byte workout hash comes out as a 16-character hex string
  (most significant byte first), plus log address, log size and
  `ergMachineType`. It's sent after a workout is logged.
- **0x42:** split watt-minutes, sent at a split, plus the interval number.

## Hardware findings across monitors (idle, no erg)

From `tools/ble-dump` on all three monitors (`docs/monitors.md`, #26):

- **Only firmware 1xx has the force curve.** Monitor C (HW 613, firmware
  178.069) lists `0x003D`; A and B (HW 412 and 502, firmware 39.069) don't.
  While rowing (Dec 2026) C sends one curve per stroke as several
  notifications. Byte 0: high nibble = notifications in this curve, low
  nibble = 16-bit values in this one (up to 9). Byte 1: sequence number,
  from 0. Then the values, LSB-first, in lbs. A curve is 42–50 values, and
  its maximum equals the stroke's peak drive force in `0x0035`, which comes
  ~100 ms before it. `bleForceCurveStep` joins the notifications; the
  `force-curve` event is `{ forceCurve: [lbf…], strokeCount, t }`, with the
  stroke count from that stroke data and `t` in ms since connect. A gap in
  the sequence drops the curve. Subscribing to `force-curve` also keeps the
  multiplexed stroke data running, for that stroke count. `force-curve` is
  in `MESSAGE_EVENTS`, but subscribing to it on A or B just logs that it
  isn't there (`NotFoundError`); any other error still rejects. Over USB,
  every monitor has the force curve (`docs/hid.md`).
- **Firmware 39 lacks everything the spec gates to 150+**: device info
  `0x0011` and `0x0016`–`0x0018`, rowing `0x003E`, `0x003F` and `0x0042`.
  It also has no FTMS or C2 heart-rate service. `pm5-ble.js` skips what's
  missing, so these monitors still connect.
- **No monitor has `0x003C`** (additional end-of-workout summary 2).
- `setStatusRate(3)` is accepted on all three (reads back 1 before).

## Hardware findings (monitor C: HW 613, firmware 8200-000372-178.069, idle, no erg)

- **The PM5 may not advertise the discovery service (`ce060000`).** After a
  power cycle it advertised FTMS (`0x1826`) and device info (`ce060010`)
  instead, and its GATT table had no discovery service at all, so a chooser
  filtered on `ce060000` alone stayed empty. `#openGatt()` also accepts the
  device-info service or a name starting with "PM5" (advertised as
  "PM5 430501610 Row").

- All eight device-info reads answer: model `PM5`, MTU 247, DLE 251,
  machine type 0.
- `setStatusRate(3)` takes effect at once (status messages went from about
  10 to 44 in 3 s) and reads back as 3. The rate starts at 1.
- The rowing service lists 0x003E, 0x003F and 0x0042, and also **0x0043**,
  which the spec doesn't define (see below).
- 0x3E arrives multiplexed about every 500 ms while idle: operational state
  1 (Ready), verification 1, screen number 301, everything else 0 (fixture
  in `test/pm5-ble.test.mjs`).

## Checked on a working erg (monitor C, Dec 2026)

From the `tools/ble-dump` recording of 2 × 1:00 work / 1:00 rest. The
messages quoted are fixtures in `test/pm5-ble.test.mjs`.

- **0x003E (its own characteristic):** total and split watt-minutes are right
  (189 and 194 for the two intervals, matching 0x42). Total restarts at each
  interval; split holds the last interval's value for a moment after that.
  Last error read 128 once, the PM5's "Code 128".
- **0x42** arrived only multiplexed, at the end of each interval's rest, never
  on `0x0042` itself. It has a fourth byte the spec doesn't list, which
  matched the interval number both times: `splitIntervalNumber`. Splits in a
  non-interval workout are untested.
- **0x003F** arrived once, after the workout, on its own characteristic. It's
  19 bytes, not the spec's 15; the last four were 0.
- **0x0043** is silent while idle and carries the force curve while rowing, in
  `0x003D`'s format. Not used.

## Still unverified

- **Multiplexed 0x3E watt-minutes and 0x3F**, the forms `PM5` listens to by
  default. All three multiplexed 0x3E messages recorded after the workout
  read a total of 4096 and a split of 0, where 194 was expected. The cause
  isn't known, so nothing is filtered. No multiplexed 0x3F was recorded.
- **0x3E's game, battery and BikeErg calibration** have only ever read 0.
