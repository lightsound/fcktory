/**
 * Whether `value`, whatever a manuscript holds, is the same JSON as `known`, a form of the
 * factory's own, in any order of keys. It goes no deeper than `known` does, so a value nested
 * without end cannot end the process (canonicalJson of one would).
 */
export const sameJson = (value: unknown, known: unknown): boolean => {
  if (typeof known !== "object" || known === null) return value === known;
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value) !== Array.isArray(known)) return false;
  const keys = Object.keys(known);
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) =>
      sameJson((value as Record<string, unknown>)[key], (known as Record<string, unknown>)[key]),
    )
  );
};
