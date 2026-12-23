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
  double passband = -1;  // resampling FIR passband Hz; -1 = reSID default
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
int raw_mode = 0; // 1 = raw register bus in use; wrapper must not rewrite regs
int g_render_samples = 0; // samples written by the last sid_render_cycles()
double g_filter_bias_mV = 0.0; // last value passed to sid_set_filter_bias()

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
    sids[c].set_sampling_parameters(PAL_CLOCK, m, sample_rate, params.passband);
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
  if (raw_mode) return; // PSID/tracker raw-bus mode: never touch registers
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
    // Raw-bus mode bypasses the wrapper's chip pooling, so the caller owns
    // the output level: no 1/sqrt(chips) normalization (a single raw chip
    // would otherwise be attenuated by the pooled-synth mix gain).
    double v = mixbuf[i] * (raw_mode ? 1.0 : mix_gain);
    if (v > 32767.0) v = 32767.0;
    else if (v < -32768.0) v = -32768.0;
    outbuf[i] = (short)std::lrint(v);
  }
  return outbuf;
}

// Cycle-exact render (STRIKE HUNTER music research, SH-024 PSID pilot).
//
// sid_render() derives the chip's cycle budget from a sample count with a
// small per-chunk slack, which couples "advance the chip" to "emit samples"
// and forbids advancing by an arbitrary number of cycles. A cycle-accurate
// PSID player (the VICE model) instead needs to interleave register writes
// with chip clocking at true execution cycles: advance N cycles, apply the
// write that happened at cycle N, advance again, and so on.
//
// sid_render_cycles() advances every chip by EXACTLY `cycles` chip cycles and
// resamples the result into outbuf, returning the pointer. The number of
// samples actually written is read back with sid_render_count(). Because the
// resampler carries its fractional sample offset across calls (see
// clock_resample), many small advances lose no audio: a segment shorter than
// one sample advances the chip (envelopes, oscillators, write pipeline) and
// emits 0 samples; the audio surfaces once ~cycles_per_sample accumulate.
// Total emitted samples over a run track total cycles exactly -> no drift.
short* sid_render_cycles(int cycles)
{
  if (cycles < 0)
    cycles = 0;
  int maxn = (int)((double)cycles * sample_rate / PAL_CLOCK) + 2;
  if (maxn > MAX_FRAMES)
    maxn = MAX_FRAMES;
  for (int i = 0; i < maxn; i++)
    mixbuf[i] = 0;
  int total = 0;
  if (cycles > 0) {
    for (int c = 0; c < chip_count; c++) {
      cycle_count delta = cycles;
      // interleave defaults to 1 (mono: contiguous samples buf[0..n-1]).
      // Passing 0 here would make clock_resample write every sample to buf[0].
      int got = sids[c].clock(delta, tmpbuf, maxn);
      for (int i = 0; i < got && i < maxn; i++) {
        int sum = mixbuf[i] + tmpbuf[i];
        mixbuf[i] = sum > 32767 ? 32767 : (sum < -32768 ? -32768 : sum);
      }
      if (got > total)
        total = got;
    }
  }
  g_render_samples = total;
  for (int i = 0; i < total; i++) {
    // Raw-bus mode bypasses the wrapper's chip pooling, so the caller owns
    // the output level: no 1/sqrt(chips) normalization (a single raw chip
    // would otherwise be attenuated by the pooled-synth mix gain).
    double v = mixbuf[i] * (raw_mode ? 1.0 : mix_gain);
    if (v > 32767.0)
      v = 32767.0;
    else if (v < -32768.0)
      v = -32768.0;
    outbuf[i] = (short)std::lrint(v);
  }
  return outbuf;
}

// Sample count written by the most recent sid_render_cycles() call.
int sid_render_count()
{
  return g_render_samples;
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

// --- Raw bus access (STRIKE HUNTER music research, SH-024) ---------------
// Expose the real SID register bus so tracker / PSID players can drive any
// register of any chip and read OSC3/ENV3 back. The friendly param API above
// stays untouched; do not mix raw writes with note_on() voice management in
// the same session (the wrapper's voice bookkeeping does not see raw writes).

void sid_write(int chip, int offset, int value)
{
  if (chip < 0 || chip >= chip_count) return;
  sids[chip].write((reg8)(offset & 0x1f), (reg8)(value & 0xff));
}

int sid_read(int chip, int offset)
{
  if (chip < 0 || chip >= chip_count) return 0;
  return sids[chip].read((reg8)(offset & 0x1f));
}

void sid_set_model(int chip, int model)
{
  if (chip < 0 || chip >= chip_count) return;
  chip_model m = model ? MOS8580 : MOS6581;
  sids[chip].set_chip_model(m);
  sids[chip].set_wave_model(m);
  // The bias is scaled per chip model (vo_N16), so re-apply it after a model
  // switch to keep the filter operating point where the user put it.
  sids[chip].adjust_filter_bias(g_filter_bias_mV / 1000.0);
}

// Filter DAC bias (reSID adjust_filter_bias), in millivolts, applied to every
// chip. Models an offset in the SID's cutoff-frequency DAC path. reSID's own
// default (never calling adjust_filter_bias) is 0 mV; VICE/vsid initialize
// with 500 mV for the 6581. Exposed so an A/B rig can match the reference
// emulator's filter operating point; synth mode keeps the 0 mV default.
void sid_set_filter_bias(double mV)
{
  g_filter_bias_mV = mV;
  for (int c = 0; c < MAX_SIDS; c++)
    sids[c].adjust_filter_bias(mV / 1000.0);
}

// Resampling FIR passband in Hz, applied to every chip. Must be called before
// rendering starts (it re-runs set_sampling_parameters, which resets the
// resampler state). -1 restores reSID's default (20 kHz at 48 kHz sample
// rate); VICE/vsid pass 90% of Nyquist (21.6 kHz at 48 kHz).
void sid_set_passband(double hz)
{
  params.passband = hz;
  apply_quality();
}

void sid_set_raw_mode(int on)
{
  raw_mode = on ? 1 : 0;
  // Reset every chip at each mode edge. Pooled chips that the raw bus never
  // drives must be silent during raw playback: their last synth state carries
  // volume 15 and a resonant filter, and re-writing the filter operating point
  // excites a ~1s decaying transient that would leak into the mix (measured:
  // mean -17k over the first frame). A chip the raw bus does drive is rebuilt
  // by the caller's writes from a clean state — closer to VICE, which resets
  // the chip when a tune loads. On the way out, apply_all() restores the
  // pooled synth's operating point so tune registers don't leak back.
  for (int c = 0; c < MAX_SIDS; c++)
    sids[c].reset();
  if (raw_mode) {
    // Stop the wrapper's voice management from fighting the raw bus.
    for (int v = 0; v < MAX_VOICES; v++) {
      voices[v] = SynthVoice();
      voices[v].note = -1;
    }
  } else {
    apply_all();
  }
}

} // extern "C"
