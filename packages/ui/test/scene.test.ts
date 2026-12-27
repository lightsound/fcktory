import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";
import { buildWorld, partyOf } from "../src/model/station.ts";
import { modelAt, type RunRecord } from "../src/model/core.ts";
import { createFrames, onWindowResize } from "../src/views/lifecycle.ts";
import { shipArt } from "../src/views/town/houses.ts";
import { createTownScene } from "../src/views/town/scene.ts";
import { ai, begun, running, workGraph } from "./support.ts";

/** A canvas that draws nothing and keeps the colors it was filled with. */
const fakeCanvas = () => {
  const fills: Array<string> = [];
  const state: Record<string, unknown> = {};
  const g = new Proxy(state, {
    get: (_t, key) => {
      if (key === "measureText") return (text: string) => ({ width: text.length * 8 });
      if (key === "getImageData" || key === "createImageData") {
        return (_x: number, _y: number, w = 1, h = 1) => ({
          data: new Uint8ClampedArray(w * h * 4),
        });
      }
      if (String(key).startsWith("create")) return () => ({ addColorStop: () => {} });
      return key in state ? state[key as string] : () => {};
    },
    set: (_t, key, value) => {
      state[key as string] = value;
      if (key === "fillStyle") fills.push(String(value));
      return true;
    },
  });
  return {
    width: 0,
    height: 0,
    clientWidth: 1200,
    clientHeight: 700,
    dataset: {},
    fills,
    getContext: () => g,
  };
};

beforeEach(() => {
  vi.stubGlobal("document", { createElement: fakeCanvas });
  vi.stubGlobal("window", { devicePixelRatio: 2 });
});
afterEach(() => vi.unstubAllGlobals());

const draw = (rec: RunRecord) => {
  const m = modelAt(rec, rec.events.length);
  const world = buildWorld(m);
  const scene = createTownScene(fakeCanvas() as unknown as HTMLCanvasElement);
  scene.frame(
    {
      graph: m.g,
      world,
      party: partyOf(m, world),
      loopTexts: { do_loop: { n: 0, text: "" } },
      phone: false,
      selectedNode: "impl",
      cleared: false,
      failed: false,
    },
    0.03,
  );
};

describe("the town", () => {
  it.each(["forge", "moon_base"])(
    "is drawn with work under way in a house of kind %s (C12)",
    (station) => {
      const graph = {
        ...workGraph,
        nodes: { ...workGraph.nodes, impl: ai("impl", station, ["done"]) },
      };
      expect(() => draw(begun(graph, ...running("impl")))).not.toThrow();
    },
  );

  it("writes PR on the sail only of a ship that carries one (C1)", () => {
    const green = "#2a9a5c";
    const fillsOf = (withPr: boolean) =>
      (shipArt(withPr).body as unknown as ReturnType<typeof fakeCanvas>).fills;
    expect(fillsOf(true)).toContain(green);
    expect(fillsOf(false)).not.toContain(green);
    expect(fillsOf(true).filter((c) => c !== green)).toEqual(fillsOf(false));
  });
});

describe("what a view leaves behind (C9)", () => {
  it("is no listener and no frame to come", () => {
    const page = new EventTarget();
    const frames = new Map<number, () => void>();
    let last = 0;
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => {
      frames.set(++last, fn);
      return last;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const resized = vi.fn();
    const drawn = vi.fn();
    const [close, onFrame] = createRoot((dispose) => {
      onWindowResize(resized);
      return [dispose, createFrames()] as const;
    });
    page.dispatchEvent(new Event("resize"));
    onFrame(drawn);
    onFrame(drawn);
    frames.get(1)!();
    expect([resized.mock.calls.length, drawn.mock.calls.length]).toEqual([1, 1]);
    close();
    page.dispatchEvent(new Event("resize"));
    expect(resized).toHaveBeenCalledTimes(1);
    expect([...frames.keys()]).toEqual([1]);
  });
});
