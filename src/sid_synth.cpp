// reSID Web Synth — a small polyphonic synth engine on top of reSID.
// This file is compiled to WebAssembly with Emscripten.
//
// Each SID chip has 3 independent voices sharing one filter. For more
// polyphony we run up to 4 SID instances and mix their outputs. Voice
// allocation and stealing happen across all chips.

#include "sid.h"

#include <cmath>
#include <cstdint>
#include <cstring>

using namespace reSID;

namespace {

constexpr double PAL_CLOCK = 985248.0;   // PAL C64
constexpr int MAX_FRAMES = 4096;
constexpr int LFO_CHUNK = 64;            // samples between PWM updates
constexpr int MAX_SIDS = 4;
constexpr int MAX_VOICES = MAX_SIDS * 3;

enum Param {
  P_WAVEFORM = 0,
  P_PW,
  P_ATTACK,
  P_DECAY,
  P_SUSTAIN,
  P_RELEASE,
  P_CUTOFF,
  P_RESONANCE,
  P_VOLUME,
  P_FILTER_MODE,   // 0 LP, 1 BP, 2 HP, 3 off
  P_MODEL,         // 0 = 6581, 1 = 8580
  P_PWM_RATE,
  P_PWM_DEPTH,
  P_QUALITY,       // 0 fast, 1 interpolate, 2 resample
  P_MOD_WHEEL,
  P_POLYPHONY,     // 3, 6, 9 or 12 voices
  P_COMBO_FIX      // 6581 combined waves: 1 = use 8580 wave tables
};

struct SynthVoice {
  int note = -1;       // MIDI note, -1 when free
  int velocity = 100;
  int age = 0;
  bool held = false;
};

struct Params {
  int waveform = 0x40;   // pulse
  double pw = 0.5;       // 0..1
  int attack = 0;
  int decay = 8;
  int sustain = 12;
  int release = 6;
  int cutoff = 800;      // 0..2047
  int resonance = 8;     // 0..15
  int volume = 15;       // 0..15
  int filter_mode = 0;   // LP
  int model = 0;         // 6581
  double pwm_rate = 0.4; // Hz
  double pwm_depth = 0.25;
  int quality = 2;       // resample
  double mod_wheel = 0.0;
  int polyphony = 6;
  bool combo_fix = true;
};

// Give the wrapper access to the waveform generator so that combined
// waveforms on the 6581 can optionally use the cleaner 8580 tables while
// keeping the 6581 filter and envelope.
class SynthSID : public SID {
public:
  void set_wave_model(chip_model model)
  {
    for (int i = 0; i < 3; i++)
      voice[i].wave.set_chip_model(model);
  }
};

SynthSID sids[MAX_SIDS];
Params params;
SynthVoice voices[MAX_VOICES];
short outbuf[MAX_FRAMES];
short tmpbuf[MAX_FRAMES];
int mixbuf[MAX_FRAMES];
double sample_rate = 48000.0;
double pwm_phase = 0.0;
double current_bend = 0.0;
double mix_gain = 1.0;
int chip_count = 2;
int age_counter = 0;

void update_pwm();

inline int clamp_int(int v, int lo, int hi)
{
  return v < lo ? lo : (v > hi ? hi : v);
}

inline double clamp_double(double v, double lo, double hi)
{
  return v < lo ? lo : (v > hi ? hi : v);
}

inline SID& voice_chip(int v)
{
  return sids[v / 3];
}

inline int voice_reg(int v)
{
  return (v % 3) * 7;
}

void write_frequency(int v, double note)
{
  SID& chip = voice_chip(v);
  int reg = voice_reg(v);
  double f = 440.0 * std::pow(2.0, (note + current_bend - 69.0) / 12.0);
  uint32_t fr = (uint32_t)std::llround(f * 16777216.0 / PAL_CLOCK);
  if (fr > 0xffff) fr = 0xffff;
  chip.write(reg + 0, fr & 0xff);
  chip.write(reg + 1, (fr >> 8) & 0xff);
}

void write_control(int v)
{
  int gate = voices[v].held ? 0x01 : 0x00;
  voice_chip(v).write(voice_reg(v) + 4, gate | (params.waveform & 0xf0));
}

void write_pulse_width(int v, double pw)
{
  int p = clamp_int((int)std::llround(pw * 4095.0), 0x20, 0xfe0);
  SID& chip = voice_chip(v);
  int reg = voice_reg(v);
  chip.write(reg + 2, p & 0xff);
  chip.write(reg + 3, (p >> 8) & 0x0f);
}

void write_envelope(int v)
{
  // Velocity has no direct equivalent on the SID; scale the sustain level
  // so that softer notes decay to a lower level.
  int vel = voices[v].velocity;
  int sus = clamp_int((int)std::lround(params.sustain * (0.40 + 0.60 * vel / 127.0)), 0, 15);
  SID& chip = voice_chip(v);
  int reg = voice_reg(v);
  chip.write(reg + 5, (params.attack << 4) | params.decay);
  chip.write(reg + 6, (sus << 4) | params.release);
}

void apply_filter()
{
  int cutoff = clamp_int(params.cutoff + (int)(params.mod_wheel * 700.0), 0, 2047);
  int mode = 0;
  if (params.filter_mode == 0) mode = 0x10;      // low pass
  else if (params.filter_mode == 1) mode = 0x20; // band pass
  else if (params.filter_mode == 2) mode = 0x40; // high pass

  for (int c = 0; c < chip_count; c++) {
    SID& chip = sids[c];
    chip.enable_filter(params.filter_mode != 3);
    chip.write(0x15, cutoff & 0x07);
    chip.write(0x16, (cutoff >> 3) & 0xff);
    chip.write(0x17, (params.resonance << 4) | 0x07); // route all 3 voices
    chip.write(0x18, mode | (params.volume & 0x0f));
  }
}

void apply_quality()
{
  sampling_method m = SAMPLE_RESAMPLE;
  if (params.quality == 0) m = SAMPLE_FAST;
  else if (params.quality == 1) m = SAMPLE_INTERPOLATE;
  for (int c = 0; c < MAX_SIDS; c++)
    sids[c].set_sampling_parameters(PAL_CLOCK, m, sample_rate);
}

void apply_wave_model()
{
  int idx = (params.waveform >> 4) & 0x07;
  bool combined = idx == 3 || idx == 5 || idx == 6 || idx == 7;
  chip_model model = params.model ? MOS8580 : MOS6581;
  if (params.model == MOS6581 && params.combo_fix && combined)
    model = MOS8580; // clean combined waves, 6581 filter/envelope retained
  for (int c = 0; c < MAX_SIDS; c++)
    sids[c].set_wave_model(model);
}

void apply_all()
{
  apply_quality();
  apply_filter();
  apply_wave_model();
  update_pwm();
  for (int v = 0; v < chip_count * 3; v++) {
    write_control(v);
    write_envelope(v);
    if (voices[v].note >= 0)
      write_frequency(v, voices[v].note);
  }
  mix_gain = 1.0 / std::sqrt((double)chip_count);
}

void update_pwm()
{
  pwm_phase += 2.0 * M_PI * params.pwm_rate * LFO_CHUNK / sample_rate;
  if (pwm_phase > 2.0 * M_PI) pwm_phase -= 2.0 * M_PI;
  double pw = params.pw + params.pwm_depth * std::sin(pwm_phase);
  pw = clamp_double(pw, 0.02, 0.98);
  for (int v = 0; v < chip_count * 3; v++)
    write_pulse_width(v, pw);
}

void clock_chips(cycle_count cycles)
{
  for (int c = 0; c < chip_count; c++)
    sids[c].clock(cycles);
}

int alloc_voice(int note)
{
  int active = chip_count * 3;
  // Retrigger a voice that is already playing this note.
  for (int v = 0; v < active; v++) {
    if (voices[v].note == note && voices[v].held)
      return v;
  }
  for (int v = 0; v < active; v++) {
    if (voices[v].note < 0)
      return v;
  }
  // All voices busy: steal the oldest.
  int oldest = 0;
  for (int v = 1; v < active; v++) {
    if (voices[v].age < voices[oldest].age)
      oldest = v;
  }
  return oldest;
}

void set_polyphony(int count)
{
  int chips = clamp_int((count + 2) / 3, 1, MAX_SIDS);
  if (chips == chip_count)
    return;

  chip_count = chips;
  params.polyphony = chips * 3;
  age_counter = 0;
  for (int v = 0; v < MAX_VOICES; v++)
    voices[v] = SynthVoice();
  for (int c = 0; c < MAX_SIDS; c++)
    sids[c].reset();
  apply_all();
}

} // namespace

extern "C" {

void sid_init(int rate, int model, int polyphony)
{
  sample_rate = rate > 0 ? rate : 48000;
  params.model = model ? 1 : 0;
  chip_count = clamp_int((polyphony + 2) / 3, 1, MAX_SIDS);
  params.polyphony = chip_count * 3;
  pwm_phase = 0.0;
  current_bend = 0.0;
  age_counter = 0;

  for (int v = 0; v < MAX_VOICES; v++)
    voices[v] = SynthVoice();

  for (int c = 0; c < MAX_SIDS; c++) {
    sids[c].set_chip_model(params.model ? MOS8580 : MOS6581);
    sids[c].enable_filter(true);
  }
  apply_quality();
  for (int c = 0; c < MAX_SIDS; c++)
    sids[c].reset();
  apply_all();
}

void sid_note_on(int note, int velocity)
{
  int v = alloc_voice(note);
  voices[v].note = note;
  voices[v].velocity = clamp_int(velocity, 1, 127);
  voices[v].held = false;
  voices[v].age = ++age_counter;

  // Gate off and clock a few SID cycles so the envelope can restart.
  write_control(v);
  clock_chips(3);

  write_frequency(v, note);
  write_pulse_width(v, params.pw);
  write_envelope(v);
  voices[v].held = true;
  write_control(v);
}

void sid_note_off(int note)
{
  for (int v = 0; v < chip_count * 3; v++) {
    if (voices[v].note == note) {
      voices[v].held = false;
      write_control(v);
      voices[v].note = -1;
    }
  }
}

void sid_all_notes_off()
{
  for (int v = 0; v < MAX_VOICES; v++) {
    voices[v].held = false;
    voices[v].note = -1;
    if (v < chip_count * 3)
      write_control(v);
  }
}

// The browser sends the absolute bend amount in semitones.
void sid_pitch_bend(double semitones)
{
  current_bend = semitones;
  for (int v = 0; v < chip_count * 3; v++) {
    if (voices[v].note >= 0)
      write_frequency(v, voices[v].note);
  }
}

void sid_set_param(int id, double value)
{
  switch (id) {
  case P_WAVEFORM:
    params.waveform = (int)value & 0xf0;
    apply_wave_model();
    for (int v = 0; v < chip_count * 3; v++)
      write_control(v);
    break;
  case P_PW:
    params.pw = clamp_double(value, 0.02, 0.98);
    update_pwm();
    break;
  case P_ATTACK:
    params.attack = clamp_int((int)value, 0, 15);
    for (int v = 0; v < chip_count * 3; v++)
      write_envelope(v);
    break;
  case P_DECAY:
    params.decay = clamp_int((int)value, 0, 15);
    for (int v = 0; v < chip_count * 3; v++)
      write_envelope(v);
    break;
  case P_SUSTAIN:
    params.sustain = clamp_int((int)value, 0, 15);
    for (int v = 0; v < chip_count * 3; v++)
      write_envelope(v);
    break;
  case P_RELEASE:
    params.release = clamp_int((int)value, 0, 15);
    for (int v = 0; v < chip_count * 3; v++)
      write_envelope(v);
    break;
  case P_CUTOFF:
    params.cutoff = clamp_int((int)value, 0, 2047);
    apply_filter();
    break;
  case P_RESONANCE:
    params.resonance = clamp_int((int)value, 0, 15);
    apply_filter();
    break;
  case P_VOLUME:
    params.volume = clamp_int((int)value, 0, 15);
    apply_filter();
    break;
  case P_FILTER_MODE:
    params.filter_mode = clamp_int((int)value, 0, 3);
    apply_filter();
    break;
  case P_MODEL: {
    int model = value ? 1 : 0;
    if (model != params.model) {
      sid_all_notes_off();
      params.model = model;
      for (int c = 0; c < MAX_SIDS; c++) {
        sids[c].set_chip_model(model ? MOS8580 : MOS6581);
        sids[c].reset();
      }
      apply_all();
    }
    break;
  }
  case P_PWM_RATE:
    params.pwm_rate = clamp_double(value, 0.0, 20.0);
    break;
  case P_PWM_DEPTH:
    params.pwm_depth = clamp_double(value, 0.0, 0.48);
    break;
  case P_QUALITY:
    params.quality = clamp_int((int)value, 0, 2);
    apply_quality();
    break;
  case P_MOD_WHEEL:
    params.mod_wheel = clamp_double(value, 0.0, 1.0);
    apply_filter();
    break;
  case P_POLYPHONY:
    set_polyphony(clamp_int((int)value, 3, MAX_VOICES));
    break;
  case P_COMBO_FIX:
    params.combo_fix = value >= 0.5;
    apply_wave_model();
    break;
  default:
    break;
  }
}

short* sid_render(int frames)
{
  if (frames <= 0) return outbuf;
  if (frames > MAX_FRAMES) frames = MAX_FRAMES;

  int done = 0;
  while (done < frames) {
    int chunk = frames - done;
    if (chunk > LFO_CHUNK) chunk = LFO_CHUNK;
    update_pwm();

    for (int i = 0; i < chunk; i++)
      mixbuf[done + i] = 0;

    cycle_count budget = (cycle_count)(chunk * PAL_CLOCK / sample_rate) + 4;
    for (int c = 0; c < chip_count; c++) {
      cycle_count delta = budget;
      int got = sids[c].clock(delta, tmpbuf, chunk);
      for (int i = 0; i < got && i < chunk; i++) {
        int sum = mixbuf[done + i] + tmpbuf[i];
        mixbuf[done + i] = sum > 32767 ? 32767 : (sum < -32768 ? -32768 : sum);
      }
    }
    done += chunk;
  }

  for (int i = 0; i < frames; i++) {
    double v = mixbuf[i] * mix_gain;
    if (v > 32767.0) v = 32767.0;
    else if (v < -32768.0) v = -32768.0;
    outbuf[i] = (short)std::lrint(v);
  }
  return outbuf;
}

int sid_voice_note(int v)
{
  if (v < 0 || v >= MAX_VOICES) return -1;
  if (v >= chip_count * 3) return -1;
  return voices[v].held ? voices[v].note : -1;
}

int sid_voice_count()
{
  return chip_count * 3;
}

int sid_version()
{
  return 120;
}

} // extern "C"
