# example

A reference app built on the [pm5-base](../README.md) library, showing every
workout variable a Concept2 PM5 reports in real time. It supports the same
three transports as the library: **Bluetooth**, **USB**, and **Mock** (no
hardware required).

## Requirements

* Chrome or Edge for Bluetooth/USB (both need Chromium; Web HID is not
  supported in Firefox or Safari). See [Web Bluetooth support].
* A [PM5] attached to a [Concept2 ergometer] — not needed for Mock.

## Running it

Serve the **repo root** (not this directory) with a static file server, since
`example/` loads library files from `../lib/`:

```
python3 -m http.server 8000
```

then visit `http://localhost:8000/example/`.

## Usage

* Choose **Bluetooth**, **USB**, or **Mock** under **Source**.
* **Bluetooth:** on the PM5, **More Options** → **Turn Wireless ON**.
  **USB:** connect the PM5 to your computer.
  **Mock:** nothing to set up — it replays a recorded workout on its own.
* Click the **Connect** button. For Bluetooth/USB, select the PM5 from the
  browser's picker.
* Give it a sec.
* Click any field to highlight it.
* For Bluetooth/USB: set up a workout on the PM5, start rowing / skiing /
  biking, and watch the numbers change. For Mock, the numbers start climbing
  immediately (real-time by default, looping). Under **Source**, the replay
  speed (1x–16x) can be changed live, and **Workout** takes a `.csv` (Concept2 Logbook export) or
  `.json` (e.g. from `ergarcade/recorder`'s full-fidelity export) to replay
  that instead of the shipped demo workout.
* **Split metrics into cards** (under **Settings**): by default, fields
  are grouped into one card per event type, matching how the data actually
  arrives on the wire (e.g. everything BLE reports lands under one
  "Multiplexed Information" card, same as on real hardware). Check the box to
  instead give every individual metric its own card — a display-only
  regrouping for browsing the data, not a protocol distinction.
* **Theme** (under **Settings**): light, dark, or follow the system.

Tested on Chrome on macOS. [Source on GitHub].

For how the library classes used here (`PM5`, `PM5HID`, `PM5Mock`,
`pm5fields`) work, see the [main README](../README.md).

[Web Bluetooth support]: https://caniuse.com/#feat=web-bluetooth
[PM5]: https://www.concept2.com/indoor-rowers/performance-monitors
[Concept2 ergometer]: https://www.concept2.com
[Source on GitHub]: https://github.com/ergarcade/pm5-base
