import { describe, expect, it } from "vitest";
import { controllerGeneration, reclaimable } from "../../src/sandbox/generation.ts";

describe("controllerGeneration", () => {
  it("is 16 lowercase hex digits of the controller id's SHA-256, the same for the same id", () => {
    expect(controllerGeneration("ctl-a")).toMatch(/^[0-9a-f]{16}$/);
    expect(controllerGeneration("ctl-a")).toBe(controllerGeneration("ctl-a"));
    expect(controllerGeneration("ctl-a")).not.toBe(controllerGeneration("ctl-b"));
    // sha256("ctl-a") begins with these digits.
    expect(controllerGeneration("ctl-a")).toBe("a25167a73735aff9");
  });
});

describe("reclaimable (m2-contract §13)", () => {
  const own = { generation: "1111111111111111", opened: new Set(["mine-open"]) };
  const live = new Set(["2222222222222222"]);

  it.each([
    [{ generation: undefined, id: "legacy" }, true, "a box named without a generation"],
    [
      { generation: "3333333333333333", id: "x" },
      true,
      "a box of a controller holding no live lease",
    ],
    [
      { generation: "2222222222222222", id: "x" },
      false,
      "a box of another controller holding a live lease",
    ],
    [{ generation: own.generation, id: "mine-open" }, false, "a box this process opened"],
    [
      { generation: own.generation, id: "left-over" },
      true,
      "a box of this controller left by an earlier process",
    ],
  ] as const)("%j → %s (%s)", (box, expected, _why) => {
    expect(reclaimable(box, live, own)).toBe(expected);
  });

  it("keeps this process's open boxes even when its own controller is not yet live", () => {
    expect(reclaimable({ generation: own.generation, id: "mine-open" }, new Set(), own)).toBe(
      false,
    );
  });
});
