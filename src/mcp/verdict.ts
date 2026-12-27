import { type ReviewV1, takesFindings } from "../ir/findings.ts";
import { isAdvancingPort } from "../ir/ports.ts";
import { SUBMIT_PREFIX } from "./tool-name.ts";

/*
 * A review that names a grave flaw and yet says to go on (docs/design/m4-council-replay.md §3):
 * the submission is refused, so that the AI puts right the one or the other. Pure. The factory
 * never turns an answer round by itself.
 */

/** As many flaws as the words name. */
const NAMED = 5;

/** What the settings of the run make of a flaw from before the change. */
type Preexisting = "reject" | "note";

interface Mismatch {
  /** To the AI: which findings by their number alone, and what it can do. */
  readonly error: string;
  /**
   * To a person, if the review fails after it: what would else be lost with the answer. It
   * quotes nothing the AI wrote, a path neither: a secret the factory does not know may be in it.
   */
  readonly detail: string;
}

/**
 * What is wrong with `value`, which fits the schema of `port`, if it is a review that goes on in
 * spite of a flaw that the settings send back. None for a step with no port to say no by: all
 * its AI could do is to make less of the flaw.
 */
export const mismatchOf = (
  ports: Readonly<Record<string, Record<string, unknown>>>,
  port: string,
  value: unknown,
  preexisting: Preexisting,
): Mismatch | undefined => {
  const against = Object.keys(ports).filter(
    (name) => !isAdvancingPort(name) && takesFindings(ports[name]),
  );
  if (!isAdvancingPort(port) || !takesFindings(ports[port]) || against.length === 0)
    return undefined;
  const grave = (value as ReviewV1).findings.flatMap(({ severity, origin }, number) =>
    (severity === "blocker" || severity === "major") &&
    !(preexisting === "note" && origin === "preexisting")
      ? [{ severity, number }]
      : [],
  );
  if (grave.length === 0) return undefined;
  const named = grave.slice(0, NAMED);
  const left = grave.length - named.length;
  const more = left > 0 ? `, and ${left} more` : "";
  const counts = (["blocker", "major"] as const).flatMap((kind) => {
    const count = grave.filter(({ severity }) => severity === kind).length;
    return count === 0 ? [] : [`${kind} ${count} 件`];
  });
  return {
    error: `${named
      .map(({ severity, number }) => `findings[${number}] is "${severity}"`)
      .join(
        ", ",
      )}${more}: a review with such a finding does not go on by ${SUBMIT_PREFIX}${port}. Submit it by ${against
      .map((name) => `${SUBMIT_PREFIX}${name}`)
      .join(" or ")}. Only if you misjudged how grave it is, correct its severity instead.`,
    detail: `重い指摘（${counts.join("、")}）を挙げながら ${port} と答えた提出を断りました。番号は${
      left > 0 ? `（ほか ${left} 件）` : " "
    }${named.map(({ number }) => number).join(", ")}`,
  };
};
