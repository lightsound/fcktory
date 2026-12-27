import { Effect, Layer } from "effect";
import { TestProber } from "../../src/do/find-tests.ts";

/** Has `do plan` find that every test of the settings passes, where no box can be opened. */
export const testsPass = Layer.succeed(TestProber, {
  probe: ({ tests }) => Effect.succeed(tests.map((test) => ({ test, status: "passed" as const }))),
});
