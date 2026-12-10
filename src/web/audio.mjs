// Tiny WebAudio piano-ish synth for the timeline replay. Created lazily on a
// user gesture; muted by default so automated/headless runs stay quiet.
export class PianoSynth {
  constructor() {
    this.ctx = null;
    this.muted = true;
    this.voices = new Map(); // token -> { osc, gain }
  }

  enable() {
    this.muted = false;
    this._ensure();
  }

  disable() {
    this.muted = true;
    this.allOff();
  }

  _ensure() {
    if (!this.ctx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  noteOn(token, midi, velocity = 80) {
    if (this.muted) return;
    const ctx = this._ensure();
    if (!ctx) return;
    this.noteOff(token, true);
    const t = ctx.currentTime;
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const gain = ctx.createGain();
    const peak = 0.16 * Math.max(0.25, velocity / 127);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(peak, t + 0.012);
    gain.gain.exponentialRampToValueAtTime(peak * 0.55, t + 0.22);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 2.4);
    gain.connect(ctx.destination);

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    const osc2 = ctx.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.value = freq * 2;
    const g2 = ctx.createGain();
    g2.gain.value = 0.25;
    osc.connect(gain);
    osc2.connect(g2);
    g2.connect(gain);
    osc.start(t);
    osc2.start(t);
    const voice = { osc, osc2, gain, stopped: false };
    this.voices.set(token, voice);
    // Hard stop the long tail after the envelope has decayed.
    setTimeout(() => this.noteOff(token, true), 2600);
  }

  noteOff(token, immediate = false) {
    const voice = this.voices.get(token);
    if (!voice || voice.stopped) return;
    voice.stopped = true;
    this.voices.delete(token);
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    try {
      if (immediate) {
        voice.gain.gain.cancelScheduledValues(t);
        voice.gain.gain.setValueAtTime(Math.max(0.0001, voice.gain.gain.value), t);
        voice.gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
        voice.osc.stop(t + 0.08);
        voice.osc2.stop(t + 0.08);
      } else {
        voice.gain.gain.cancelScheduledValues(t);
        const cur = Math.max(0.0001, voice.gain.gain.value);
        voice.gain.gain.setValueAtTime(cur, t);
        voice.gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
        voice.osc.stop(t + 0.22);
        voice.osc2.stop(t + 0.22);
      }
    } catch {
      // Oscillator already stopped.
    }
  }

  allOff() {
    for (const token of [...this.voices.keys()]) this.noteOff(token, true);
  }
}
