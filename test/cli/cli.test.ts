import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { withTempDb } from "../support/harness.ts";
import { invokeCli } from "../support/invoke-cli.ts";

describe("fcktory CLI", () => {
  it.effect("renders descriptions in --help", () =>
    Effect.gen(function* () {
      const rootHelp = yield* invokeCli(["--help"]);
      expect(rootHelp.ok).toBe(true);
      expect(rootHelp.stdout).toContain("Next-generation custom pipeline");
      expect(rootHelp.stdout).toContain("Compile the pipeline DSL into pure JSON GraphIR");
      expect(rootHelp.stdout).toContain("Statically analyze GraphIR, Cast, and RepoPolicy");
      expect(rootHelp.stdout).toContain("Run deterministic zero-token pipeline simulation");

      const planHelp = yield* invokeCli(["plan", "--help"]);
      expect(planHelp.stdout).toContain("Emit machine-readable JSON output");
      const doctorHelp = yield* invokeCli(["doctor", "--help"]);
      expect(doctorHelp.stdout).toContain("Check Cast against a public repository policy");
      const simHelp = yield* invokeCli(["simulate", "--help"]);
      expect(simHelp.stdout).toContain("Path to SQLite database file");
    }),
  );

  it.effect("runs plan and plan --json", () =>
    Effect.gen(function* () {
      const text = yield* invokeCli(["plan"]);
      expect(text.ok).toBe(true);
      expect(text.spans).toContain("fcktory.cli.plan");
      expect(text.stdout).toContain("entry: design_a");
      expect(text.stdout).toContain("digest:");

      const json = yield* invokeCli(["plan", "--json"]);
      expect(json.ok).toBe(true);
      const parsed = JSON.parse(json.stdout) as { v: number; entryNodeIds: ReadonlyArray<string> };
      expect(parsed.v).toBe(1);
      expect(parsed.entryNodeIds).toEqual(["design_a", "design_b", "design_shadow"]);
    }),
  );

  it.effect("runs doctor in passing and failing (--public) modes", () =>
    Effect.gen(function* () {
      const okText = yield* invokeCli(["doctor"]);
      expect(okText.ok).toBe(true);
      expect(okText.spans).toContain("fcktory.cli.doctor");
      expect(okText.stdout).toContain("doctor: OK");

      const okJson = yield* invokeCli(["doctor", "--json"]);
      expect(okJson.ok).toBe(true);
      expect(JSON.parse(okJson.stdout)).toEqual({ ok: true, diagnostics: [] });

      const failText = yield* invokeCli(["doctor", "--public"]);
      expect(failText.ok).toBe(false);
      expect(failText.stderr).toContain("PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN");

      const failJson = yield* invokeCli(["doctor", "--public", "--json"]);
      expect(failJson.ok).toBe(false);
      const parsed = JSON.parse(failJson.stdout) as {
        ok: boolean;
        diagnostics: ReadonlyArray<unknown>;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.diagnostics.length).toBeGreaterThan(0);
    }),
  );

  it("runs simulate in temp db, explicit --db, and invalid --db path", async () => {
    const tempRes = await Effect.runPromise(invokeCli(["simulate"]));
    expect(tempRes.ok).toBe(true);
    expect(tempRes.spans).toContain("fcktory.cli.simulate");
    expect(tempRes.stdout).toContain("status: completed");
    expect(tempRes.stdout).toContain("sseMatchesSnapshot: true");

    await withTempDb(async (dbPath) => {
      const jsonRes = await Effect.runPromise(
        invokeCli(["simulate", "--json", "--db", dbPath, "--run-id", "cli-run-1"]),
      );
      expect(jsonRes.ok).toBe(true);
      const parsed = JSON.parse(jsonRes.stdout) as {
        runId: string;
        finalStatus: string;
        sseMatchesSnapshot: boolean;
        shipPort: string;
      };
      expect(parsed.runId).toBe("cli-run-1");
      expect(parsed.finalStatus).toBe("completed");
      expect(parsed.sseMatchesSnapshot).toBe(true);
      expect(parsed.shipPort).toBe("shipped");

      const secondRes = await Effect.runPromise(invokeCli(["simulate", "--json", "--db", dbPath]));
      expect(secondRes.ok).toBe(true);
      const parsed2 = JSON.parse(secondRes.stdout) as { runId: string; finalStatus: string };
      expect(parsed2.runId).not.toBe("cli-run-1");
      expect(parsed2.finalStatus).toBe("completed");
    });

    const badPath = join("/nonexistent-fcktory-dir-xyz", "sub", "bad.db");
    const errRes = await Effect.runPromise(invokeCli(["simulate", "--db", badPath]));
    expect(errRes.ok).toBe(false);
  }, 60_000);

  it("exits naturally from a real simulate --json subprocess", () => {
    const res = spawnSync(process.execPath, ["bin/fcktory.ts", "simulate", "--json"], {
      cwd: join(import.meta.dirname, "../.."),
      encoding: "utf8",
      // A cut for a hang only: a loaded machine took over 15 s to start Node, strip the
      // types and simulate, and the SIGTERM made the CLI end as interrupted (status 130).
      timeout: 60_000,
    });
    expect(res.signal).toBe(null);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { finalStatus: string };
    expect(parsed.finalStatus).toBe("completed");
  }, 90_000);
});
