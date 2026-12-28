import { describe, expect, it } from "vitest";
import { Effect, Layer, Result } from "effect";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { executeLiveRun } from "../../src/run/execute.ts";
import { refuse } from "../../src/spec/spec-parts.ts";
import { isDriven } from "../../src/do/driving.ts";
import { saveDoCancelled } from "../../src/do/plan-store.ts";
import { answerDoPlan, cancelDoPlan, inspectRunReadOnly, startDoPlan } from "../../src/do/run.ts";
import { validateDoSpec } from "../../src/do/spec.ts";
import { RunRefused, startRun } from "../../src/engine/start.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { acquireDriveLease, releaseDriveLease } from "../../src/store/lease.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { asMac } from "../support/as-mac.ts";
import { createPlanFixture } from "../support/do-plan.ts";
import { ENV } from "../support/hand-log.ts";

/*
 * A drive whose lease ran out, on a machine too slow to renew it, is taken on by itself, as
 * `fcktory do resume` would; one whose lease another took is not. What a drive says of its lease
 * is kept with the plan.
 */

asMac();

type Options = Parameters<typeof executeLiveRun>[0];
type Try = "expires" | "taken" | "suspends";

const lost = (runId: string, how: Partial<ConstructorParameters<typeof RunRefused>[0]> = {}) => {
  const reason = `controller 'ctl-a' lost the lease of run '${runId}'`;
  return refuse(`fcktory run stopped: ${reason}`, new RunRefused({ reason, ...how }));
};

interface At {
  readonly home: string;
  readonly planId: string;
  readonly dbPath: string;
  readonly runId: string;
}

/** `do start` of a plan whose drives end as `tries` say, the last one again and again. */
const started = async (
  tries: ReadonlyArray<Try>,
  options: {
    /** As a drive has just let go of its lease. */
    readonly between?: (at: At) => unknown;
    /** As it is said that the run will be taken on. */
    readonly onRetry?: (at: At) => unknown;
    /** As a later drive is about to take the lease. */
    readonly beforeTake?: (at: At) => unknown;
    readonly waits?: ReadonlyArray<number>;
    /** Before the plan is taken away. */
    readonly after?: () => unknown;
    readonly before?: (planDir: string) => void;
  } = {},
) => {
  const root = realpathSync.native(mkdtempSync("/tmp/f-lease-"));
  try {
    const { home, plan, dbPath } = await createPlanFixture({ root, planId: "p-lease" });
    const { planId } = plan;
    const planDir = join(home, "plans", plan.planId);
    options.before?.(planDir);
    const store = Layer.merge(storeLayer(dbPath), bellsLayer);
    const spec = await Effect.runPromise(validateDoSpec(plan.spec));
    const drives: Array<{ readonly resume: boolean }> = [];
    const said: Array<Record<string, unknown>> = [];
    const at = { home, planId, dbPath, runId: plan.runId };
    const driveLive = ({ runId, resume, say, after }: Options) =>
      Effect.gen(function* () {
        const how = tries[Math.min(drives.length, tries.length - 1)]!;
        drives.push({ resume });
        if (!resume) {
          yield* startRun({
            ...spec,
            runId,
            mode: "simulate",
            env: { ...ENV, baseTreeSha: plan.baseTreeSha },
          }).pipe(Effect.orDie);
        } else yield* Effect.promise(async () => options.beforeTake?.(at));
        const lease = yield* acquireDriveLease(runId, `ctl-${drives.length}`, 30_000, after).pipe(
          Effect.mapError(() => lost(runId, { code: "lease_taken" })),
        );
        if (how === "suspends") {
          const parts = [
            {
              nodeId: "impl",
              scope: [],
              vendor: "anthropic",
              model: "claude-sonnet-5-6",
              why: "quota_exhausted",
            },
          ] as const;
          yield* append(runId, [
            { type: "run.held", scope: [], data: { mode: "suspended", parts } },
          ]).pipe(Effect.orDie);
          return { status: "suspended", asOfSeq: 3, held: { mode: "suspended", parts } as const };
        }
        yield* say({ event: "lease.late", runId, lateMs: 31_000, lost: true });
        yield* releaseDriveLease(runId, lease.generation);
        yield* Effect.promise(async () => options.between?.(at));
        return yield* lost(
          runId,
          how === "expires" ? { code: "lease_expired", generation: lease.generation } : {},
        );
      }).pipe(Effect.provide(store));
    const end = await Effect.runPromise(
      Effect.result(
        startDoPlan({
          home,
          planId: plan.planId,
          confirmed: false,
          say: (line) =>
            Effect.promise(async () => {
              said.push(line);
              if (line.event === "lease.retry") await options.onRetry?.(at);
            }),
          warn: () => Effect.void,
          driveLive: driveLive as typeof executeLiveRun,
          expiryWaits: options.waits ?? [1, 1, 1],
        }),
      ),
    );
    await options.after?.();
    const file = join(planDir, "lease.jsonl");
    const kept = existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
    return {
      end: Result.isSuccess(end) ? end.success.exitCode : (end.failure.userMessage ?? ""),
      drives,
      said: said.map(({ event }) => event),
      kept,
      mode: existsSync(file) ? statSync(file).mode & 0o777 : 0,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

/** Another controller drives the run by now. */
const heldByOther = ({ dbPath, runId }: At) => {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      "INSERT OR REPLACE INTO drive_leases (run_id, holder, generation, expires_at) VALUES (?, ?, ?, ?)",
    ).run(runId, "ctl-b", 2, Date.now() + 60_000);
  } finally {
    db.close();
  }
};

const inStore = <A, E>(
  dbPath: string,
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof storeLayer> | typeof bellsLayer>>,
) => Effect.runPromise(Effect.provide(effect, Layer.merge(storeLayer(dbPath), bellsLayer)));

/** Another controller drove the run meanwhile, and let go of it. */
const drivenByOther = ({ dbPath, runId }: At) =>
  inStore(
    dbPath,
    Effect.flatMap(acquireDriveLease(runId, "ctl-b", 30_000), ({ generation }) =>
      releaseDriveLease(runId, generation),
    ),
  );

describe("a drive whose lease ran out", () => {
  it("is taken on by itself, as a resume", async () => {
    const out = await started(["expires", "expires", "suspends"]);
    expect(out.end).toBe(75);
    expect(out.drives).toEqual([{ resume: false }, { resume: true }, { resume: true }]);
    expect(out.said).toEqual(["lease.late", "lease.retry", "lease.late", "lease.retry"]);
  });

  it("is given up after three more tries, with what to do", async () => {
    const out = await started(["expires"]);
    expect(out.drives).toHaveLength(4);
    expect(out.end).toContain("自動で 3 回");
    // What do cloud says in its own words (cloud/held.test.ts).
    expect(out.end).toContain("空いてから `fcktory do resume p-lease` を実行してください。");
  });

  it("is left alone when another took the lease, then or since", async () => {
    const taken = await started(["taken"]);
    expect(taken.drives).toHaveLength(1);
    expect(taken.end).toContain("lost the lease");
    const since = await started(["expires"], { between: heldByOther });
    expect(since.drives).toHaveLength(1);
    expect(since.end).toContain("別の start / resume");
  });

  it("is left alone when another took the lease and let go of it", async () => {
    const seen = await started(["expires", "suspends"], { between: drivenByOther });
    expect(seen.drives).toHaveLength(1);
    expect(seen.said).not.toContain("lease.retry");
    expect(seen.end).toContain("引き継いだ");
    const waiting = await started(["expires", "suspends"], { onRetry: drivenByOther });
    expect(waiting.drives).toHaveLength(1);
    expect(waiting.end).toContain("引き継いだ");
    expect(waiting.end).toContain(
      "`fcktory do status p-lease` で確かめ、止まっていれば `fcktory do resume p-lease` を実行してください",
    );
    // Between the last look and the take.
    const last = await started(["expires", "suspends"], { beforeTake: drivenByOther });
    expect(last.drives).toHaveLength(2);
    expect(last.end).toContain("引き継いだ");
  });

  it("is what it came to when that is settled, with no try more and none left", async () => {
    const parts = [
      { nodeId: "impl", scope: [], vendor: "anthropic", model: "m", why: "quota_exhausted" },
    ] as const;
    for (const [draft, code] of [
      [{ type: "run.cancelled", scope: [], data: {} }, 1],
      [{ type: "run.held", scope: [], data: { mode: "suspended", parts } }, 75],
      [{ type: "gate.opened", scope: [], nodeId: "human", data: { gateId: "g" } }, 10],
    ] as const)
      for (const waits of [[60_000], []]) {
        const out = await started(["expires"], {
          waits,
          between: ({ dbPath, runId }) =>
            inStore(dbPath, append(runId, [draft as Parameters<typeof append>[1][number]])),
        });
        expect([draft.type, out.end, out.drives.length, out.said]).toEqual([
          draft.type,
          code,
          1,
          ["lease.late"],
        ]);
      }
  });

  it("is not taken on in a plan of an older fcktory, whose stop none could tell", async () => {
    const out = await started(["expires"], {
      before: (planDir) => rmSync(join(planDir, ".driving.lock")),
    });
    expect(out.drives).toHaveLength(1);
    expect(out.end).toContain("fcktory do resume p-lease");
    expect(out.end).not.toContain("自動で");
  });

  it("answers a Gate once, though taken on after that", async () => {
    const root = realpathSync.native(mkdtempSync("/tmp/f-lease-"));
    try {
      const { home, dbPath, plan, nextTreeSha } = await createPlanFixture({
        root,
        planId: "p-lease",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "always" },
          agents: { review: [] },
        },
        run: { editWorktree: (dir) => writeFileSync(join(dir, "a.ts"), "export const x = 2;\n") },
      });
      let drives = 0;
      const driveLive = ({ runId }: Options) =>
        Effect.suspend(() => {
          drives += 1;
          return drives === 1
            ? Effect.fail(lost(runId, { code: "lease_expired", generation: 1 }))
            : Effect.succeed({ status: "cancelled", asOfSeq: 0 });
        });
      await Effect.runPromise(
        answerDoPlan({
          home,
          planId: plan.planId,
          port: "pushback",
          comment: "もう一度",
          tree: nextTreeSha,
          say: () => Effect.void,
          driveLive: driveLive as typeof executeLiveRun,
          expiryWaits: [1],
        }),
      );
      expect(drives).toBe(2);
      const ran = await Effect.runPromise(inspectRunReadOnly(dbPath, plan.runId, true));
      expect(ran?.log?.filter(({ type }) => type === "gate.resolved")).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a cancel between two tries", () => {
  it("finds the plan driven still, and the run is not taken on", async () => {
    const seen: Array<boolean> = [];
    const out = await started(["expires"], {
      between: async ({ home, planId, dbPath }) => {
        seen.push(await Effect.runPromise(isDriven(home, planId, dbPath)));
        await Effect.runPromise(cancelDoPlan({ home, planId, driven: true }));
      },
    });
    expect(seen).toEqual([true]);
    expect(out.drives).toHaveLength(1);
    expect(out.end).toBe(1);
  });

  it("says that it stopped only once it has, long before the wait is over", async () => {
    let cancelled: Promise<unknown> | undefined;
    const out = await started(["expires"], {
      waits: [60_000],
      onRetry: ({ home, planId, dbPath }) => {
        cancelled = Effect.runPromise(cancelDoPlan({ home, planId })).then(
          async ({ isCancelled }) => [
            isCancelled,
            await Effect.runPromise(isDriven(home, planId, dbPath)),
          ],
        );
      },
      after: () => cancelled,
    });
    expect(await cancelled).toEqual([true, false]);
    expect(out.drives).toHaveLength(1);
    expect(out.end).toBe(1);
  });

  it("is seen by its mark alone", async () => {
    const out = await started(["expires"], {
      between: ({ home, planId }) => Effect.runPromise(saveDoCancelled(home, planId)),
    });
    expect(out.drives).toHaveLength(1);
    expect(out.end).toBe(1);
  });
});

describe("what a drive says of its lease", () => {
  it("is kept with the plan, with the time", async () => {
    const out = await started(["expires", "suspends"]);
    expect(out.kept).toEqual([
      expect.objectContaining({
        event: "lease.late",
        lateMs: 31_000,
        lost: true,
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      }),
      expect.objectContaining({ event: "lease.retry", attempt: 1, of: 3 }),
    ]);
    expect(out.mode).toBe(0o600);
  });

  it("stops no run when it cannot be kept, and follows no link", async () => {
    const outside = realpathSync.native(mkdtempSync("/tmp/f-out-"));
    try {
      const target = join(outside, "target");
      writeFileSync(target, "");
      const out = await started(["expires", "suspends"], {
        before: (planDir) => symlinkSync(target, join(planDir, "lease.jsonl")),
      });
      expect(out.end).toBe(75);
      expect(readFileSync(target, "utf8")).toBe("");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
