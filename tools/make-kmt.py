#!/usr/bin/env python3
"""Generate a Kontrol S61 MK3 MIDI template for the reSID web synth.

The .kmt format is JSON. Import the generated file on the keyboard via
SHIFT + BROWSER -> Import (requires NI Hardware Connection Service).
"""

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "s61" / "reSID-web-synth.kmt"


def knob(cc, label):
    return {
        "custom_label": True,
        "display_mode": "unipolar_int",
        "label": label,
        "mapping": {
            "assignment": {"cc": {"midi_cc_number": cc, "midi_channel": 0}},
            "behaviour": {"absolute": {"max": 127, "min": 0}},
        },
    }


def button(cc, label, color="White", off=0, on=127):
    return {
        "color": color,
        "custom_label": True,
        "label": label,
        "mapping": {
            "assignment": {"cc": {"midi_cc_number": cc, "midi_channel": 0}},
            "behaviour": {"toggle": {"off": off, "on": on}},
        },
    }


def page(knobs, buttons):
    return {"buttons": buttons, "knobs": knobs}


buttons = [
    button(112, "WAVE"),
    button(113, "FILTER"),
    button(114, "CHIP"),
    button(115, "QUALITY"),
    button(116, "VOICES"),
    button(117, "MUTE", "Red", off=127, on=0),
    button(118, "CLEAN"),
    button(119, "FREE"),
]

page1 = page([
    knob(14, "CUTOFF"),
    knob(15, "RESO"),
    knob(16, "ATTACK"),
    knob(17, "DECAY"),
    knob(18, "SUSTAIN"),
    knob(19, "RELEASE"),
    knob(20, "PULSE W"),
    knob(21, "VOLUME"),
], buttons)

page2 = page([
    knob(22, "PWM RATE"),
    knob(23, "PWM DEPTH"),
    knob(24, "MOD"),
    knob(25, "WAVE"),
    knob(26, "FILTER"),
    knob(27, "CHIP"),
    knob(28, "VOICES"),
    knob(29, "QUALITY"),
], buttons)

template = {
    "color": "",
    "hide_template_name": False,
    "image_data": "",
    "template_name": "reSID Web Synth",
    "keyboard_assignments": [{
        "color": "",
        "disable": False,
        "midi_channel": 0,
        "semitones_transpose": 0,
        "upper_key": 127,
        "velocity_curve": None,
    }],
    "pedal_assignments": {
        "PedalAssign1": None,
        "PedalAssign2": None,
        "PedalExpression": {
            "pedal_continuous_configuration": {
                "configuration": {"invert": False, "swap_tip_ring": False},
                "mapping": {
                    "assignment": {"cc": {"midi_cc_number": 11, "midi_channel": 0}},
                    "behaviour": {"range": {"max": 127, "min": 0}},
                },
            }
        },
        "PedalSustain": {
            "pedal_switch_configuration": {
                "configuration": {"invert": False},
                "mapping_ring": {
                    "assignment": {"cc": {"midi_cc_number": 65, "midi_channel": 0}},
                    "behaviour": {"gate": {"off": 0, "on": 127}},
                },
                "mapping_tip": {
                    "assignment": {"cc": {"midi_cc_number": 64, "midi_channel": 0}},
                    "behaviour": {"gate": {"off": 0, "on": 127}},
                },
            }
        },
    },
    "touchstrip_assignments": {
        "TouchStrip": {
            "assignment": {"cc": {"midi_cc_number": 1, "midi_channel": 0}},
            "behaviour": {"range": {"max": 127, "min": 0}},
        }
    },
    "wheel_assignments": {
        "Modulation": {
            "assignment": {"cc": {"midi_cc_number": 1, "midi_channel": 0}},
            "behaviour": {"range": {"max": 127, "min": 0}},
        },
        "Pitchbend": {
            "assignment": {"pitch_bend": {"midi_channel": 0}},
            "behaviour": {"range": {"max": 16383, "min": 0}},
        },
    },
    "pages": [page1, page2],
}

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps(template, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
print(f"wrote {OUT}")
