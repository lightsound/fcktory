import { Cause, Effect } from "effect";
import { inline } from "../../surface/name.ts";
import {
  type Finding,
  HIDING,
  PATHS,
  redactStrings,
  SUBMISSION,
  submissionFile,
  TOLD,
} from "../claude/secret-scan.ts";

/*
 * Where the secret is that a submission was refused for, for its owner (docs/design/m2-sandbox.md
 * §11-1). An AI chose the names: none is told that may hold a secret itself, and nothing of what
 * is in a file ever is. Whatever goes wrong here changes the words alone, never the refusal.
 */

type Finds = (texts: Iterable<Uint8Array>) => Effect.Effect<boolean, unknown>;
type Place = Pick<Extract<Finding, { readonly kind: "secret" }>, "path" | "rule"> & {
  readonly line?: number;
};
interface Text {
  readonly path: string;
  readonly bytes: () => Uint8Array;
}

/** So many are named, in the characters the log keeps (`lineOf`) less those of "、ほか N 件". */
const NAMED = 5;
const TOLD_CHARS = 480;
const NAME_CHARS = 60;
const LOCATE_MS = 30_000;
const UNKNOWN = "秘密らしいものが見つかりました。場所は分かりません";

/** All a box may have written a secret in, as bytes: the files' contents hold one per character. */
export const textsOf = (
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
  changedPaths: ReadonlyArray<string>,
  submission: unknown,
): ReadonlyArray<Text> => [
  ...files.map(({ path, content }) => ({ path, bytes: () => Buffer.from(content, "latin1") })),
  { path: PATHS, bytes: () => Buffer.from(changedPaths.join("\n")) },
  { path: SUBMISSION, bytes: () => Buffer.from(submissionFile(submission).content) },
];

export const bytesOf = function* (texts: ReadonlyArray<Text>) {
  for (const { bytes } of texts) yield bytes();
};

/** Which of `texts`, one of which has a secret, have one: each half is searched, and its halves. */
const locate = (texts: ReadonlyArray<Text>, finds: Finds): Effect.Effect<Array<Text>, unknown> =>
  Effect.gen(function* () {
    if (texts.length <= 1) return [...texts];
    const middle = Math.ceil(texts.length / 2);
    const found: Array<Text> = [];
    for (const half of [texts.slice(0, middle), texts.slice(middle)])
      if (yield* finds(bytesOf(half))) found.push(...(yield* locate(half, finds)));
    return found;
  });

/** A name as it is shown, its end alone where that is too long: cut before anything is escaped. */
const shortly = (path: string): string => {
  const letters = Array.from(path);
  for (let from = 0; ; from += 1) {
    const shown = inline(from === 0 ? path : `…${letters.slice(from).join("")}`);
    if (shown.length <= NAME_CHARS) return shown;
  }
};

const wordsOf = (
  places: ReadonlyArray<Place>,
  finds: Finds,
  knownSecrets: ReadonlyArray<string>,
): Effect.Effect<string, unknown> =>
  Effect.gen(function* () {
    // The first in a file is enough to find the others by.
    const byPath = new Map<string, { readonly line?: number; readonly rules: Set<string> }>();
    for (const { path, rule, ...at } of places) {
      const had = byPath.get(path) ?? { ...at, rules: new Set() };
      had.rules.add(rule);
      byPath.set(path, had);
    }
    if (byPath.size === 0) return UNKNOWN;
    const shown = [...byPath].slice(0, NAMED);
    const names = shown.map(([path]) => path);
    // As they are, and without what may hide a secret from the search.
    const plain = [HIDING, TOLD].flatMap((hiding) => names.map((name) => name.replace(hiding, "")));
    const hides = yield* finds([Buffer.from([...names, ...plain].join("\n"))]);
    const nameOf = (path: string) => {
      if (path === PATHS) return "ファイル名";
      if (path === SUBMISSION) return "報告の文章";
      if (hides || redactStrings(path, knownSecrets) !== path) return "（名前を出せないファイル）";
      return shortly(path);
    };
    let said = `秘密らしいもの ${byPath.size} 件: `;
    let told = 0;
    for (const [path, { line, rules }] of shown) {
      const isFile = path !== PATHS && path !== SUBMISSION;
      const at = isFile && line !== undefined ? `:${line}` : "";
      const next = `${told === 0 ? "" : "、"}${nameOf(path)}${at}（${[...rules].join("・")}）`;
      if (said.length + next.length > TOLD_CHARS) break;
      said += next;
      told += 1;
    }
    return told === byPath.size ? said : `${said}、ほか ${byPath.size - told} 件`;
  });

const orUnknown = (words: Effect.Effect<string, unknown>): Effect.Effect<string> =>
  words.pipe(
    Effect.timeoutOrElse({ duration: LOCATE_MS, orElse: () => Effect.succeed(UNKNOWN) }),
    // A run that is cancelled is no search that failed.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(UNKNOWN),
    ),
  );

/** In words, where our own rules found a secret. */
export const whereFound = (
  findings: ReadonlyArray<Finding>,
  finds: Finds,
  knownSecrets: ReadonlyArray<string>,
): Effect.Effect<string> =>
  orUnknown(
    wordsOf(
      findings.filter((finding) => finding.kind === "secret"),
      finds,
      knownSecrets,
    ),
  );

/** The same of gitleaks, which says only that there is one: searched again, part by part. */
export const whereSearched = (
  texts: ReadonlyArray<Text>,
  finds: Finds,
  knownSecrets: ReadonlyArray<string>,
): Effect.Effect<string> =>
  orUnknown(
    Effect.flatMap(locate(texts, finds), (found) =>
      wordsOf(
        found.map(({ path }) => ({ path, rule: "gitleaks" })),
        finds,
        knownSecrets,
      ),
    ),
  );
