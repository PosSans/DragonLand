/**
 * Tiny procedural soundscape built with the Web Audio API.
 * No audio files are needed: wind, dragonfire, and chimes are synthesized.
 */
export class GameAudio {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.muted = false;
    try {
      this.muted = window.localStorage.getItem('dragonland.muted') === 'true';
    } catch {
      /* Storage can be blocked; keep the default. */
    }
    this.windGain = null;
    this.windFilter = null;
    this.fireGain = null;
    this.fireFilter = null;
    this.started = false;
    this.noiseBuffer = null;
  }

  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;

    try {
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.5;
      this.master.connect(this.ctx.destination);

      // Two seconds of soft white noise, looped for wind and fire.
      const length = this.ctx.sampleRate * 2;
      const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
      this.noiseBuffer = buffer;

      // Wind: looped noise through a low-pass filter.
      const windSource = this.ctx.createBufferSource();
      windSource.buffer = buffer;
      windSource.loop = true;
      this.windFilter = this.ctx.createBiquadFilter();
      this.windFilter.type = 'lowpass';
      this.windFilter.frequency.value = 320;
      this.windGain = this.ctx.createGain();
      this.windGain.gain.value = 0.0001;
      windSource.connect(this.windFilter).connect(this.windGain).connect(this.master);
      windSource.start();

      // Dragonfire: brighter band-passed noise.
      const fireSource = this.ctx.createBufferSource();
      fireSource.buffer = buffer;
      fireSource.loop = true;
      this.fireFilter = this.ctx.createBiquadFilter();
      this.fireFilter.type = 'bandpass';
      this.fireFilter.frequency.value = 520;
      this.fireFilter.Q.value = 0.7;
      this.fireGain = this.ctx.createGain();
      this.fireGain.gain.value = 0.0001;
      fireSource.connect(this.fireFilter).connect(this.fireGain).connect(this.master);
      fireSource.start(0, 0.6);

      this.started = true;
    } catch (error) {
      console.warn('Audio could not start.', error);
      this.ctx = null;
    }
  }

  /** Update the continuous wind and fire layers while flying. */
  setFlight(speedRatio, firing) {
    if (!this.ctx || !this.started) return;
    const t = this.ctx.currentTime;
    const ratio = Math.max(0, Math.min(1.4, speedRatio));

    this.windGain.gain.setTargetAtTime(0.05 + ratio * 0.24, t, 0.18);
    this.windFilter.frequency.setTargetAtTime(230 + ratio * 760, t, 0.25);
    this.fireGain.gain.setTargetAtTime(firing ? 0.34 : 0.0001, t, firing ? 0.05 : 0.12);
    this.fireFilter.frequency.setTargetAtTime(380 + Math.random() * 520, t, 0.05);
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(muted ? 0 : 0.5, this.ctx.currentTime, 0.06);
    }
    try {
      window.localStorage.setItem('dragonland.muted', muted ? 'true' : 'false');
    } catch {
      /* Storage can be blocked; mute still works for this session. */
    }
  }

  toggleMute() {
    this.setMuted(!this.muted);
    return this.muted;
  }

  note(freq, delay, duration, type = 'sine', volume = 0.16, endFreq = null) {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, t0 + duration);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain).connect(this.master);
    osc.start(t0);
    osc.stop(t0 + duration + 0.05);
  }

  noiseBurst(delay, duration, volume, type = 'lowpass', freq = 600) {
    if (!this.ctx || !this.noiseBuffer) return;
    const t0 = this.ctx.currentTime + delay;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.setValueAtTime(freq, t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(80, freq * 0.25), t0 + duration);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    source.connect(filter).connect(gain).connect(this.master);
    source.start(t0);
    source.stop(t0 + duration + 0.05);
  }

  crystal() {
    this.note(880, 0, 0.32, 'sine', 0.16);
    this.note(1318.5, 0.07, 0.34, 'sine', 0.14);
    this.note(1760, 0.14, 0.5, 'triangle', 0.11);
    this.note(2637, 0.2, 0.45, 'sine', 0.05);
  }

  burn() {
    this.noiseBurst(0, 0.75, 0.36, 'lowpass', 1500);
    this.note(190, 0, 0.65, 'sawtooth', 0.13, 48);
    this.note(392, 0.08, 0.5, 'triangle', 0.1, 196);
    this.note(587, 0.2, 0.5, 'sine', 0.08);
  }

  complete() {
    const fanfare = [392, 523.25, 659.25, 783.99, 1046.5, 1318.5];
    fanfare.forEach((freq, i) => {
      this.note(freq, 0.15 + i * 0.12, 0.9, i % 2 ? 'triangle' : 'sine', 0.13);
      this.note(freq / 2, 0.15 + i * 0.12, 1.0, 'sine', 0.06);
    });
  }

  click() {
    this.note(620, 0, 0.08, 'triangle', 0.07, 880);
  }
}
