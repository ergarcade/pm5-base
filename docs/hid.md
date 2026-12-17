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
  turning bytes into fields in canonical units (seconds, metres, watts). Keys
  reuse the BLE names wherever the quantity matches (`elapsedTime`,
  `intervalType`, `driveLength`, …), so apps get the same field from either
  transport. Unknown keys are skipped.
- **Frames:** `HID_CONNECT_FRAMES`, `HID_STROKE_FRAME`, `HID_WORKOUT_FRAME`
  and `HID_ROTATING_FRAMES`. Each is a list of command byte arrays.
- **`PM5HID`:** the transport class. It handles Web HID I/O, the poll timer and
  event dispatch.

## Polling

| When | Frame | Event |
|---|---|---|
| Once, on connect | reset, then each of `HID_CONNECT_FRAMES`, then `GET_ERG_NUMBER` (it needs the HW address) | merged into `connected` data |
| Ticks 1, 3 and 4 of every 5 (100 ms each) | `HID_STROKE_FRAME` | `stroke` |
| Tick 0 of every 5 (every 500 ms) | `HID_WORKOUT_FRAME` | `workout` |
| Tick 2 of every 5 | the next of `HID_ROTATING_FRAMES` (each one every 2 s) | `workout` |

A reply is a `stroke` event if it contains `pm:bf` (stroke state), which only
the stroke frame asks for. Anything else is a `workout` event. `workout`
events include `status`, the PM's CSAFE state.

`ergMachineType` (0xED) is sent in every frame that carries a pace, so
`pm5printables.pace` can show `/1000m` on a BikeErg over HID too.

## Hardware findings (PM5, firmware 8200-000372-169)

- **The frame stops at the first rejected command.** If the PM5 rejects a
  command, it doesn't answer that command or anything after it in the frame,
  and it sets bit 0x10 in the status byte. So in every frame, confirmed
  commands come first and unverified ones last (pinned by
  `test/pm5-hid.test.mjs`).
- **The 0x7E/0x7F length byte also counts the bytes before it.** It includes
  every reply byte before the wrapper (status excluded), so it's only right
  when the wrapper comes first. `hidParseResponse` corrects for it. 0x1A's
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
- **Commands that need a live workout:** about 60 PM gets (stroke, totals,
  splits, rest, heart rate, state and device commands) were rejected by a
  PM5 that wasn't attached to an erg, both idle and during Just Row. They're
  implemented from the spec and marked unverified. See
  `docs/hid-live-test.md`.
- **Left out:**
  - `GET_CURRENT_WORKOUT_HASH` (0x72): the PM5 drops the whole frame and
    never replies.
  - `GET_HEARTBEATDATA` (0x6C): it drains a buffer the way the force plot
    does, so it's tracked with that in #23.

## Probing a command

`internal-tools`' `tools/hid-probe` sends raw frames from the command line
using this file's framing code:

```
node probe.mjs 7e 01 ed            # PM_GET_ERGMACHINETYPE via GETPMCFG
```
