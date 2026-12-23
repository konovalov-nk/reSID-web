#!/usr/bin/env bash
# Build the reSID WebAssembly module.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -n "${RESID_SRC:-}" ]; then
  :
elif [ -f "$HERE/reSID/src/sid.cc" ]; then
  RESID_SRC="$HERE/reSID/src"
else
  RESID_SRC="$HERE/../reSID/src"
fi

if ! command -v em++ >/dev/null 2>&1; then
  if [ -n "${EMSDK_DIR:-}" ] && [ -f "$EMSDK_DIR/emsdk_env.sh" ]; then
    # shellcheck disable=SC1091
    source "$EMSDK_DIR/emsdk_env.sh" >/dev/null 2>&1
  fi
fi

if ! command -v em++ >/dev/null 2>&1; then
  echo "em++ not found. Set EMSDK_DIR or source emsdk_env.sh first." >&2
  exit 1
fi

if [ ! -f "$RESID_SRC/sid.cc" ]; then
  echo "reSID sources not found in $RESID_SRC (set RESID_SRC)." >&2
  exit 1
fi

mkdir -p "$HERE/web"

em++ -O3 -std=c++17 \
  -I"$RESID_SRC" -I"$HERE/src" \
  "$RESID_SRC/sid.cc" \
  "$RESID_SRC/voice.cc" \
  "$RESID_SRC/wave.cc" \
  "$RESID_SRC/envelope.cc" \
  "$RESID_SRC/filter.cc" \
  "$RESID_SRC/extfilt.cc" \
  "$RESID_SRC/pot.cc" \
  "$HERE/src/sid_synth.cpp" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createReSID \
  -sENVIRONMENT=web -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 \
  -sEXPORTED_FUNCTIONS='["_sid_init","_sid_note_on","_sid_note_off","_sid_all_notes_off","_sid_pitch_bend","_sid_set_param","_sid_render","_sid_render_cycles","_sid_render_count","_sid_voice_note","_sid_version","_sid_write","_sid_read","_sid_set_model","_sid_set_raw_mode","_sid_set_filter_bias","_sid_set_passband"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAP16"]' \
  -o "$HERE/web/resid.js"

echo "built $HERE/web/resid.js + resid.wasm"
