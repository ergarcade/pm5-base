# PM5 monitors used for testing

Three PM5s have been used to develop and test pm5-base. Hardware findings in
`docs/ble.md` and `docs/hid.md` name the monitor they came from. Labels
match issue #26.

| Monitor | Serial | HW rev | Firmware | Sticker | Firmware line |
|---|---|---|---|---|---|
| A | 430115561 | 412 | `8200-000320-039.069` | 2015/02 | 0–39 |
| B | 430252802 | 502 | `8200-000320-039.069` | 2015/12 | 0–39 |
| C | 430501610 | 613 | `8200-000372-178.069` (169 until Dec 2026) | 2017/01 | 150–178 |

Monitor C is the one behind the firmware 169 and 178 findings, since it's
the only one that can run 1xx firmware.

## Firmware lines

Concept2 ships RowErg firmware in parallel lines by hardware: 0–39,
150–178, 200–217, 250–262 and 450–459, with the same fixes released to
each (e.g. 39.037 and 178.037). Firmware 154 "provided support for hardware
versions 600 to 700", so hardware below 600 stays on the 0–39 line and
can't be updated to 1xx. Source: Concept2's PM5 firmware timeline,
https://www.concept2.com.au/support/monitors/pm5/firmware-timeline.

The spec (`docs/csafe-spec.txt`) marks some features "PM5v1 does not
support this feature" without saying which hardware is PM5v1. The 0–39
line (part number `8200-000320`) behaves like PM5v1: it lacks the force
curve. Its "Valid for PM5 Vxxx" gates (150+, 168.050+, 172+, 178.30+) are
1xx-line numbers, so features gated that way are absent on 0–39.

## What each supports

Checked idle, not on an erg (#26). Rowing checks are still to do.

| | A (412) | B (502) | C (613) |
|---|---|---|---|
| BLE force curve `0x003D` | no | no | yes |
| BLE `0x003E`, `0x003F`, `0x0042` | no | no | yes |
| BLE `0x0043` (not in the spec) | no | no | yes |
| BLE `0x003C` | no | no | no |
| BLE device info `0x0011`, `0x0016`–`0x0018` | no | no | yes |
| BLE FTMS service, C2 heart-rate service | no | no | yes |
| BLE `setStatusRate(3)` | yes | yes | yes |
| USB: every command the transport sends | yes | not run (same firmware as A) | yes |
| USB `GET_FORCEPLOTDATA` 0x6B while idle | accepted, 0 bytes | accepted, 0 bytes | accepted, 0 bytes |

Over USB, 0x6B is accepted on both 0x1A and 0x7F by all three, so only a
read during a drive shows whether A and B ever return data.
