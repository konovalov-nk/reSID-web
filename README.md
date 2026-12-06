# reSID Web Synth

A 3-voice browser synthesizer built on [reSID](https://github.com/daglem/reSID),
Dag Lem's MOS 6581/8580 emulator, compiled to WebAssembly.

**Live demo:** <https://konovalov-nk.github.io/reSID-web/>

![screenshot](docs/screenshot.png)

## Features

- real SID emulation in the browser (reSID 1.0-pre1, WebAssembly)
- 3 / 6 / 9 / 12 voices (1–4 SID instances) with voice stealing, per-voice ADSR and velocity-sensitive sustain
- saw / triangle / pulse / noise and combined waveforms
- CLEAN/RAW mode for 6581 combined waveforms (see below)
- shared resonant filter, LP/BP/HP/off, 6581 or 8580 model
- PWM LFO, pitch bend, mod wheel → filter cutoff
- Web MIDI input (auto-selects KONTROL / KOMPLETE keyboards) and computer keyboard
- MIDI learn: map knobs (CC) and buttons (notes) to any parameter, multiple controls per parameter, saved in the browser
- built-in **Kontrol S61 preset**: CC14–21 → filter + envelope, CC22–29 → the rest, CC112–118 → switches
- oscilloscope + live voice display

## Why are 6581 combined waveforms quiet?

On a real MOS 6581, combined waveforms are not samples added together: they
are an analog network, and some combinations cancel each other out. At 50%
pulse width `SAW+PULSE` and `ALL3` are nearly silent, and `TRI+SAW` is about
10× quieter than a plain saw. reSID reproduces this faithfully.

The synth defaults to **CLEAN 8580** for combined waveforms on the 6581: it
uses the 8580 waveform tables while keeping the 6581 filter and envelope.
Switch to **6581 RAW** in the oscillator panel for the original behavior, or
choose the MOS 8580 chip model. Pulse width also affects the raw levels.

## Run locally

The built page is committed, so no toolchain is needed:

```bash
git clone https://github.com/konovalov-nk/reSID-web.git
cd reSID-web
python3 -m http.server 8765 --directory web
```

Open <http://localhost:8765>, click **ВКЛЮЧИТЬ ЗВУК**, allow MIDI access.
Web MIDI requires a secure context, so use `localhost` (not `file://`).

Play the MIDI keyboard, or use `A W S E D F T G Y H U J K`
(`Z`/`X` octave, `Space` panic).

### MIDI keyboard not visible

On Linux a DAW (Bitwig, Ardour, …) may hold the ALSA MIDI device
exclusively. Chrome then lists only `Midi Through Port-0`. Close the DAW or
release its MIDI input and reload the page. The computer keyboard always works.

## MIDI mapping

![MIDI mapping](docs/mapping.png)

Click **MAP** in the header, press **LEARN** next to a parameter, then move a
knob or press a button on the controller. Mappings are stored in
`localStorage`, so they survive reloads. Both CC and note messages are
supported, and one parameter can have several controls.

For discrete parameters (waveform, filter mode, chip model, quality,
polyphony) a CC mapping can work in two modes:

- **ABS** — the CC value selects an option across its range (good for knobs);
- **STEP** — each press advances to the next option (good for buttons).

Note messages always use **STEP**. Clear one mapping with `×` or everything
with **CLEAR ALL**.

Changing polyphony drops currently sounding notes.

### Kontrol S61 MK3 preset

Press **S61 PRESET** in the mapping panel to load a ready-made layout:

| Controls | Assignment |
| --- | --- |
| Knobs CC14–21 | cutoff, resonance, attack, decay, sustain, release, pulse width, volume |
| Knobs CC22–29 | PWM rate, PWM depth, mod→cutoff, waveform, filter mode, chip model, polyphony, quality |
| Top toggles CC112–118 | waveform cycle, filter mode, chip model, quality, polyphony, mute, CLEAN/RAW |
| CC119 | free for your own mappings |

### S61 screen labels

The keyboard screen shows labels from the Kontrol's active MIDI Template, not
from the web app — Web MIDI cannot send arbitrary text to the display. A
matching template is included: [`s61/reSID-web-synth.kmt`](s61/reSID-web-synth.kmt).
It names the knobs (`CUTOFF`, `RESO`, `ATTACK`, …) and buttons (`WAVE`,
`FILTER`, `MUTE`, …). Import it via **SHIFT + BROWSER → Import** (firmware
1.7.6+ and NI Hardware Connection Service required), or rename controls
on-device via **SETTINGS MIDI → Edit → Rename**. On Linux, HCS is not
available; use the on-device rename (no computer needed), or import the file
once on Windows/macOS. See [`s61/README.md`](s61/README.md) for details.

## Build

Requires [Emscripten](https://emscripten.org/) and the reSID submodule.

```bash
git clone --recurse-submodules https://github.com/konovalov-nk/reSID-web.git
cd reSID-web
# if you cloned without --recurse-submodules:
# git submodule update --init

# once
git clone https://github.com/emscripten-core/emsdk.git ~/emsdk
~/emsdk/emsdk install latest
~/emsdk/emsdk activate latest

# build web/resid.js + web/resid.wasm
EMSDK_DIR=~/emsdk ./build.sh
```

`RESID_SRC=/path/to/reSID/src ./build.sh` overrides the reSID location.

## Deploy

GitHub Pages serves the `gh-pages` branch. After changing anything under
`web/`, publish it with:

```bash
./deploy.sh
```

## Layout

- `reSID/` — upstream reSID (git submodule)
- `src/sid_synth.cpp` — C++ synth engine on top of reSID (voice allocation,
  ADSR, PWM LFO, filter routing)
- `src/siddefs.h` — emscripten-specific reSID config (constexpr `<cmath>` is
  not available in libc++, so filter coefficients are initialized at startup)
- `web/` — UI, Web MIDI, Web Audio, prebuilt WASM
- `s61/` — Kontrol S61 MK3 MIDI template with screen labels

## License

reSID is GPL-2.0-or-later; this glue code follows the same license.
See [LICENSE](LICENSE).
