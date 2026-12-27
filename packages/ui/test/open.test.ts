import { describe, expect, it, vi } from "vitest";
import * as C from "../src/model/core.ts";
import { begun, checksGraph } from "./support.ts";

const entry = (runId: string): C.RunListEntry => ({
  runId,
  title: "題",
  status: "completed",
  lastSeq: 10,
  startedAt: 1,
  updatedAt: 2,
  tokens: 0,
  costUsd: 0,
  parentRunId: null,
});
const runs = [entry("run-new"), entry("run-old")];

describe("opening the run that ?run= names (C8)", () => {
  it("takes it from the list without asking further", async () => {
    const has = vi.fn(() => Promise.resolve(true));
    expect(await C.findInitialRun(runs, "run-old", has)).toMatchObject({ runId: "run-old" });
    expect(await C.findInitialRun(runs, null, has)).toMatchObject({ runId: "run-new" });
    expect(await C.findInitialRun([], null, has)).toBeUndefined();
    expect(has).not.toHaveBeenCalled();
  });

  it("asks for one that is not on the list, and opens it only if it is there", async () => {
    const has = vi.fn((id: string) => Promise.resolve(id === "run-ancient"));
    expect(await C.findInitialRun(runs, " run-ancient ", has)).toEqual({
      runId: "run-ancient",
      title: null,
    });
    expect(await C.findInitialRun(runs, "run-to-come", has)).toBeUndefined();
    expect(has.mock.calls).toEqual([["run-ancient"], ["run-to-come"]]);
  });

  it("stays with it when another run starts", () => {
    const idle = {
      sawNew: true,
      playing: false,
      atLive: true,
      hasSelection: false,
      current: begun(checksGraph, ["run.completed"]),
    };
    expect(C.shouldAutoSwitchRun({ ...idle, pinned: false })).toBe(true);
    expect(C.shouldAutoSwitchRun({ ...idle, pinned: true })).toBe(false);
  });
});
