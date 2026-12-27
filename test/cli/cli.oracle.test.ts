import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect } from "effect";
import { withTempDb } from "../support/harness.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

interface CliPlan {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly useTempDb?: boolean;
}

const plans: ReadonlyArray<CliPlan> = [
  { name: "version", args: ["--version"] },
  { name: "help-root", args: ["--help"] },
  { name: "help-plan", args: ["plan", "--help"] },
  { name: "help-doctor", args: ["doctor", "--help"] },
  { name: "help-simulate", args: ["simulate", "--help"] },
  { name: "plan-text", args: ["plan"] },
  { name: "plan-json", args: ["plan", "--json"] },
  { name: "doctor-ok-text", args: ["doctor"] },
  { name: "doctor-ok-json", args: ["doctor", "--json"] },
  { name: "doctor-fail-text", args: ["doctor", "--public"] },
  { name: "doctor-fail-json", args: ["doctor", "--public", "--json"] },
  { name: "simulate-text", args: ["simulate"] },
  {
    name: "simulate-json-db",
    args: ["simulate", "--json", "--run-id", "cli-oracle-1"],
    useTempDb: true,
  },
  { name: "simulate-bad-db", args: ["simulate", "--db", "/nonexistent-fcktory-xyz/bad.db"] },
];

const expectedOf = (name: string) => {
  switch (name) {
    case "version":
      return { ok: true, hasVersion: true };
    case "help-root":
      return { ok: true, hasDesc: true };
    case "help-plan":
    case "help-doctor":
    case "help-simulate":
      return { ok: true, hasFlagDesc: true };
    case "plan-text":
      return { ok: true, span: "fcktory.cli.plan", allLines: true, isJson: false };
    case "plan-json":
      return {
        ok: true,
        span: "fcktory.cli.plan",
        v: 1,
        entryNodeIds: ["design_a", "design_b", "design_shadow"],
        nodeCount: 10,
        isJson: true,
      };
    case "doctor-ok-text":
      return { ok: true, span: "fcktory.cli.doctor", hasOkBanner: true };
    case "doctor-ok-json":
      return { ok: true, span: "fcktory.cli.doctor", jsonOk: true, diagCount: 0 };
    case "doctor-fail-text":
      return { ok: false, span: "fcktory.cli.doctor", hasPublicErr: true, hasUserMsg: true };
    case "doctor-fail-json":
      return { ok: false, span: "fcktory.cli.doctor", jsonOk: false, hasDiag: true };
    case "simulate-text":
      return { ok: true, span: "fcktory.cli.simulate", allLines: true };
    case "simulate-json-db":
      return {
        ok: true,
        span: "fcktory.cli.simulate",
        runId: "cli-oracle-1",
        finalStatus: "completed",
        shipPort: "shipped",
        sseMatchesSnapshot: true,
      };
    case "simulate-bad-db":
      return { ok: false, span: "fcktory.cli.simulate", tag: "UserError" };
    default:
      return {};
  }
};

oracleProperty({
  id: "fcktory-cli",
  law: {
    statement:
      "runCli executes plan (text and --json GraphIR), doctor (exiting 0 when valid and failing with UserError when diagnostics are present, with text or --json output), simulate (running deterministic SQLite/SSE simulation in a temp or --db path with optional --run-id and failing cleanly on storage errors), and renders help descriptions.",
    authority: "M1 Phase 3 §1-3",
    limits: "Uses Console and Tracer capture over NodeServices.layer.",
  },
  histories: plans,
  label: (p) => p.name,
  model: (p) => expectedOf(p.name),
  driver: async (p, observe) => {
    try {
      const { invokeCli } = await import("../support/invoke-cli.ts");
      const invoke = (args: ReadonlyArray<string>) => Effect.runPromise(invokeCli(args));
      const ran = p.useTempDb
        ? await withTempDb((db) => invoke([...p.args, "--db", db]))
        : await invoke(p.args);
      const { ok, error, stdout: out, stderr: err, spans } = ran;
      const span = spans[0];

      switch (p.name) {
        case "version":
          observe("cli", { ok, hasVersion: out.includes("0.0.0") });
          break;
        case "help-root":
          observe("cli", {
            ok,
            hasDesc:
              out.includes("fcktory") &&
              out.includes("Next-generation custom pipeline") &&
              out.includes("Compile the pipeline DSL") &&
              out.includes("Statically analyze GraphIR") &&
              out.includes("Run deterministic zero-token pipeline simulation"),
          });
          break;
        case "help-plan":
          observe("cli", { ok, hasFlagDesc: out.includes("Emit machine-readable JSON output") });
          break;
        case "help-doctor":
          observe("cli", {
            ok,
            hasFlagDesc: out.includes("Check Cast against a public repository policy"),
          });
          break;
        case "help-simulate":
          observe("cli", {
            ok,
            hasFlagDesc:
              out.includes("Path to SQLite database file") &&
              out.includes("Explicit Run ID for the simulation"),
          });
          break;
        case "plan-text": {
          const lines = out.split("\n");
          observe("cli", {
            ok,
            span,
            allLines:
              lines.length === 7 &&
              lines[0] === "entry: design_a, design_b, design_shadow" &&
              lines[1] === "nodes: 10" &&
              lines[2] === "edges: 12" &&
              lines[3] === "loops: 2" &&
              lines[4] === "pars: 2" &&
              lines[5] === "maps: 1" &&
              lines[6]!.startsWith("digest: "),
            isJson: out.startsWith("{"),
          });
          break;
        }
        case "plan-json": {
          const parsed = JSON.parse(out) as {
            v: number;
            entryNodeIds: ReadonlyArray<string>;
            nodes: Record<string, unknown>;
          };
          observe("cli", {
            ok,
            span,
            v: parsed.v,
            entryNodeIds: parsed.entryNodeIds,
            nodeCount: Object.keys(parsed.nodes).length,
            isJson: true,
          });
          break;
        }
        case "doctor-ok-text":
          observe("cli", {
            ok,
            span,
            hasOkBanner: out.includes("doctor: OK (10 nodes, 0 diagnostics)"),
          });
          break;
        case "doctor-ok-json": {
          const parsed = JSON.parse(out) as { ok: boolean; diagnostics: ReadonlyArray<unknown> };
          observe("cli", { ok, span, jsonOk: parsed.ok, diagCount: parsed.diagnostics.length });
          break;
        }
        case "doctor-fail-text":
          observe("cli", {
            ok,
            span,
            hasPublicErr:
              err.split("\n").filter((l) => l.startsWith("[PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN]"))
                .length === 6,
            hasUserMsg: error !== undefined && error.message.includes("diagnostic(s)"),
          });
          break;
        case "doctor-fail-json": {
          const parsed = JSON.parse(out) as { ok: boolean; diagnostics: ReadonlyArray<unknown> };
          observe("cli", { ok, span, jsonOk: parsed.ok, hasDiag: parsed.diagnostics.length > 0 });
          break;
        }
        case "simulate-text": {
          const lines = out.split("\n");
          observe("cli", {
            ok,
            span,
            allLines:
              lines.length === 8 &&
              /^runId: sim-[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(lines[0]!) &&
              lines[1] === "status: completed" &&
              lines[2] === "shipPort: shipped" &&
              lines[3] === "asOfSeq: 212" && // D9 (W0c stage 0)
              lines[4] === "sseMatchesSnapshot: true" &&
              lines[5] === "supersededNodes: 14" &&
              lines[6] === "supersededGates: 2" &&
              lines[7] === "attestations: 7",
          });
          break;
        }
        case "simulate-json-db": {
          const parsed = JSON.parse(out) as {
            runId: string;
            finalStatus: string;
            shipPort: string;
            sseMatchesSnapshot: boolean;
          };
          observe("cli", {
            ok,
            span,
            runId: parsed.runId,
            finalStatus: parsed.finalStatus,
            shipPort: parsed.shipPort,
            sseMatchesSnapshot: parsed.sseMatchesSnapshot,
          });
          break;
        }
        case "simulate-bad-db":
          observe("cli", {
            ok,
            span,
            tag: error?._tag ?? "none",
          });
          break;
      }
    } catch (error) {
      observe("cli", { error: String(error) });
    }
  },
  check: (_p, trace, expected) =>
    differs("cli", "cli-outcome", valueAt(trace, "cli"), expected) ?? pass,
  owns: ["src/cli/cli.ts"],
});
