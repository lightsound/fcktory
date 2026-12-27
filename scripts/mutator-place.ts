import { defineIgnorer } from "@mizchi/mutator";
import { mutationRefusal } from "./mutation-place.ts";

// `mutator` run by hand passes no gate of verify.ts, but it loads its plugins before anything else.
const refusal = /[\\/]mutator[\\/]dist[\\/]cli\.js$|[\\/]\.bin[\\/]mutator$/.test(
  process.argv[1] ?? "",
)
  ? mutationRefusal(process.platform)
  : undefined;
if (refusal !== undefined) throw new Error(refusal);

/** Ignores nothing: it is here for the check above. */
export default defineIgnorer({ name: "place", shouldIgnore: () => undefined });
