import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it as base, vi } from "vitest";
import { onPrepared } from "../../support/cloud/prepared.ts";
import { cloudWorld } from "../../support/cloud/world.ts";

/** `fcktory do cloud cancel` against the real scripts and the real engine (docs/design/cloud-vm.md §3-5). */

type World = ReturnType<typeof cloudWorld>;
const test = base.extend<{ world: World }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = cloudWorld();
    await use(world);
    await world.remove();
  },
});

/** A plan of one test that takes so long. */
const planned = async (world: World, seconds: number) => {
  await world.tests([
    { id: "slow", command: ["node", "-e", `setTimeout(() => {}, ${seconds * 1_000})`] },
  ]);
  const ended = await world.cloud("plan", "--json", "--request", world.request());
  expect(ended).toMatchObject({ code: 0 });
  return (JSON.parse(ended.out) as { readonly planId: string }).planId;
};
/** Started from a terminal that waits on, and at work by now. */
const running = async (world: World, planId: string) => {
  const terminal = world.atTerminal(["start", planId]);
  for (let i = 0; ; i += 1) {
    if (world.lines(`m/cloud/${planId}/run-1.out`).join("\n").includes("run.started")) break;
    expect(i, "it did not begin").toBeLessThan(600);
    await sleep(100);
  }
  return terminal;
};
const nothingLeft = async (world: World) =>
  expect(await world.cloud("delete")).toMatchObject({ code: 0 });

onPrepared("a plan on the cloud machine that is cancelled", { timeout: 180_000 }, () => {
  test("is waited for while it ends by itself, and stopped when it does not", async ({ world }) => {
    for (const isStuck of [false, true]) {
      const planId = await planned(world, 0);
      const unit = `units/fck-do-${planId}-1`;
      const child = spawn("sleep", ["100"], { detached: true, stdio: "ignore" });
      const over = once(child, "close");
      world.set("groups", `${child.pid}\n`);
      world.set(unit, String(child.pid));
      if (isStuck) world.set("patience", "1");
      else
        child.on("close", () => {
          world.unset(unit);
        });
      const cancelled = world.cloud("cancel", planId);
      if (!isStuck) {
        await vi.waitFor(
          () =>
            existsSync(world.at("m/home/plans", planId, "cancelled.json")) ||
            Promise.reject(new Error("no mark")),
          60_000,
        );
        process.kill(-child.pid!);
      }
      expect(await cancelled).toMatchObject({ code: 0 });
      expect(world.lines("stopped")).toEqual(isStuck ? [`fck-do-${planId}-*.service`] : []);
      await over;
    }
    await nothingLeft(world);
  });

  test("is not said to be over when it cannot be stopped, or nobody can tell", async ({
    world,
  }) => {
    const planId = await planned(world, 0);
    const child = spawn("sleep", ["100"], { detached: true, stdio: "ignore" });
    world.set("groups", `${child.pid}\n`);
    world.set(`units/fck-do-${planId}-1`, String(child.pid));
    world.set("patience", "0");
    for (const wrong of ["stop-fails", "stop-blinds"]) {
      world.set(wrong);
      expect(world.accept("cancel", planId)).toEqual({
        failed: "the work was told to end, and did not yet",
      });
      world.unset(wrong);
    }
    world.unset("systemctl-fails");
    // Asked again it is seen to its end, and was cancelled before.
    expect(world.accept("cancel", planId)).toMatchObject({ cancelled: true });
  });

  test("before it began never begins, and nobody waits for it", async ({ world }) => {
    const planId = await planned(world, 0);
    // From a terminal that is gone before it could take the report over.
    expect(world.accept("cancel", planId)).toMatchObject({
      cancelled: true,
      state: { status: "failed", result: { kind: "none" } },
    });
    expect(world.accept("start", planId, "yes")).toMatchObject({ state: { status: "failed" } });
    expect(world.lines("started")).toEqual([]);
    expect((await world.cloud("delete")).code).toBe(1);
    const ended = await world.cloud("cancel", planId);
    expect(ended).toMatchObject({ code: 0 });
    expect(ended.out).toContain("始める前に取り消しました");
    await nothingLeft(world);
  });

  test("is no plan of a machine that has none of it", async ({ world }) => {
    const planId = await planned(world, 0);
    rmSync(world.at("m/cloud", planId), { recursive: true });
    expect((await world.cloud("cancel", planId)).err).toContain("取り消すものはありません");
    writeFileSync(world.at("keep/retired"), "d-0123456789ab\n");
    expect(world.accept("cancel", planId)).toHaveProperty("unknown");
  });
});

// They drive runs, of which a Linux has those of one store at a time.
const real = process.env.FCK_SANDBOX_IT;
describe.runIf(real === "mac" || real === "linux")(
  "a run there that is cancelled",
  { timeout: 300_000, concurrent: real === "mac" },
  () => {
    test("while it runs is over, here and there, though the answer is lost once", async ({
      world,
    }) => {
      const planId = await planned(world, 30);
      const terminal = await running(world, planId);
      world.set("lose", "1");
      const ended = await world.cloud("cancel", planId, "--json");
      expect(ended).toMatchObject({ code: 0 });
      expect(JSON.parse(ended.out)).toMatchObject({ planId, cancelled: true, status: "failed" });
      expect(ended.out).toContain("結論: 取り消されました");
      // It saw the word for it by itself.
      expect(existsSync(world.at("stopped"))).toBe(false);
      expect((await terminal.ended).code).toBe(1);
      expect(await world.cloud("cancel", planId, "--json")).toMatchObject({ code: 0 });
      await nothingLeft(world);
      // Nor does it begin again.
      await world.cloud("start", planId);
      expect(world.lines("started")).toHaveLength(1);
    });

    test("after it had ended is received as it is, and says that it was not", async ({ world }) => {
      const planId = await planned(world, 0);
      world.accept("start", planId, "yes");
      for (let i = 0; world.accept("state", planId).state !== undefined && i < 100; i += 1) {
        const { live } = world.accept("state", planId).state as { readonly live: boolean };
        if (!live) break;
        await sleep(500);
      }
      const ended = await world.cloud("cancel", planId, "--json");
      expect(ended.code).toBe(1);
      expect(ended.err).toContain("その前に終わっていました");
      expect(JSON.parse(ended.out)).toMatchObject({ planId, status: "completed" });
      await nothingLeft(world);
    });
  },
);
