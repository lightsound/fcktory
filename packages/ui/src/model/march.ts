import type { Beat, Move, Scene } from "./story.ts";

/** What one adventurer is doing right now; `k` runs 0..1 over a scene or a move. */
export type Performer =
  | { readonly at: "stop"; readonly stop: string; readonly scene?: Scene; readonly k: number }
  | { readonly at: "road"; readonly move: Move; readonly k: number };

const SCENE_SECONDS = { win: 0.8, lose: 0.9, say: 0.25 } as const;
const MAX_WAITING = 6;

/** Plays beats one after another and always knows where every adventurer is. */
export const createMarch = () => {
  let queue: Array<Beat> = [];
  let age = 0;

  const sceneTime = (beat: Beat) => Math.max(0, ...beat.scenes.map((s) => SCENE_SECONDS[s.kind]));

  /** `secondsFor` tells how long a move takes on the current map. Returns scenes that just began. */
  const update = (dt: number, secondsFor: (move: Move) => number): ReadonlyArray<Scene> => {
    const beat = queue[0];
    if (beat === undefined) return [];
    const began = age === 0 ? beat.scenes : [];
    // When playback runs ahead, the beats play faster instead of being left out.
    age += dt * (1 + (queue.length - 1) * 0.7);
    if (age >= sceneTime(beat) + Math.max(0, ...beat.moves.map(secondsFor))) {
      queue = queue.slice(1);
      age = 0;
    }
    return began;
  };

  /** Everyone on the map; `party` is where they belong once all beats have been played. */
  const performers = (
    party: ReadonlyArray<string>,
    secondsFor: (move: Move) => number,
  ): ReadonlyArray<Performer> => {
    const out: Array<Performer> = [];
    const beat = queue[0];
    if (beat !== undefined) {
      const lead = sceneTime(beat);
      const walking = age >= lead && beat.moves.length > 0;
      for (const scene of beat.scenes) {
        if (walking && beat.moves.some((m) => m.from === scene.stop)) continue;
        const k = Math.min(1, age / SCENE_SECONDS[scene.kind]);
        out.push({ at: "stop", stop: scene.stop, k, ...(k < 1 ? { scene } : {}) });
      }
      for (const move of beat.moves) {
        if (walking) {
          out.push({ at: "road", move, k: Math.min(1, (age - lead) / secondsFor(move)) });
        } else if (!out.some((p) => p.at === "stop" && p.stop === move.from)) {
          out.push({ at: "stop", stop: move.from, k: 0 });
        }
      }
    }
    // Whoever has a part in a later beat is already standing there, unless still to arrive.
    const arriving = new Set(beat?.moves.map((m) => m.to));
    for (const later of queue.slice(1)) {
      const waiting = [...later.scenes.map((s) => s.stop), ...later.moves.map((m) => m.from)];
      for (const stop of waiting) {
        if (arriving.has(stop) || out.some((p) => p.at === "stop" && p.stop === stop)) continue;
        if (out.some((p) => p.at === "road" && p.move.from === stop)) continue;
        out.push({ at: "stop", stop, k: 0 });
      }
      for (const move of later.moves) arriving.add(move.to);
    }
    const expected = new Set(queue.flatMap((b) => b.moves.map((m) => m.to)));
    for (const stop of party) {
      if (expected.has(stop) || out.some((p) => p.at === "stop" && p.stop === stop)) continue;
      out.push({ at: "stop", stop, k: 0 });
    }
    return out;
  };

  return {
    update,
    performers,
    play: (beats: ReadonlyArray<Beat>): void => {
      const waiting = queue.length + beats.length;
      queue = [...queue.slice(0, 1), ...[...queue.slice(1), ...beats].slice(1 - MAX_WAITING)];
      if (waiting === beats.length) age = 0;
    },
    /** Drops what is still to be played: everyone stands where they belong at once. */
    settle: (): void => {
      queue = [];
      age = 0;
    },
    resting: (): boolean => queue.length === 0,
  };
};
