// Standard MIDI File parsing/writing and a small chord/melody generator.
// Pure functions, no DOM dependencies.

export const PPQ = 480;
export const STEP_TICKS = PPQ / 4; // one 16th note
export const MAX_STEPS = 64;        // 4 bars of 4/4

/* ------------------------------------------------------------------ */
/*  Byte helpers                                                      */
/* ------------------------------------------------------------------ */
function readVarLen(view, pos) {
  let value = 0;
  let bytes = 0;
  while (pos < view.byteLength) {
    const b = view.getUint8(pos++);
    value = (value << 7) | (b & 0x7f);
    bytes++;
    if (!(b & 0x80)) return { value, pos };
    if (bytes > 4) throw new Error('Invalid MIDI variable-length value');
  }
  throw new Error('Unexpected end of MIDI data');
}

function writeVarLen(value) {
  const bytes = [value & 0x7f];
  value >>= 7;
  while (value) {
    bytes.unshift((value & 0x7f) | 0x80);
    value >>= 7;
  }
  return bytes;
}

function ascii(view, pos, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(pos + i));
  return s;
}

/* ------------------------------------------------------------------ */
/*  MIDI file parser                                                  */
/* ------------------------------------------------------------------ */
export function parseMidiFile(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 14 || ascii(view, 0, 4) !== 'MThd') {
    throw new Error('Not a Standard MIDI File');
  }

  const headerLen = view.getUint32(4);
  const format = view.getUint16(8);
  const trackCount = view.getUint16(10);
  const division = view.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE timing is not supported');
  if (!division) throw new Error('Invalid MIDI division');

  const stepTicks = division / 4;
  let pos = 8 + headerLen;
  let bpm = 120;
  let tempoSeen = false;
  let trackName = '';
  const raw = [];

  for (let t = 0; t < trackCount && pos + 8 <= bytes.byteLength; t++) {
    if (ascii(view, pos, 4) !== 'MTrk') break;
    const len = view.getUint32(pos + 4);
    const end = Math.min(pos + 8 + len, bytes.byteLength);
    pos += 8;

    let tick = 0;
    let running = 0;
    const active = new Map(); // "channel:note" -> array of {tick, vel}

    while (pos < end) {
      const delta = readVarLen(view, pos);
      tick += delta.value;
      pos = delta.pos;
      if (pos >= end) break;

      let status = view.getUint8(pos);
      if (status & 0x80) {
        pos++;
        if (status < 0xf0) running = status;
      } else {
        status = running;
        if (!status) throw new Error('MIDI running status without status byte');
      }

      if (status === 0xff) {
        if (pos >= end) break;
        const type = view.getUint8(pos++);
        const metaLen = readVarLen(view, pos);
        pos = metaLen.pos;
        const dataStart = pos;
        if (type === 0x51 && metaLen.value === 3) {
          const tempo = (view.getUint8(dataStart) << 16)
            | (view.getUint8(dataStart + 1) << 8)
            | view.getUint8(dataStart + 2);
          if (!tempoSeen && tempo > 0 && tempo < 0xffffff) {
            bpm = 60000000 / tempo;
            tempoSeen = true;
          }
        } else if (type === 0x03 && !trackName) {
          let s = '';
          for (let i = 0; i < metaLen.value; i++) s += String.fromCharCode(view.getUint8(dataStart + i));
          trackName = s;
        }
        pos += metaLen.value;
      } else if (status === 0xf0 || status === 0xf7) {
        const sysexLen = readVarLen(view, pos);
        pos = sysexLen.pos + sysexLen.value;
        running = 0;
      } else {
        const command = status & 0xf0;
        const channel = status & 0x0f;
        if (command === 0x90 || command === 0x80) {
          if (pos + 1 >= end) break;
          const note = view.getUint8(pos++);
          const velocity = view.getUint8(pos++);
          const on = command === 0x90 && velocity > 0;
          const key = `${channel}:${note}`;
          if (on) {
            if (channel === 9) continue; // ignore GM drums
            if (!active.has(key)) active.set(key, []);
            active.get(key).push({ tick, vel: velocity });
          } else {
            const stack = active.get(key);
            if (stack && stack.length) {
              const start = stack.shift();
              raw.push({
                startTick: start.tick,
                endTick: tick,
                pitch: note,
                velocity: start.vel,
                channel,
              });
            }
          }
        } else if (command === 0xc0 || command === 0xd0) {
          pos += 1;
        } else if (command === 0xa0 || command === 0xb0 || command === 0xe0) {
          pos += 2;
        } else {
          // System common; skip a reasonable amount
          pos += 2;
        }
      }
    }

    // Close hanging notes at the track end.
    for (const [key, stack] of active) {
      const [channel, note] = key.split(':').map(Number);
      for (const start of stack) {
        raw.push({
          startTick: start.tick,
          endTick: tick,
          pitch: note,
          velocity: start.vel,
          channel,
        });
      }
    }
    // pos should point at the next chunk (or end).
    pos = Math.min(pos, bytes.byteLength);
  }

  const notes = [];
  let maxEnd = 0;
  let truncated = false;

  // Convert raw note pairs to 16th-note steps.
  for (const n of raw) {
    let startStep = Math.round(n.startTick / stepTicks);
    let endStep = Math.round(n.endTick / stepTicks);
    if (endStep <= startStep) endStep = startStep + 1;
    if (startStep >= MAX_STEPS) {
      truncated = true;
      continue;
    }
    if (startStep < 0) startStep = 0;
    if (endStep > MAX_STEPS) {
      endStep = MAX_STEPS;
      truncated = true;
    }
    const length = Math.max(1, endStep - startStep);
    notes.push({
      step: startStep,
      pitch: n.pitch,
      length,
      velocity: Math.max(1, Math.min(127, n.velocity)),
    });
    maxEnd = Math.max(maxEnd, endStep);
  }

  let lengthSteps = Math.ceil(Math.max(maxEnd, 1) / 16) * 16;
  lengthSteps = Math.max(16, Math.min(MAX_STEPS, lengthSteps));

  notes.sort((a, b) => a.step - b.step || a.pitch - b.pitch);

  return {
    bpm: Math.round(bpm),
    notes,
    lengthSteps,
    truncated: truncated,
    name: trackName,
    format,
    division,
  };
}

/* ------------------------------------------------------------------ */
/*  MIDI file writer                                                  */
/* ------------------------------------------------------------------ */
function metaEvent(type, data) {
  return [0xff, type, ...writeVarLen(data.length), ...data];
}

function textBytes(s) {
  const out = [];
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return out;
}

export function writeMidiFile({ bpm = 120, notes = [], lengthSteps = 16, name = '' }) {
  const events = [];
  const tempo = Math.max(1, Math.min(0xffffff, Math.round(60000000 / Math.max(20, bpm))));
  events.push({ tick: 0, order: 0, bytes: metaEvent(0x51, [(tempo >> 16) & 0xff, (tempo >> 8) & 0xff, tempo & 0xff]) });
  events.push({ tick: 0, order: 1, bytes: metaEvent(0x58, [4, 2, 24, 8]) });
  if (name) events.push({ tick: 0, order: 2, bytes: metaEvent(0x03, textBytes(name)) });

  const maxStep = Math.max(1, Math.min(MAX_STEPS, lengthSteps));
  for (const n of notes) {
    if (n.pitch < 0 || n.pitch > 127) continue;
    const step = Math.max(0, Math.min(maxStep - 1, Math.round(n.step)));
    const length = Math.max(1, Math.min(maxStep - step, Math.round(n.length || 1)));
    const onTick = step * STEP_TICKS;
    const offTick = (step + length) * STEP_TICKS;
    const vel = Math.max(1, Math.min(127, Math.round(n.velocity ?? 100)));
    events.push({ tick: onTick, order: 4, bytes: [0x90, n.pitch, vel] });
    events.push({ tick: offTick, order: 3, bytes: [0x80, n.pitch, 0] });
  }
  events.push({ tick: maxStep * STEP_TICKS, order: 9, bytes: metaEvent(0x2f, []) });

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const track = [];
  let lastTick = 0;
  for (const ev of events) {
    const delta = ev.tick - lastTick;
    if (delta < 0) continue;
    track.push(...writeVarLen(delta), ...ev.bytes);
    lastTick = ev.tick;
  }

  const header = [
    0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
    0x00, 0x00, 0x00, 0x01, 0x01, 0xe0,
  ];
  const trackHeader = [
    0x4d, 0x54, 0x72, 0x6b,
    (track.length >>> 24) & 0xff,
    (track.length >>> 16) & 0xff,
    (track.length >>> 8) & 0xff,
    track.length & 0xff,
  ];
  return new Uint8Array([...header, ...trackHeader, ...track]);
}

/* ------------------------------------------------------------------ */
/*  Generator                                                         */
/* ------------------------------------------------------------------ */
export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
};

export const PROGRESSIONS = {
  major: [
    { label: 'I–V–vi–IV', degrees: [0, 4, 5, 3] },
    { label: 'I–IV–V–I', degrees: [0, 3, 4, 0] },
    { label: 'vi–IV–I–V', degrees: [5, 3, 0, 4] },
    { label: 'I–vi–IV–V', degrees: [0, 5, 3, 4] },
  ],
  minor: [
    { label: 'i–VI–III–VII', degrees: [0, 5, 2, 6] },
    { label: 'i–iv–VII–III', degrees: [0, 3, 6, 2] },
    { label: 'i–VII–VI–VII', degrees: [0, 6, 5, 6] },
    { label: 'i–iv–v–i', degrees: [0, 3, 4, 0] },
  ],
};

export const GENERATOR_PATTERNS = [
  { value: 'chords', label: 'Chords' },
  { value: 'arpUp', label: 'Arp Up' },
  { value: 'bassChords', label: 'Bass + Chords' },
  { value: 'melodyChords', label: 'Melody + Chords' },
  { value: 'octaveBass', label: 'Octave Bass' },
];

export function progressionFamily(scale) {
  return scale === 'major' || scale === 'mixolydian' ? 'major' : 'minor';
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function degreePitch(degree, rootMidi, scale) {
  const n = scale.length;
  const wrapped = ((degree % n) + n) % n;
  const octave = Math.floor(degree / n);
  return rootMidi + scale[wrapped] + octave * 12;
}

export function generateClip({
  key = 0,
  scale = 'minor',
  progressionIndex = 0,
  pattern = 'melodyChords',
  bars = 4,
  seed = 1,
  bpm = 120,
} = {}) {
  const scaleIntervals = SCALES[scale] || SCALES.minor;
  const family = progressionFamily(scale);
  const progression = PROGRESSIONS[family][progressionIndex % PROGRESSIONS[family].length];
  const rootMidi = 60 + (Number(key) || 0);       // C4 + key
  const bassRoot = 36 + (Number(key) || 0);        // C2 + key
  const lengthSteps = Math.max(16, Math.min(64, Math.round(bars) * 16));
  const rng = mulberry32(Math.floor(seed) || 1);
  const notes = [];
  const seen = new Map();

  function addNote(step, pitch, length, velocity = 100) {
    if (step < 0 || step >= lengthSteps) return;
    pitch = Math.max(0, Math.min(127, Math.round(pitch)));
    // Keep generated notes inside the sequencer's C2-C6 display range.
    while (pitch > 84) pitch -= 12;
    while (pitch < 36) pitch += 12;
    const maxLen = lengthSteps - step;
    length = Math.max(1, Math.min(maxLen, Math.round(length)));
    velocity = Math.max(1, Math.min(127, Math.round(velocity)));
    const k = `${pitch}:${step}`;
    const prev = seen.get(k);
    if (prev) {
      if (length > prev.length) prev.length = length;
      if (velocity > prev.velocity) prev.velocity = velocity;
      return;
    }
    const note = { step, pitch, length, velocity };
    seen.set(k, note);
    notes.push(note);
  }

  function chord(degree) {
    return [
      degreePitch(degree, rootMidi, scaleIntervals),
      degreePitch(degree + 2, rootMidi, scaleIntervals),
      degreePitch(degree + 4, rootMidi, scaleIntervals),
    ];
  }

  function melodyPitch(degree, offset = 0) {
    let p = degreePitch(degree + offset, rootMidi + 12, scaleIntervals);
    while (p > 84) p -= 12;
    while (p < 60) p += 12;
    return p;
  }

  const barCount = Math.ceil(lengthSteps / 16);
  for (let bar = 0; bar < barCount; bar++) {
    const degree = progression.degrees[bar % progression.degrees.length];
    const tones = chord(degree);
    const barStep = bar * 16;
    const bass = degreePitch(degree, bassRoot, scaleIntervals);

    if (pattern === 'chords') {
      for (const p of tones) addNote(barStep, p, 16, 92);
      addNote(barStep, bass, 16, 100);
    } else if (pattern === 'arpUp') {
      const pool = [...tones, ...tones.map((p) => p + 12)];
      for (let i = 0; i < 16; i++) {
        addNote(barStep + i, pool[i % pool.length], 1, i % 4 === 0 ? 112 : 92);
      }
      addNote(barStep, bass, 16, 100);
    } else if (pattern === 'bassChords') {
      for (const p of tones) addNote(barStep, p, 16, 88);
      for (let i = 0; i < 4; i++) {
        addNote(barStep + i * 4, bass + (i === 2 ? 12 : 0), 4, i === 0 ? 112 : 98);
      }
    } else if (pattern === 'octaveBass') {
      for (let i = 0; i < 8; i++) {
        addNote(barStep + i * 2, bass + (i % 2 ? 12 : 0), 2, i % 2 ? 92 : 112);
      }
      for (const p of tones) addNote(barStep, p, 16, 78);
    } else if (pattern === 'melodyChords') {
      for (const p of tones) addNote(barStep, p, 16, 76);
      const rhythm = [0, 2, 4, 6, 8, 10, 12, 14];
      for (let i = 0; i < rhythm.length; i++) {
        const useChordTone = rng() < 0.45;
        const offset = useChordTone
          ? [0, 2, 4][Math.floor(rng() * 3)]
          : Math.floor(rng() * 7);
        const octave = rng() < 0.25 ? 1 : 0;
        let p = melodyPitch(degree, offset) + octave * 12;
        while (p > 84) p -= 12;
        addNote(barStep + rhythm[i], p, 2, 88 + (i % 4 === 0 ? 18 : 0));
      }
      addNote(barStep, bass, 16, 96);
    }
  }

  notes.sort((a, b) => a.step - b.step || a.pitch - b.pitch);
  return {
    bpm,
    notes,
    lengthSteps,
    name: `${progression.label} ${pattern}`,
  };
}
