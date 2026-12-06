import createReSID from './resid.js';

/* ------------------------------------------------------------------ */
/*  Engine parameter ids (must match src/sid_synth.cpp)                */
/* ------------------------------------------------------------------ */
const P_WAVEFORM = 0, P_PW = 1, P_ATTACK = 2, P_DECAY = 3, P_SUSTAIN = 4,
      P_RELEASE = 5, P_CUTOFF = 6, P_RESONANCE = 7, P_VOLUME = 8,
      P_FILTER_MODE = 9, P_MODEL = 10, P_PWM_RATE = 11, P_PWM_DEPTH = 12,
      P_QUALITY = 13, P_MOD_WHEEL = 14, P_POLYPHONY = 15, P_COMBO_FIX = 16;
const MAX_VOICES = 12;

const WAVES = [
  { value: 0x10, label: 'TRI' },
  { value: 0x20, label: 'SAW' },
  { value: 0x40, label: 'PULSE' },
  { value: 0x80, label: 'NOISE' },
  { value: 0x30, label: 'TRI+SAW' },
  { value: 0x50, label: 'TRI+PUL' },
  { value: 0x60, label: 'SAW+PUL' },
  { value: 0x70, label: 'ALL 3' },
];

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (n) => `${NOTE_NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`;

const $ = (sel) => document.querySelector(sel);

/* ------------------------------------------------------------------ */
/*  UI state                                                          */
/* ------------------------------------------------------------------ */
const state = {
  [P_WAVEFORM]: 0x40,
  [P_PW]: 50,
  [P_ATTACK]: 0,
  [P_DECAY]: 8,
  [P_SUSTAIN]: 12,
  [P_RELEASE]: 6,
  [P_CUTOFF]: 900,
  [P_RESONANCE]: 8,
  [P_VOLUME]: 15,
  [P_FILTER_MODE]: 0,
  [P_MODEL]: 0,
  [P_PWM_RATE]: 0.40,
  [P_PWM_DEPTH]: 25,
  [P_QUALITY]: 2,
  [P_MOD_WHEEL]: 0,
  [P_POLYPHONY]: 6,
  [P_COMBO_FIX]: 1,
};

let module = null;
let ctx = null;
let analyser = null;
let started = false;
let booting = false;

/* ------------------------------------------------------------------ */
/*  Parameter plumbing                                                */
/* ------------------------------------------------------------------ */
function paramValue(id, uiValue) {
  if (id === P_PW || id === P_PWM_DEPTH || id === P_MOD_WHEEL) return uiValue / 100;
  return uiValue;
}

function applyParam(id) {
  if (!module) return;
  module._sid_set_param(id, paramValue(id, state[id]));
}

function applyAllParams() {
  for (const key of Object.keys(state)) applyParam(Number(key));
}

/* ------------------------------------------------------------------ */
/*  Controls                                                          */
/* ------------------------------------------------------------------ */
const controlsEl = $('#controls');
const uiUpdaters = {};
const paramMeta = {};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function addGroup(title) {
  const group = el('div', 'group');
  group.appendChild(el('div', 'group-title', title));
  controlsEl.appendChild(group);
  return group;
}

function addSlider(group, opts) {
  const control = el('div', 'control');
  const top = el('div', 'control-top');
  const label = el('span', null, opts.label);
  const value = el('span', 'value');
  top.append(label, value);

  const input = document.createElement('input');
  input.type = 'range';
  input.min = opts.min;
  input.max = opts.max;
  input.step = opts.step;
  input.value = state[opts.id];

  const paint = () => {
    value.textContent = opts.format ? opts.format(Number(input.value)) : input.value;
  };
  paint();

  input.addEventListener('input', () => {
    commitSlider(Number(input.value));
  });

  const setUi = (v) => {
    input.value = v;
    state[opts.id] = Number(v);
    paint();
  };
  const commitSlider = (v) => {
    input.value = v;
    state[opts.id] = Number(v);
    paint();
    applyParam(opts.id);
  };

  control.append(top, input);
  group.appendChild(control);
  paramMeta[opts.id] = {
    id: opts.id,
    label: opts.label,
    kind: 'continuous',
    min: Number(opts.min),
    max: Number(opts.max),
    step: Number(opts.step),
    setUi,
    commit: commitSlider,
  };
  uiUpdaters[opts.id] = setUi;
}

function addSegmented(group, id, label, items, activeValue, onPick) {
  const wrap = el('div', 'seg');
  const buttons = [];
  const setUi = (v) => {
    state[id] = Number(v);
    buttons.forEach((b) => b.classList.toggle('active', Number(b.dataset.value) === Number(v)));
  };
  const commit = (v) => {
    setUi(v);
    onPick(v);
  };
  for (const item of items) {
    const btn = el('button', null, item.label);
    btn.type = 'button';
    btn.dataset.value = String(item.value);
    btn.addEventListener('click', () => commit(item.value));
    buttons.push(btn);
    wrap.appendChild(btn);
  }
  buttons.forEach((b) => b.classList.toggle('active', Number(b.dataset.value) === activeValue));
  group.appendChild(wrap);
  paramMeta[id] = {
    id,
    label,
    kind: 'discrete',
    options: items,
    setUi,
    commit,
  };
  return buttons;
}

/* ----- OSC -------------------------------------------------------- */
const osc = addGroup('OSCILLATOR');
addSegmented(osc, P_WAVEFORM, 'WAVEFORM', WAVES, state[P_WAVEFORM], (value) => {
  state[P_WAVEFORM] = value;
  applyParam(P_WAVEFORM);
});
osc.appendChild(el('div', 'mini-label', '6581 COMBINED WAVES'));
addSegmented(osc, P_COMBO_FIX, 'COMBINED WAVES', [
  { value: 1, label: 'CLEAN 8580' },
  { value: 0, label: '6581 RAW' },
], state[P_COMBO_FIX], (value) => {
  state[P_COMBO_FIX] = value;
  applyParam(P_COMBO_FIX);
});
addSlider(osc, {
  id: P_PW, label: 'PULSE WIDTH', min: 2, max: 98, step: 1,
  format: (v) => `${v}%`,
});
addSlider(osc, {
  id: P_PWM_RATE, label: 'PWM RATE', min: 0, max: 5, step: 0.01,
  format: (v) => `${v.toFixed(2)} Hz`,
});
addSlider(osc, {
  id: P_PWM_DEPTH, label: 'PWM DEPTH', min: 0, max: 48, step: 1,
  format: (v) => `${v}%`,
});

/* ----- ENVELOPE --------------------------------------------------- */
const env = addGroup('ENVELOPE');
const envGrid = el('div', 'env-grid');
env.appendChild(envGrid);
const addEnv = (opts) => {
  const tmp = el('div');
  addSlider(tmp, opts);
  envGrid.appendChild(tmp.firstChild);
};
const envFormat = (v) => String(v);
addEnv({ id: P_ATTACK, label: 'ATTACK', min: 0, max: 15, step: 1, format: envFormat });
addEnv({ id: P_DECAY, label: 'DECAY', min: 0, max: 15, step: 1, format: envFormat });
addEnv({ id: P_SUSTAIN, label: 'SUSTAIN', min: 0, max: 15, step: 1, format: envFormat });
addEnv({ id: P_RELEASE, label: 'RELEASE', min: 0, max: 15, step: 1, format: envFormat });

/* ----- FILTER ----------------------------------------------------- */
const filt = addGroup('FILTER');
addSlider(filt, {
  id: P_CUTOFF, label: 'CUTOFF', min: 0, max: 2047, step: 1,
  format: (v) => String(v),
});
addSlider(filt, {
  id: P_RESONANCE, label: 'RESONANCE', min: 0, max: 15, step: 1,
  format: (v) => String(v),
});
addSlider(filt, {
  id: P_MOD_WHEEL, label: 'MOD → CUTOFF', min: 0, max: 100, step: 1,
  format: (v) => `${v}%`,
});
addSegmented(filt, P_FILTER_MODE, 'FILTER MODE', [
  { value: 0, label: 'LOW PASS' },
  { value: 1, label: 'BAND PASS' },
  { value: 2, label: 'HIGH PASS' },
  { value: 3, label: 'FILTER OFF' },
], state[P_FILTER_MODE], (value) => {
  state[P_FILTER_MODE] = value;
  applyParam(P_FILTER_MODE);
});

/* ----- OUTPUT ----------------------------------------------------- */
const out = addGroup('OUTPUT');
addSlider(out, {
  id: P_VOLUME, label: 'VOLUME', min: 0, max: 15, step: 1,
  format: (v) => String(v),
});
addSegmented(out, P_MODEL, 'CHIP MODEL', [
  { value: 0, label: 'MOS 6581' },
  { value: 1, label: 'MOS 8580' },
], state[P_MODEL], (value) => {
  state[P_MODEL] = value;
  clearPressedState();
  applyParam(P_MODEL);
});
addSegmented(out, P_QUALITY, 'QUALITY', [
  { value: 0, label: 'FAST' },
  { value: 1, label: 'INTERP' },
  { value: 2, label: 'HQ' },
], state[P_QUALITY], (value) => {
  state[P_QUALITY] = value;
  applyParam(P_QUALITY);
});

/* ----- POLYPHONY -------------------------------------------------- */
const poly = addGroup('POLYPHONY');
addSegmented(poly, P_POLYPHONY, 'POLYPHONY', [
  { value: 3, label: '3 · 1 SID' },
  { value: 6, label: '6 · 2 SID' },
  { value: 9, label: '9 · 3 SID' },
  { value: 12, label: '12 · 4 SID' },
], state[P_POLYPHONY], (value) => {
  state[P_POLYPHONY] = value;
  clearPressedState();
  applyParam(P_POLYPHONY);
  updateVoiceSlots();
});

/* ------------------------------------------------------------------ */
/*  Piano                                                             */
/* ------------------------------------------------------------------ */
const FIRST_NOTE = 48;   // C3
const LAST_NOTE = 72;    // C5
const BLACK = new Set([1, 3, 6, 8, 10]);
const isBlack = (n) => BLACK.has(((n % 12) + 12) % 12);

const pianoEl = $('#piano');
const whites = [];
for (let n = FIRST_NOTE; n <= LAST_NOTE; n++) if (!isBlack(n)) whites.push(n);
const whiteW = 100 / whites.length;

for (let i = 0; i < whites.length; i++) {
  const n = whites[i];
  const key = el('div', 'key white');
  key.dataset.note = String(n);
  key.style.left = `${i * whiteW}%`;
  key.style.width = `${whiteW}%`;
  if (n % 12 === 0) key.appendChild(el('span', 'label', noteName(n)));
  pianoEl.appendChild(key);
}
for (let n = FIRST_NOTE; n <= LAST_NOTE; n++) {
  if (!isBlack(n)) continue;
  const whitesBefore = whites.filter((w) => w < n).length;
  const key = el('div', 'key black');
  key.dataset.note = String(n);
  key.style.left = `${whitesBefore * whiteW - whiteW * 0.31}%`;
  key.style.width = `${whiteW * 0.62}%`;
  pianoEl.appendChild(key);
}

function highlight(note, on) {
  const key = pianoEl.querySelector(`[data-note="${note}"]`);
  if (key) key.classList.toggle('active', on);
}

const pointerNotes = new Map();

pianoEl.addEventListener('pointerdown', (e) => {
  const key = e.target.closest('.key');
  if (!key) return;
  e.preventDefault();
  const note = Number(key.dataset.note);
  pointerNotes.set(e.pointerId, note);
  press(note, 100);
});

function releasePointer(e) {
  const note = pointerNotes.get(e.pointerId);
  if (note === undefined) return;
  pointerNotes.delete(e.pointerId);
  release(note);
}
document.addEventListener('pointerup', releasePointer);
document.addEventListener('pointercancel', releasePointer);

/* ------------------------------------------------------------------ */
/*  Note handling + MIDI                                              */
/* ------------------------------------------------------------------ */
const pressed = new Set();
const deferred = new Set();
let sustainDown = false;
let midiAccess = null;
let midiInput = null;

function press(note, velocity = 100) {
  if (!started) return;
  pressed.add(note);
  deferred.delete(note);
  module._sid_note_on(note, velocity);
  highlight(note, true);
  $('#note-readout').textContent = noteName(note);
}

function release(note) {
  if (!started) return;
  pressed.delete(note);
  if (sustainDown) {
    deferred.add(note);
    return;
  }
  module._sid_note_off(note);
  highlight(note, false);
}

function pedalUp() {
  for (const note of deferred) {
    if (!pressed.has(note) && module) module._sid_note_off(note);
    highlight(note, false);
  }
  deferred.clear();
}

function clearPressedState() {
  pressed.clear();
  deferred.clear();
  pointerNotes.clear();
  document.querySelectorAll('.key.active').forEach((k) => k.classList.remove('active'));
}

function panic() {
  clearPressedState();
  if (module) module._sid_all_notes_off();
}

$('#panic').addEventListener('click', panic);
window.addEventListener('blur', panic);

/* ------------------------------------------------------------------ */
/*  MIDI mapping / learn                                              */
/* ------------------------------------------------------------------ */
const MAP_KEY = 'resid.midiMap.v2';
const MAP_KEY_V1 = 'resid.midiMap.v1';
let mappings = {}; // paramId -> array of { type, number, mode }
let learnParam = null;
const ccLastValue = new Map();

function validMapping(m) {
  return m && (m.type === 'cc' || m.type === 'note')
    && Number.isInteger(m.number) && m.number >= 0 && m.number <= 127;
}

function loadMappings() {
  try {
    let data = null;
    const raw = localStorage.getItem(MAP_KEY);
    if (raw) {
      data = JSON.parse(raw);
    } else {
      const oldRaw = localStorage.getItem(MAP_KEY_V1);
      if (oldRaw) {
        const old = JSON.parse(oldRaw);
        data = {};
        for (const [id, m] of Object.entries(old)) data[id] = [m];
      }
    }
    if (!data) return;

    for (const [id, value] of Object.entries(data)) {
      const paramId = Number(id);
      if (!paramMeta[paramId]) continue;
      const list = Array.isArray(value) ? value : [value];
      const clean = list.filter(validMapping).map((m) => ({
        type: m.type,
        number: m.number,
        mode: m.mode === 'step' ? 'step' : 'abs',
      }));
      if (clean.length) mappings[paramId] = clean;
    }
  } catch (err) {
    console.warn('MIDI map load:', err);
  }
}

function saveMappings() {
  try {
    localStorage.setItem(MAP_KEY, JSON.stringify(mappings));
  } catch (err) {
    console.warn('MIDI map save:', err);
  }
}

function mappingCount() {
  let count = 0;
  for (const list of Object.values(mappings)) count += list.length;
  return count;
}

function findMapping(type, number) {
  for (const [id, list] of Object.entries(mappings)) {
    for (const m of list) {
      if (m.type === type && m.number === number) {
        return { paramId: Number(id), mapping: m };
      }
    }
  }
  return null;
}

function removeControlEverywhere(type, number) {
  for (const [id, list] of Object.entries(mappings)) {
    const filtered = list.filter((m) => !(m.type === type && m.number === number));
    if (filtered.length) mappings[Number(id)] = filtered;
    else delete mappings[Number(id)];
  }
}

function bindMapping(paramId, type, number) {
  removeControlEverywhere(type, number);
  const discrete = paramMeta[paramId].kind === 'discrete';
  const mapping = {
    type,
    number,
    mode: discrete && type === 'note' ? 'step' : 'abs',
  };
  if (!mappings[paramId]) mappings[paramId] = [];
  mappings[paramId].push(mapping);
  learnParam = null;
  saveMappings();
  renderMapPanel();
  return mapping;
}

function unbindMapping(paramId, mapping) {
  const list = (mappings[paramId] || []).filter((m) => m !== mapping);
  if (list.length) mappings[paramId] = list;
  else delete mappings[paramId];
  saveMappings();
  renderMapPanel();
}

function applyMapped(paramId, value, type, mapping) {
  const meta = paramMeta[paramId];
  if (!meta || !mapping) return;

  if (meta.kind === 'continuous') {
    if (type === 'cc') {
      let v = meta.min + (value / 127) * (meta.max - meta.min);
      v = Math.round((v - meta.min) / meta.step) * meta.step + meta.min;
      v = Math.min(meta.max, Math.max(meta.min, v));
      meta.commit(Number(v.toFixed(6)));
    } else {
      let v = state[paramId] + meta.step;
      if (v > meta.max) v = meta.min;
      meta.commit(Number(v.toFixed(6)));
    }
    return;
  }

  const n = meta.options.length;
  if (type === 'note' || mapping.mode === 'step') {
    if (type === 'cc') {
      const key = `cc:${mapping.number}`;
      const last = ccLastValue.get(key);
      ccLastValue.set(key, value);
      // Cycle only on a rising edge; knobs in STEP mode step once per turn.
      if (!(value >= 64 && last !== value)) return;
    }
    const idx = Math.max(0, meta.options.findIndex(
      (o) => Number(o.value) === Number(state[paramId])
    ));
    meta.commit(meta.options[(idx + 1) % n].value);
  } else {
    const idx = Math.min(n - 1, Math.max(0, Math.round((value / 127) * (n - 1))));
    meta.commit(meta.options[idx].value);
  }
}

const S61_PRESET = [
  // first 8 knobs: filter + envelope + the most audible stuff
  [P_CUTOFF, 'cc', 14, 'abs'],
  [P_RESONANCE, 'cc', 15, 'abs'],
  [P_ATTACK, 'cc', 16, 'abs'],
  [P_DECAY, 'cc', 17, 'abs'],
  [P_SUSTAIN, 'cc', 18, 'abs'],
  [P_RELEASE, 'cc', 19, 'abs'],
  [P_PW, 'cc', 20, 'abs'],
  [P_VOLUME, 'cc', 21, 'abs'],
  // second 8 knobs: secondary parameters
  [P_PWM_RATE, 'cc', 22, 'abs'],
  [P_PWM_DEPTH, 'cc', 23, 'abs'],
  [P_MOD_WHEEL, 'cc', 24, 'abs'],
  [P_WAVEFORM, 'cc', 25, 'abs'],
  [P_FILTER_MODE, 'cc', 26, 'abs'],
  [P_MODEL, 'cc', 27, 'abs'],
  [P_POLYPHONY, 'cc', 28, 'abs'],
  [P_QUALITY, 'cc', 29, 'abs'],
  // top row: switches (also some duplicates of the knobs)
  [P_WAVEFORM, 'cc', 112, 'step'],
  [P_FILTER_MODE, 'cc', 113, 'step'],
  [P_MODEL, 'cc', 114, 'step'],
  [P_QUALITY, 'cc', 115, 'step'],
  [P_POLYPHONY, 'cc', 116, 'step'],
  [P_VOLUME, 'cc', 117, 'abs'], // mute button (0 / 15)
  [P_COMBO_FIX, 'cc', 118, 'step'], // 6581 CLEAN / RAW
];

function applyS61Preset() {
  if (Object.keys(mappings).length && !window.confirm(
    'Заменить текущие маппинги пресетом Kontrol S61 MK3?'
  )) return;

  mappings = {};
  for (const [id, type, number, mode] of S61_PRESET) {
    if (!mappings[id]) mappings[id] = [];
    mappings[id].push({ type, number, mode });
  }
  learnParam = null;
  saveMappings();
  renderMapPanel();
}

const MAP_ORDER = [
  P_WAVEFORM, P_COMBO_FIX, P_PW, P_PWM_RATE, P_PWM_DEPTH,
  P_ATTACK, P_DECAY, P_SUSTAIN, P_RELEASE,
  P_CUTOFF, P_RESONANCE, P_MOD_WHEEL, P_FILTER_MODE,
  P_VOLUME, P_POLYPHONY, P_MODEL, P_QUALITY,
];

function renderMapPanel() {
  const list = $('#map-list');
  if (!list) return;
  list.innerHTML = '';

  for (const id of MAP_ORDER) {
    const meta = paramMeta[id];
    if (!meta) continue;
    const row = el('div', 'map-row');
    if (learnParam === meta.id) row.classList.add('learning');

    row.appendChild(el('span', 'map-name', meta.label));
    const bind = el('div', 'map-bind');
    const bindings = mappings[meta.id] || [];

    if (bindings.length) {
      for (const mapping of bindings) {
        bind.appendChild(el('span', 'map-badge',
          `${mapping.type === 'cc' ? 'CC' : 'NOTE'} ${mapping.number}`));

        if (meta.kind === 'discrete' && mapping.type === 'cc') {
          const modeBtn = el('button', 'map-small', mapping.mode === 'step' ? 'STEP' : 'ABS');
          modeBtn.type = 'button';
          modeBtn.title = 'ABS — значение CC, STEP — переключение по нажатию';
          modeBtn.addEventListener('click', () => {
            mapping.mode = mapping.mode === 'step' ? 'abs' : 'step';
            saveMappings();
            renderMapPanel();
          });
          bind.appendChild(modeBtn);
        }

        const clearBtn = el('button', 'map-small map-clear-one', '×');
        clearBtn.type = 'button';
        clearBtn.title = 'Убрать маппинг';
        clearBtn.addEventListener('click', () => unbindMapping(meta.id, mapping));
        bind.appendChild(clearBtn);
      }
    } else {
      bind.appendChild(el('span', 'map-empty', '—'));
    }

    const learnBtn = el('button', 'map-small learn',
      learnParam === meta.id ? 'ЖДУ…' : 'LEARN');
    learnBtn.type = 'button';
    if (learnParam === meta.id) learnBtn.classList.add('armed');
    learnBtn.addEventListener('click', () => {
      learnParam = learnParam === meta.id ? null : meta.id;
      renderMapPanel();
    });
    bind.appendChild(learnBtn);

    row.appendChild(bind);
    list.appendChild(row);
  }

  const count = mappingCount();
  $('#map-status').textContent = learnParam !== null
    ? `${paramMeta[learnParam].label}: двигай крутилку или жми кнопку`
    : (count ? `${count} mapped` : 'нажми LEARN у параметра');
  $('#map-open').textContent = count ? `MAP ${count}` : 'MAP';
  $('#map-open').classList.toggle('has-map', count > 0);
}

const mapOverlay = $('#map-overlay');

function openMap() {
  mapOverlay.classList.remove('hidden');
  renderMapPanel();
}

function closeMap() {
  mapOverlay.classList.add('hidden');
  learnParam = null;
}

$('#map-open').addEventListener('click', () => {
  if (mapOverlay.classList.contains('hidden')) openMap();
  else closeMap();
});
$('#map-close').addEventListener('click', closeMap);
mapOverlay.addEventListener('click', (e) => {
  if (e.target === mapOverlay) closeMap();
});
$('#map-clear').addEventListener('click', () => {
  mappings = {};
  learnParam = null;
  saveMappings();
  renderMapPanel();
});
$('#map-preset').addEventListener('click', applyS61Preset);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !mapOverlay.classList.contains('hidden')) closeMap();
});

loadMappings();
renderMapPanel();

function handleMidi(event) {
  const data = event.data;
  if (!data || data.length < 2) return;
  const cmd = data[0] & 0xf0;
  const isNoteOn = cmd === 0x90 && data[2] > 0;
  const isNoteOff = cmd === 0x80 || (cmd === 0x90 && data[2] === 0);

  if (learnParam !== null) {
    if (cmd === 0xb0) {
      const learned = learnParam;
      const learnedMapping = bindMapping(learned, 'cc', data[1]);
      applyMapped(learned, data[2], 'cc', learnedMapping);
      return;
    }
    if (isNoteOn) {
      bindMapping(learnParam, 'note', data[1]);
      return;
    }
    if (isNoteOff) return;
  }

  if (cmd === 0xb0) {
    const cc = data[1];
    const value = data[2];
    if (cc === 120 || cc === 123) {
      panic();
      return;
    }
    const mapped = findMapping('cc', cc);
    if (mapped) {
      applyMapped(mapped.paramId, value, 'cc', mapped.mapping);
      return;
    }
    if (cc === 1) {
      state[P_MOD_WHEEL] = Math.round(value / 127 * 100);
      if (uiUpdaters[P_MOD_WHEEL]) uiUpdaters[P_MOD_WHEEL](state[P_MOD_WHEEL]);
      applyParam(P_MOD_WHEEL);
    } else if (cc === 64) {
      const down = value >= 64;
      if (sustainDown && !down) pedalUp();
      sustainDown = down;
    }
    return;
  }

  if (isNoteOn) {
    const mapped = findMapping('note', data[1]);
    if (mapped) {
      applyMapped(mapped.paramId, data[2], 'note', mapped.mapping);
      return;
    }
    press(data[1], data[2]);
    return;
  }

  if (isNoteOff) {
    if (findMapping('note', data[1])) return;
    release(data[1]);
    return;
  }

  if (cmd === 0xe0) {
    const bend = (((data[2] << 7) | data[1]) - 8192) / 8192 * 2;
    if (module) module._sid_pitch_bend(bend);
  }
}

function refreshMidi() {
  const select = $('#midi-select');
  const dot = $('#midi-dot');
  const currentId = midiInput ? midiInput.id : select.value;

  [...select.querySelectorAll('option[data-midi]')].forEach((o) => o.remove());
  select.querySelector('option').textContent = 'MIDI: —';

  if (!midiAccess) {
    dot.classList.remove('on');
    return;
  }

  const inputs = [...midiAccess.inputs.values()];
  if (inputs.length === 0) {
    dot.classList.remove('on');
    $('#status').textContent = 'звук включён · MIDI: нет устройств';
    return;
  }

  for (const input of inputs) {
    const option = document.createElement('option');
    option.value = input.id;
    option.dataset.midi = '1';
    option.textContent = `MIDI: ${input.name}`;
    select.appendChild(option);
  }

  let chosen = inputs.find((i) => i.id === currentId);
  const preferred = inputs.find((i) => /KONTROL|S61|KOMPLETE/i.test(i.name));
  // If the current input is the generic ALSA "Midi Through" port and a real
  // keyboard shows up later (e.g. after a DAW releases it), switch to it.
  if (!chosen || (preferred && chosen === inputs.find((i) => i.name === 'Midi Through Port-0'))) {
    chosen = preferred;
  }
  if (!chosen) chosen = inputs[0];

  if (midiInput && midiInput !== chosen) midiInput.onmidimessage = null;
  midiInput = chosen;
  midiInput.onmidimessage = handleMidi;
  select.value = chosen.id;
  dot.classList.add('on');

  const onlyThrough = inputs.length === 1 && /Midi Through/i.test(chosen.name);
  $('#status').textContent = onlyThrough
    ? 'звук включён · MIDI: Midi Through (занято DAW?)'
    : `звук включён · MIDI: ${chosen.name}`;
}

async function initMidi() {
  if (!navigator.requestMIDIAccess) {
    $('#status').textContent = 'звук включён · Web MIDI не поддерживается';
    return;
  }
  try {
    midiAccess = await navigator.requestMIDIAccess({ sysex: false });
    midiAccess.onstatechange = refreshMidi;
    refreshMidi();
  } catch (err) {
    console.warn('MIDI access:', err);
    $('#status').textContent = 'звук включён · MIDI: доступ запрещён';
  }
}

$('#midi-select').addEventListener('change', (e) => {
  const id = e.target.value;
  if (!midiAccess || !id) return;
  const chosen = [...midiAccess.inputs.values()].find((i) => i.id === id);
  if (!chosen) return;
  if (midiInput) midiInput.onmidimessage = null;
  midiInput = chosen;
  midiInput.onmidimessage = handleMidi;
  $('#midi-dot').classList.add('on');
  $('#status').textContent = `звук включён · MIDI: ${chosen.name}`;
});

/* ------------------------------------------------------------------ */
/*  Computer keyboard                                                 */
/* ------------------------------------------------------------------ */
const KEYMAP = {
  KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6,
  KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12,
  KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16,
};
let octaveShift = 0;
const keyboardNotes = new Set();

window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'BUTTON', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.code === 'KeyZ') {
    octaveShift = Math.max(-12, octaveShift - 12);
    return;
  }
  if (e.code === 'KeyX') {
    octaveShift = Math.min(12, octaveShift + 12);
    return;
  }
  if (e.code === 'Space') {
    e.preventDefault();
    panic();
    return;
  }
  const offset = KEYMAP[e.code];
  if (offset === undefined || e.repeat || !started) return;
  e.preventDefault();
  const note = FIRST_NOTE + octaveShift + offset;
  keyboardNotes.add(note);
  press(note, 100);
});

window.addEventListener('keyup', (e) => {
  const offset = KEYMAP[e.code];
  if (offset === undefined) return;
  const note = FIRST_NOTE + octaveShift + offset;
  keyboardNotes.delete(note);
  release(note);
});

/* ------------------------------------------------------------------ */
/*  Audio + boot                                                      */
/* ------------------------------------------------------------------ */
const overlay = $('#overlay');
const startButton = $('#start');
const statusEl = $('#status');

async function boot() {
  if (started || booting) return;
  booting = true;
  startButton.disabled = true;
  startButton.textContent = 'ЗАГРУЗКА…';

  try {
    module = await createReSID({
      locateFile: (path) => (path.endsWith('.wasm') ? `${path}?v=120` : path),
    });
    ctx = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: 48000,
      latencyHint: 'interactive',
    });
    if (ctx.state !== 'running') await ctx.resume();

    module._sid_init(Math.round(ctx.sampleRate), state[P_MODEL], state[P_POLYPHONY]);
    applyAllParams();

    const processor = ctx.createScriptProcessor(512, 0, 1);
    const scratch = new Float32Array(512);

    processor.onaudioprocess = (e) => {
      const frames = e.outputBuffer.length;
      const ptr = module._sid_render(frames);
      if (!ptr) {
        e.outputBuffer.getChannelData(0).fill(0);
        return;
      }
      const heap = module.HEAP16;
      const start = ptr >> 1;
      const out = e.outputBuffer.getChannelData(0);
      const n = Math.min(frames, scratch.length);
      for (let i = 0; i < n; i++) out[i] = heap[start + i] / 32768;
    };

    const gain = ctx.createGain();
    gain.gain.value = 0.7;
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.75;

    processor.connect(gain);
    gain.connect(analyser);
    analyser.connect(ctx.destination);

    started = true;
    overlay.classList.add('hidden');
    statusEl.textContent = 'звук включён';
    startButton.textContent = 'ЗВУК ВКЛЮЧЁН';
    initMidi();
    requestAnimationFrame(loop);
  } catch (err) {
    console.error(err);
    statusEl.textContent = `ошибка: ${err.message || err}`;
    startButton.disabled = false;
    startButton.textContent = 'ПОПРОБОВАТЬ ЕЩЁ';
  } finally {
    booting = false;
  }
}

startButton.addEventListener('click', boot);

/* ------------------------------------------------------------------ */
/*  Scope + voice readout                                             */
/* ------------------------------------------------------------------ */
const scope = $('#scope');
const scopeCtx = scope.getContext('2d');
const scopeData = new Uint8Array(2048);

const voicesEl = $('#voices');
const voiceSlots = [];
for (let i = 0; i < MAX_VOICES; i++) {
  const node = el('span', 'voice', `V${i + 1} —`);
  node.id = `voice-${i}`;
  voicesEl.appendChild(node);
  voiceSlots.push(node);
}

let lastVoices = Array(MAX_VOICES).fill(-2);
let scopeW = 0, scopeH = 0;

function resizeScope() {
  const dpr = window.devicePixelRatio || 1;
  const rect = scope.getBoundingClientRect();
  scopeW = Math.max(1, Math.round(rect.width * dpr));
  scopeH = Math.max(1, Math.round(rect.height * dpr));
  if (scope.width !== scopeW || scope.height !== scopeH) {
    scope.width = scopeW;
    scope.height = scopeH;
  }
}
window.addEventListener('resize', resizeScope);

function updateVoiceSlots() {
  const count = Number(state[P_POLYPHONY]) || 6;
  voiceSlots.forEach((node, i) => {
    node.style.display = i < count ? '' : 'none';
  });
  lastVoices.fill(-2);
}
updateVoiceSlots();

function updateVoices() {
  if (!module) return;
  const names = new Array(MAX_VOICES);
  for (let v = 0; v < MAX_VOICES; v++) {
    names[v] = module._sid_voice_note(v);
  }
  let changed = false;
  for (let v = 0; v < MAX_VOICES; v++) {
    if (names[v] !== lastVoices[v]) { changed = true; break; }
  }
  if (!changed) return;
  lastVoices = names;
  names.forEach((note, v) => {
    const node = voiceSlots[v];
    if (!node) return;
    if (note >= 0) {
      node.textContent = `V${v + 1} ${noteName(note)}`;
      node.classList.add('on');
    } else {
      node.textContent = `V${v + 1} —`;
      node.classList.remove('on');
    }
  });
}

function drawScope() {
  resizeScope();
  scopeCtx.clearRect(0, 0, scopeW, scopeH);

  if (analyser) {
    analyser.getByteTimeDomainData(scopeData);
    scopeCtx.beginPath();
    scopeCtx.lineWidth = Math.max(1.2, scopeH / 100);
    scopeCtx.strokeStyle = '#5fe3a1';
    scopeCtx.shadowColor = 'rgba(95,227,161,.75)';
    scopeCtx.shadowBlur = 12;
    const len = scopeData.length;
    for (let i = 0; i < len; i++) {
      const x = (i / (len - 1)) * scopeW;
      const y = (scopeData[i] / 255) * scopeH;
      if (i === 0) scopeCtx.moveTo(x, y);
      else scopeCtx.lineTo(x, y);
    }
    scopeCtx.stroke();
    scopeCtx.shadowBlur = 0;
  } else {
    scopeCtx.beginPath();
    scopeCtx.strokeStyle = 'rgba(95,227,161,.25)';
    scopeCtx.lineWidth = 1;
    scopeCtx.moveTo(0, scopeH / 2);
    scopeCtx.lineTo(scopeW, scopeH / 2);
    scopeCtx.stroke();
  }
}

function loop() {
  drawScope();
  updateVoices();
  requestAnimationFrame(loop);
}

/* Debug hook used by the headless smoke test. */
window.__resid = {
  get module() { return module; },
  get ctx() { return ctx; },
  get analyser() { return analyser; },
  get state() { return state; },
  get mappings() { return mappings; },
  midi(data) { handleMidi({ data }); },
};

/* draw an idle line before audio starts */
requestAnimationFrame(() => {
  resizeScope();
  drawScope();
});
