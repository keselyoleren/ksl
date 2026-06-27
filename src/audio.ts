/**
 * audio.ts
 * --------
 * Synthesized focus audio — no bundled assets, no libraries. Everything is
 * generated with the Web Audio API:
 *   - ambience : a looping noise/tone bed ("rain" | "brown" | "tones") that
 *                plays only while focusing.
 *   - chimes   : short oscillator envelopes on phase transitions.
 *   - purr     : a soft tremolo when the cat is petted.
 *
 * Graph:  sources -> ambientGain ─┐
 *                                 ├─> masterGain (volume) -> destination
 *         chimes/purr ────────────┘
 *
 * Gotcha: a WebView `AudioContext` starts *suspended* and only resumes after a
 * user gesture in the webview. A global hotkey is NOT such a gesture, so the
 * context is created lazily and `ensureAudioReady()` is wired to the first
 * pointer interaction (and the pet action). Until then, playback is a no-op.
 */

import type { AmbientKind } from "./productivity";

export interface SoundConfig {
  enabled: boolean;
  kind: AmbientKind;
  /** 0..1 */
  volume: number;
  chimes: boolean;
}

let ctx: AudioContext | null = null;
let masterGain: GainNode | null = null;
let ambientGain: GainNode | null = null;
/** Nodes currently producing the ambience bed (so we can tear them down). */
let ambientNodes: AudioNode[] = [];
let ambientPlaying = false;

let cfg: SoundConfig = { enabled: false, kind: "none", volume: 0.5, chimes: true };

// ------------------------------------------------------------------ //
// Context lifecycle
// ------------------------------------------------------------------ //

/** Create + resume the AudioContext. Safe to call repeatedly (e.g. per gesture). */
export function ensureAudioReady(): void {
  if (!ctx) {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    ctx = new Ctor();
    masterGain = ctx.createGain();
    masterGain.gain.value = cfg.volume;
    masterGain.connect(ctx.destination);
    ambientGain = ctx.createGain();
    ambientGain.gain.value = 0;
    ambientGain.connect(masterGain);
  }
  if (ctx.state === "suspended") void ctx.resume();
}

/** Apply settings live; rebuilds the ambience bed if the kind changed mid-play. */
export function configureSound(next: SoundConfig): void {
  const prevKind = cfg.kind;
  const wasEnabled = cfg.enabled;
  cfg = next;
  if (masterGain && ctx) {
    masterGain.gain.setTargetAtTime(cfg.volume, ctx.currentTime, 0.05);
  }
  // If ambience is running but the kind/enable changed, restart it cleanly.
  if (ambientPlaying && (cfg.kind !== prevKind || (wasEnabled && !cfg.enabled))) {
    const keepPlaying = cfg.enabled && cfg.kind !== "none";
    stopAmbient();
    if (keepPlaying) startAmbient();
  }
}

// ------------------------------------------------------------------ //
// Noise buffers
// ------------------------------------------------------------------ //

/** A few seconds of white noise, looped. */
function whiteNoiseBuffer(seconds = 4): AudioBuffer {
  const len = ctx!.sampleRate * seconds;
  const buf = ctx!.createBuffer(1, len, ctx!.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

/** Brown (red) noise — integrated white noise, softer/deeper. */
function brownNoiseBuffer(seconds = 4): AudioBuffer {
  const len = ctx!.sampleRate * seconds;
  const buf = ctx!.createBuffer(1, len, ctx!.sampleRate);
  const data = buf.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    last = (last + 0.02 * white) / 1.02;
    data[i] = last * 3.5; // compensate for the volume drop
  }
  return buf;
}

function loopSource(buffer: AudioBuffer): AudioBufferSourceNode {
  const src = ctx!.createBufferSource();
  src.buffer = buffer;
  src.loop = true;
  return src;
}

// ------------------------------------------------------------------ //
// Ambience
// ------------------------------------------------------------------ //

function buildAmbient(kind: AmbientKind): AudioNode[] {
  const nodes: AudioNode[] = [];
  if (kind === "rain") {
    // White noise shaped to a hiss + low rumble = rain-ish.
    const src = loopSource(whiteNoiseBuffer());
    const hp = ctx!.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 400;
    const bp = ctx!.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 1800;
    bp.Q.value = 0.5;
    src.connect(hp);
    hp.connect(bp);
    bp.connect(ambientGain!);
    src.start();
    nodes.push(src, hp, bp);
  } else if (kind === "brown") {
    const src = loopSource(brownNoiseBuffer());
    const lp = ctx!.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 700;
    src.connect(lp);
    lp.connect(ambientGain!);
    src.start();
    nodes.push(src, lp);
  } else if (kind === "tones") {
    // Two detuned sine drones with a slow tremolo for a calm pad.
    const mix = ctx!.createGain();
    mix.gain.value = 0.5;
    [110, 110 * 1.5].forEach((freq, i) => {
      const osc = ctx!.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      osc.detune.value = i === 0 ? -4 : 5;
      osc.connect(mix);
      osc.start();
      nodes.push(osc);
    });
    const lfo = ctx!.createOscillator();
    lfo.frequency.value = 0.15;
    const lfoGain = ctx!.createGain();
    lfoGain.gain.value = 0.2;
    lfo.connect(lfoGain);
    lfoGain.connect(mix.gain);
    lfo.start();
    mix.connect(ambientGain!);
    nodes.push(lfo, lfoGain, mix);
  }
  return nodes;
}

function startAmbient(): void {
  if (!ctx || !ambientGain || cfg.kind === "none") return;
  ambientNodes = buildAmbient(cfg.kind);
  ambientPlaying = true;
  // Fade in to avoid a click.
  ambientGain.gain.cancelScheduledValues(ctx.currentTime);
  ambientGain.gain.setValueAtTime(ambientGain.gain.value, ctx.currentTime);
  ambientGain.gain.linearRampToValueAtTime(0.6, ctx.currentTime + 1.2);
}

function stopAmbient(): void {
  if (!ctx || !ambientGain) return;
  ambientPlaying = false;
  const t = ctx.currentTime;
  ambientGain.gain.cancelScheduledValues(t);
  ambientGain.gain.setValueAtTime(ambientGain.gain.value, t);
  ambientGain.gain.linearRampToValueAtTime(0, t + 0.5);
  // Tear the nodes down after the fade.
  const dying = ambientNodes;
  ambientNodes = [];
  window.setTimeout(() => {
    for (const n of dying) {
      try {
        (n as OscillatorNode | AudioBufferSourceNode).stop?.();
      } catch {
        /* already stopped */
      }
      n.disconnect();
    }
  }, 600);
}

/**
 * Drive the ambience from the Pomodoro state. Called every tick with whether a
 * focus phase is active (and not paused). Idempotent — only acts on changes.
 */
export function setFocusActive(active: boolean): void {
  const shouldPlay = active && cfg.enabled && cfg.kind !== "none";
  if (shouldPlay && !ambientPlaying) {
    ensureAudioReady();
    startAmbient();
  } else if (!shouldPlay && ambientPlaying) {
    stopAmbient();
  }
}

// ------------------------------------------------------------------ //
// Chimes + purr (one-shot envelopes)
// ------------------------------------------------------------------ //

/** Play a short note. `notes` is a list of [freq, startOffsetSec]. */
function playNotes(notes: [number, number][], type: OscillatorType = "sine"): void {
  if (!ctx || !masterGain || !cfg.enabled || !cfg.chimes) return;
  ensureAudioReady();
  const now = ctx.currentTime;
  for (const [freq, at] of notes) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    const t0 = now + at;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.5, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.5);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + 0.55);
  }
}

/** Rising two-note chime — focus begins. */
export function chimeFocus(): void {
  playNotes([
    [523.25, 0],
    [783.99, 0.12],
  ]);
}

/** Gentle falling chime — break begins. */
export function chimeBreak(): void {
  playNotes([
    [659.25, 0],
    [440, 0.14],
  ]);
}

/** Bright triad — a focus session completed. */
export function chimeDone(): void {
  playNotes([
    [523.25, 0],
    [659.25, 0.1],
    [783.99, 0.2],
  ]);
}

/** Two quick soft "nom" blips when the cat is fed, then a happy little chirp. */
export function nom(): void {
  if (!ctx || !masterGain || !cfg.enabled) return;
  ensureAudioReady();
  const now = ctx.currentTime;
  // Two muffled low blips = munching.
  for (const at of [0, 0.16]) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 180;
    const g = ctx.createGain();
    const t0 = now + at;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.22, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.12);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + 0.15);
  }
  // A satisfied rising chirp after the munch.
  const chirp = ctx.createOscillator();
  chirp.type = "triangle";
  const cg = ctx.createGain();
  const ct = now + 0.34;
  chirp.frequency.setValueAtTime(440, ct);
  chirp.frequency.exponentialRampToValueAtTime(880, ct + 0.18);
  cg.gain.setValueAtTime(0, ct);
  cg.gain.linearRampToValueAtTime(0.18, ct + 0.03);
  cg.gain.exponentialRampToValueAtTime(0.001, ct + 0.25);
  chirp.connect(cg);
  cg.connect(masterGain);
  chirp.start(ct);
  chirp.stop(ct + 0.3);
}

/** A soft low tremolo "purr" when the cat is petted. */
export function purr(): void {
  if (!ctx || !masterGain || !cfg.enabled) return;
  ensureAudioReady();
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  osc.frequency.value = 55;
  const g = ctx.createGain();
  g.gain.value = 0;
  // Tremolo: amplitude wobble for a purr texture.
  const lfo = ctx.createOscillator();
  lfo.frequency.value = 22;
  const lfoGain = ctx.createGain();
  lfoGain.gain.value = 0.18;
  lfo.connect(lfoGain);
  lfoGain.connect(g.gain);
  g.gain.setValueAtTime(0.18, now);
  g.gain.linearRampToValueAtTime(0, now + 0.9);
  osc.connect(g);
  g.connect(masterGain);
  osc.start(now);
  lfo.start(now);
  osc.stop(now + 0.95);
  lfo.stop(now + 0.95);
}
