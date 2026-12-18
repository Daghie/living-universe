// Interface sounds, synthesized with Web Audio (no audio files needed).
// Quiet by design; the rail's speaker button mutes them.

let ctx = null;
let master = null;
let enabled = true;
let lastHover = 0;

function audio() {
  if (!ctx) {
    ctx = new AudioContext();
    master = ctx.createGain();
    master.gain.value = 0.32;
    const comp = ctx.createDynamicsCompressor();
    master.connect(comp).connect(ctx.destination);
  }
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

function tone({ freq = 880, to = null, type = "sine", attack = 0.004, decay = 0.12, gain = 0.2, delay = 0, filter = null }) {
  const ac = audio();
  const start = ac.currentTime + delay;
  const osc = ac.createOscillator();
  const amp = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, start + attack + decay);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(gain, start + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + attack + decay);
  let node = osc.connect(amp);
  if (filter) {
    const biquad = ac.createBiquadFilter();
    biquad.type = "lowpass";
    biquad.frequency.value = filter;
    node = amp.connect(biquad);
  }
  node.connect(master);
  osc.start(start);
  osc.stop(start + attack + decay + 0.05);
}

function noise({ duration = 0.4, from = 400, to = 3200, gain = 0.12, q = 1.2, delay = 0 }) {
  const ac = audio();
  const start = ac.currentTime + delay;
  const buffer = ac.createBuffer(1, Math.ceil(ac.sampleRate * duration), ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = ac.createBufferSource();
  src.buffer = buffer;
  const band = ac.createBiquadFilter();
  band.type = "bandpass";
  band.Q.value = q;
  band.frequency.setValueAtTime(from, start);
  band.frequency.exponentialRampToValueAtTime(to, start + duration);
  const amp = ac.createGain();
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(gain, start + duration * 0.35);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  src.connect(band).connect(amp).connect(master);
  src.start(start);
}

const SOUNDS = {
  hover() {
    const now = performance.now();
    if (now - lastHover < 60) return;
    lastHover = now;
    tone({ freq: 2400, type: "sine", decay: 0.035, gain: 0.035 });
  },
  click() {
    tone({ freq: 1250, to: 720, type: "triangle", decay: 0.07, gain: 0.12 });
  },
  toggle(on) {
    tone({ freq: on ? 660 : 880, to: on ? 990 : 560, type: "sine", decay: 0.09, gain: 0.1 });
  },
  warp() {
    noise({ duration: 0.7, from: 180, to: 4200, gain: 0.09, q: 0.9 });
    tone({ freq: 90, to: 260, type: "sine", decay: 0.6, gain: 0.08 });
  },
  success() {
    tone({ freq: 784, type: "sine", decay: 0.16, gain: 0.12 });
    tone({ freq: 1175, type: "sine", decay: 0.28, gain: 0.11, delay: 0.09 });
    tone({ freq: 1568, type: "sine", decay: 0.35, gain: 0.06, delay: 0.17 });
  },
  error() {
    tone({ freq: 330, to: 250, type: "triangle", decay: 0.18, gain: 0.13 });
    tone({ freq: 220, to: 165, type: "triangle", decay: 0.26, gain: 0.12, delay: 0.12 });
  },
  open() {
    tone({ freq: 520, to: 880, type: "sine", decay: 0.14, gain: 0.07 });
  },
  close() {
    tone({ freq: 760, to: 420, type: "sine", decay: 0.12, gain: 0.06 });
  },
  boot() {
    noise({ duration: 1.6, from: 90, to: 1600, gain: 0.05, q: 0.7 });
    tone({ freq: 55, to: 110, type: "sine", attack: 0.4, decay: 1.6, gain: 0.12 });
    tone({ freq: 440, type: "sine", decay: 0.5, gain: 0.05, delay: 1.1 });
    tone({ freq: 660, type: "sine", decay: 0.7, gain: 0.05, delay: 1.25 });
  },
};

export const sound = {
  set enabled(value) { enabled = Boolean(value); },
  get enabled() { return enabled; },
  play(name, ...args) {
    if (!enabled || !SOUNDS[name]) return;
    try {
      SOUNDS[name](...args);
    } catch (error) {
      // audio is decoration; never let it break an action
    }
  },
};
