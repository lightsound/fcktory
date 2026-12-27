export type Cue = "step" | "bounce" | "gate" | "done";

interface Voice {
  readonly wave: OscillatorType;
  readonly notes: ReadonlyArray<number>;
  readonly beat: number;
}

const VOICES: Readonly<Record<Cue, Voice>> = {
  step: { wave: "triangle", notes: [523, 659], beat: 0.06 },
  bounce: { wave: "sawtooth", notes: [300, 220, 140], beat: 0.07 },
  gate: { wave: "square", notes: [587, 880, 587, 880], beat: 0.08 },
  done: { wave: "square", notes: [523, 659, 784, 1046, 784, 1046], beat: 0.1 },
};

let audio: AudioContext | undefined;

/** Plays a short 8-bit cue; only called after the viewer turned sound on by hand. */
export const playCue = (cue: Cue): void => {
  audio ??= new AudioContext();
  const { wave, notes, beat } = VOICES[cue];
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.connect(gain).connect(audio.destination);
  osc.type = wave;
  const now = audio.currentTime;
  notes.forEach((hz, i) => osc.frequency.setValueAtTime(hz, now + i * beat));
  const end = now + notes.length * beat + 0.12;
  gain.gain.setValueAtTime(0.05, now);
  gain.gain.exponentialRampToValueAtTime(0.001, end);
  osc.start(now);
  osc.stop(end);
};
