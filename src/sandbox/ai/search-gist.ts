import { redactStrings } from "../claude/secret-scan.ts";

/**
 * What the event log keeps of a web search: the tool and what it looked for, on one line.
 * Redacted before control characters go and before it is cut: neither may hide a secret.
 */
export const searchGist = (
  name: string,
  words: unknown,
  knownSecrets: ReadonlyArray<string>,
): string =>
  typeof words === "string" && words.trim() !== ""
    ? `${name}: ${redactStrings(words, knownSecrets).replace(/[\p{Cc}\p{Cf}]+/gu, " ")}`.slice(
        0,
        80,
      )
    : name;
