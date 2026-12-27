/**
 * The scan run right after `T_sealed` is fixed (invariant 8): the sealed
 * files must not carry credentials, and the run must not have touched the
 * protected paths (check configuration). Findings never repeat the secret.
 */
import { posix } from "node:path";

interface SealedFile {
  readonly path: string;
  readonly content: string;
}

interface ScanInput {
  /** Changed or added files of the sealed tree, as text. */
  readonly files: ReadonlyArray<SealedFile>;
  readonly changedPaths: ReadonlyArray<string>;
  readonly protectedPaths: ReadonlyArray<string>;
  /** Exact values the control plane knows are secret (vendor tokens, keys). */
  readonly knownSecrets: ReadonlyArray<string>;
  /**
   * The submitted port value (exec.sealing's output), scanned as its strings, keys
   * included, one per line, as written (audit 3a-3 N5): a refused one never reaches the
   * next AI's prompt or a ship. The broker has already logged it by then (exec.sealing).
   */
  readonly submission?: unknown;
}

/** Every string in a JSON value, keys included, in order; iterative (any depth). */
const stringsOf = (value: unknown): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const stack: Array<unknown> = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") found.push(next);
    else if (Array.isArray(next)) {
      // A loop, not a spread: a long array has more items than a call has arguments.
      for (const inner of next.toReversed()) stack.push(inner);
    } else if (typeof next === "object" && next !== null) {
      for (const [key, inner] of Object.entries(next).reverse()) stack.push(inner, key);
    }
  }
  return found;
};

/** The path a finding in the changed files' names gives. */
export const PATHS = "(paths)";

/** The path a finding in the submitted value names. */
export const SUBMISSION = "(submission)";

export type Finding =
  | { readonly kind: "secret"; readonly rule: string; readonly path: string; readonly line: number }
  | { readonly kind: "protected"; readonly path: string; readonly glob: string };

/** Whether a match is a secret: a look further than one pass of the pattern can see. */
type Accept = (found: string) => boolean;

// One of no fixed length is matched to its end: what is taken out is what a rule matched.
const WRITTEN: ReadonlyArray<readonly [string, RegExp, Accept?]> = [
  ["private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{80,})/],
  ["anthropic-key", /\bsk-ant-[a-z]{2,10}\d{2}-[A-Za-z0-9_-]{32,}/],
  ["openai-key", /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{40,}/],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["slack-token", /\bxox[abposr]-[0-9A-Za-z-]{20,}/],
  ["gcp-service-account", /"type"\s*:\s*"service_account"/],
  // An execution's MCP capability (audit 3a-5 B3): found by its prefix wherever it is
  // written, so no scan depends on knowing its value (a restart, a part without Secrets).
  ["fcktory-capability", /fck_cap_[A-Za-z0-9_-]{20,}/],
  // codex's login (M4-2b): the factory never reads its auth.json, so no value is known.
  // The forms are those of github.com/openai/codex at 3f7c6c3 (codex-rs/login/src). Each
  // search stays one pass over hostile text: a repeat never starts over inside its own run.
  //
  // token_data.rs: id_token and access_token are JWTs; auth/access_token.rs: so is an agent
  // identity. A signed one only (RFC 7519 §3), found from the dot before its claims.
  ["jwt", /(?<=eyJ[A-Za-z0-9_-]{10,})\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}/],
  // auth/access_token.rs: a personal access token starts with "at-". What follows is not
  // published: 32 characters or more, with a digit among the first, or a digit and a capital
  // anywhere, so no class name; never after "-", as in a slug ("a-look-at-node-26-…").
  [
    "codex-access-token",
    /(?<![A-Za-z0-9-])at-[A-Za-z0-9_-]{32,}/,
    (found) => /(?:^|_)at-[A-Za-z0-9_-]{0,31}[0-9]/.test(found) || hasDigitAndCapital(found),
  ],
  // OpenAI publishes no form for the refresh token. Other clients' public sources give three:
  // "rt_" (pkg.go.dev/github.com/idelchi/aura/pkg/auth/codex), "rt." and 211 characters in
  // all (github.com/fwdai/fletch/pull/885), and parts of 2, 1 and 191 characters measured on
  // one login (github.com/ghbmrk/agentOS/pull/2354). A digit and a capital, so no C name.
  [
    "codex-refresh-token",
    /(?<![A-Za-z0-9])(?:rt_[A-Za-z0-9_.-]{40,}|rt\.[A-Za-z0-9_.-]{160,})|[A-Za-z0-9_-]{2}\.[A-Za-z0-9_-]\.[A-Za-z0-9_-]{160,}/,
    (found) => hasDigitAndCapital(found),
  ],
  // auth/storage.rs (AuthDotJson), token_data.rs (TokenData): the fields of auth.json,
  // whatever their value looks like; the quotes may be escaped (JSON kept in a string).
  [
    "codex-auth-json",
    /"(?:access_token|refresh_token|id_token|personal_access_token|agent_private_key)\\*"\s*:\s*\\*"[A-Za-z0-9._~+/=-]{32,}/,
  ],
];

/** What a rule asks for right before a token, so that it is no part of a word. */
const START = /^(?:\\b|\(\?<!\[[^\]]*\]\))/;

/**
 * Letters that are of no word: the end of what a terminal is told (ECMA-48 §5.4; a colour also
 * with its escape character spelt out or lost), or of a line's end or a tab as text has it. The
 * token right after one is found too (M4 audit S8-1).
 */
const AFTER = String.raw`(?<=\x1b\[[0-?]*[ -/]*[@-~]|\[[0-9;:]*m|\\[nrt])`;

const RULES = WRITTEN.map(
  ([name, rule, accept]) =>
    [
      name,
      new RegExp(rule.source.replace(START, (before) => `(?:${before}|${AFTER})`)),
      accept,
    ] as const,
);

/**
 * A private key as it is taken out of a text: all of it, and not its first line alone as the
 * scan needs. Its last line is the one with the same words; without that one, whole, nobody can
 * tell where the key ends, so all that follows goes with it.
 */
export const WHOLE_KEY =
  /-----BEGIN ((?:[A-Z]+ )*)PRIVATE KEY-----(?:[\s\S]*?-----END \1PRIVATE KEY-----|[\s\S]*)/g;

const TAKEN_OUT = RULES.map(
  ([name, rule, accept]) => [name === "private-key" ? WHOLE_KEY : rule, accept] as const,
);

const hasDigitAndCapital = (text: string): boolean => /[0-9]/.test(text) && /[A-Z]/.test(text);

/** Every secret `pattern` finds in `text`, in order; one it leaves alone is passed over whole. */
const matchesOf = function* (text: string, pattern: RegExp, accept: Accept = () => true) {
  for (const match of text.matchAll(new RegExp(pattern.source, "g")))
    if (accept(match[0])) yield match;
};

/**
 * `text` with every match of the secret rules replaced by "…" (audit 3a-3 B1): what
 * the event log may keep of a box's words, such as an activity's gist.
 */
export const redactSecrets = (text: string): string =>
  TAKEN_OUT.reduce(
    (kept, [rule, accept = () => true]) =>
      kept.replace(new RegExp(rule.source, "g"), (found) => (accept(found) ? "…" : found)),
    text,
  );

const MIN_KNOWN = 12;

/**
 * Runs of control and format characters: they can hide a secret from a pattern (audit 3a-3
 * B1). By code point: some are two UTF-16 units, as U+E0020 is (M4-2b audit Opus R2-B1).
 */
export const HIDING = /[\p{Cc}\p{Cf}]+/gu;

/** The same, each with the rest of what it tells a terminal: a colour within a token (S8-1). */
export const TOLD = new RegExp(String.raw`(?:\x1b\[[0-?]*[ -/]*[@-~]|[\p{Cc}\p{Cf}])+`, "gu");

/**
 * The rules for a text whose hiding characters were taken out, without the word boundary
 * after them: a word that followed a newline would hide the end (M4-2b audit Opus R2-N1).
 */
const OPEN_ENDED = TAKEN_OUT.map(
  ([rule, accept = () => true]) => [new RegExp(rule.source.replace(/\\b$/, "")), accept] as const,
);

/**
 * The rules that ask for a word boundary before them, without it, tried only where a hiding character
 * was taken out: what it stood between (a word, a newline, a token) then touches. The other
 * rules need no second look, and "jwt" would look back over the whole run at each place.
 */
const UNBOUNDED = WRITTEN.flatMap(([, rule, accept = () => true]) => {
  const open = rule.source.replace(START, "");
  return open === rule.source ? [] : [[new RegExp(open.replace(/\\b$/, ""), "y"), accept] as const];
});

/** Every piece of 12 characters of the known secrets: one cut to fit is found by them too. */
const piecesOf = (knownSecrets: ReadonlyArray<string>): ReadonlySet<string> => {
  const pieces = new Set<string>();
  for (const secret of knownSecrets)
    for (let end = MIN_KNOWN; end <= secret.length; end += 1)
      pieces.add(secret.slice(end - MIN_KNOWN, end));
  return pieces;
};

/**
 * `text` with each secret in it replaced by what `mark` makes of it, and the rest as it was.
 * Looked for in the text as written and with its hiding characters taken out (M4-2b
 * audit Opus B1): a token right after a newline is seen only in the first, one split by a
 * zero-width space only in the second. Where a terminal is told something, once more without
 * all of that: a letter of it may be the token's own, so this look only adds to the others.
 */
const redactText = (
  text: string,
  pieces: ReadonlySet<string>,
  mark: (found: string) => string,
): string => {
  const secret = new Uint8Array(text.length);
  const look = (
    seen: string,
    /** Where a character of `seen` is in `text`. */
    placeOf: (at: number) => number,
    rules: Iterable<readonly [RegExp, Accept?]>,
  ) => {
    const found = (start: number, length: number) =>
      secret.fill(1, placeOf(start), placeOf(start + length - 1) + 1);
    for (let end = MIN_KNOWN; end <= seen.length; end += 1)
      if (pieces.has(seen.slice(end - MIN_KNOWN, end))) found(end - MIN_KNOWN, MIN_KNOWN);
    for (const [rule, accept] of rules)
      for (const match of matchesOf(seen, rule, accept)) found(match.index, match[0].length);
  };
  look(text, (at) => at, TAKEN_OUT);
  for (const hiding of text.includes("\x1b[") ? [HIDING, TOLD] : [HIDING]) {
    const hidden = [...text.matchAll(hiding)];
    if (hidden.length === 0) continue;
    let plain = "";
    /** Where each UTF-16 unit of `plain` is in `text`. */
    const places = new Uint32Array(text.length);
    /** Where in `plain` something was taken out just before. */
    const gaps: Array<number> = [];
    let from = 0;
    const keep = (to: number) => {
      for (let at = from; at < to; at += 1) places[plain.length + at - from] = at;
      plain += text.slice(from, to);
    };
    for (const { index, 0: taken } of hidden) {
      keep(index);
      from = index + taken.length;
      gaps.push(plain.length);
    }
    keep(text.length);
    const placeOf = (at: number) => places[at]!;
    look(plain, placeOf, OPEN_ENDED);
    for (const [rule, accept] of UNBOUNDED) {
      // A match is passed over whole, so a long run is read once.
      let end = 0;
      for (const at of gaps) {
        if (at < end) continue;
        rule.lastIndex = at;
        const match = rule.exec(plain);
        if (match === null) continue;
        end = at + match[0].length;
        if (accept(match[0])) secret.fill(1, placeOf(at), placeOf(end - 1) + 1);
      }
    }
  }
  let kept = "";
  for (let at = 0; at < text.length;) {
    const next = secret.indexOf(1 - secret[at]!, at);
    const end = next === -1 ? text.length : next;
    const run = text.slice(at, end);
    kept += secret[at] === 1 ? mark(run) : run;
    at = end;
  }
  return kept;
};

/**
 * `value` with every secret in its strings and its objects' keys replaced by "…" (M4-2b):
 * a piece of a known one (12 characters or more) or a match of the secret rules. What the
 * box executor lets out of any adapter's observations; without a secret, it is unchanged.
 */
export const redactStrings = <T>(value: T, knownSecrets: ReadonlyArray<string>): T => {
  const pieces = piecesOf(knownSecrets);
  const redact = (text: string) => redactText(text, pieces, () => "…");
  const walk = (inner: unknown): unknown => {
    if (typeof inner === "string") return redact(inner);
    if (Array.isArray(inner)) return inner.map(walk);
    if (typeof inner !== "object" || inner === null) return inner;
    return Object.fromEntries(
      Object.entries(inner).map(([key, field]) => [redact(key), walk(field)]),
    );
  };
  return walk(value) as T;
};

/**
 * `text` without its control and format characters, nor the secrets they stood beside or
 * within. An Anthropic token is left to the caller, which names what it was.
 */
export const withoutHiding = (text: string): string => {
  const strip = (part: string) => part.replace(HIDING, "");
  return strip(
    redactText(text, new Set(), (found) => (strip(found).startsWith("sk-ant-") ? found : "…")),
  );
};

/** Hits of one rule in one file that are reported; one is enough to refuse a seal. */
const MAX_HITS = 64;

/** The 1-based line of `index` in `text`. */
const lineOf = (text: string, index: number): number => lineCounter(text)(index);

/**
 * Lines of increasing indexes in `text`, counting each newline once: the hits of one
 * search come in order, so a file costs one pass however many hits it has.
 */
const lineCounter = (text: string) => {
  let line = 1;
  let scanned = 0;
  return (index: number): number => {
    for (; scanned < index; scanned += 1) if (text.charCodeAt(scanned) === 10) line += 1;
    return line;
  };
};

const escape = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/**
 * `*` and `?` stay within one path segment; `**` followed by a slash, a trailing
 * slash plus `**`, and any other `**` (a lone one matches every path) span segments.
 */
export const matchGlob = (
  glob: string,
  path: string,
  options?: { readonly ignoreCase?: boolean },
): boolean => {
  const source = glob
    .split(/(\*\*\/|\/\*\*$|\*\*|\*|\?)/)
    .map((part) => {
      if (part === "**/") return "(?:[^/]+/)*";
      if (part === "/**") return "/[\\s\\S]+";
      if (part === "**") return "[\\s\\S]*";
      if (part === "*") return "[^/]*";
      if (part === "?") return "[^/]";
      return escape(part);
    })
    .join("");
  return new RegExp(`^${source}$`, options?.ignoreCase === true ? "iu" : "").test(path);
};

/**
 * Whether an entry of `protectedPaths` protects `path`: it matches the path or a folder
 * above it. Empty and `.` segments say nothing (`./x`, `x/`); an entry of nothing else
 * protects every path. Two readings, either is enough: `matchGlob`, where `[id]` is a name,
 * and Node's, where `{ts,js}` and `[jt]` are choices (on a Mac, in any letter case).
 * Only Node's is asked of each folder above: its `**` passes over names that begin with a
 * dot, and asking it is quick, where `matchGlob` on a deep path is not.
 */
export const protects = (
  entry: string,
  path: string,
  options?: { readonly ignoreCase?: boolean },
): boolean => {
  const fold = (text: string) => (options?.ignoreCase === true ? text.toLowerCase() : text);
  const glob = entry
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
  // As written too: dropping a segment may change what `**` before it matches.
  if (glob === "" || matchGlob(entry, path, options)) return true;
  if (glob !== entry && matchGlob(glob, path, options)) return true;
  if (matchGlob(`${glob}/**`, path, options)) return true;
  // A choice's own `./` and `/` say nothing either; as written too, for `{a/,b/}c`.
  const cleaned = glob.replace(/(?<=[{,])\.\/|\/(?=[,}])/g, "");
  const globs = [...new Set([glob, cleaned])].map(fold);
  return fold(path)
    .split("/")
    .some((_, index, segments) => {
      const above = segments.slice(0, index + 1).join("/");
      return globs.some((choice) => posix.matchesGlob(above, choice));
    });
};

/**
 * A submitted value as a file to search (empty without one): the JSON text first (a service
 * account written as the value's own structure), then every string as written, keys
 * included (review #8, audit 3a-4 B2).
 */
export const submissionFile = (submission: unknown): SealedFile => ({
  path: SUBMISSION,
  content: [JSON.stringify(submission), ...stringsOf(submission)].join("\n"),
});

/** Every secret in `files`: a known one of 12 characters or more, or a match of the rules. */
const secretsIn = (files: ReadonlyArray<SealedFile>, knownSecrets: ReadonlyArray<string>) => {
  const known = knownSecrets.filter((secret) => secret.length >= MIN_KNOWN);
  const single = known.filter((secret) => !secret.includes("\n"));
  // A secret that spans lines (a PEM key) is found where it starts, once.
  const multiline = known.filter((secret) => secret.includes("\n"));
  const spanning = files.flatMap((file) =>
    multiline.flatMap((secret) => {
      const at = file.content.indexOf(secret);
      if (at === -1) return [];
      return [
        {
          kind: "secret" as const,
          rule: "known-secret",
          path: file.path,
          line: lineOf(file.content, at),
        },
      ];
    }),
  );
  const secrets = files.flatMap((file) => {
    // Audit 3a-4 B4: the whole content is searched, never split into lines; only a hit
    // gets its line counted, so a file of empty lines costs one pass per rule.
    const hits = new Map<number, Set<number>>();
    const hit = (line: number, rule: number) => {
      const rules = hits.get(line) ?? new Set<number>();
      rules.add(rule);
      hits.set(line, rules);
    };
    RULES.forEach(([, pattern, accept], rule) => {
      const lines = lineCounter(file.content);
      let found = 0;
      for (const match of matchesOf(file.content, pattern, accept)) {
        hit(lines(match.index), rule);
        found += 1;
        if (found === MAX_HITS) break;
      }
    });
    for (const secret of single) {
      const lines = lineCounter(file.content);
      let at = file.content.indexOf(secret);
      for (let found = 0; at !== -1 && found < MAX_HITS; found += 1) {
        hit(lines(at), RULES.length);
        at = file.content.indexOf(secret, at + secret.length);
      }
    }
    return [...hits.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([line, rules]) =>
        // Rules were searched in order, so each line's set is already in rule order.
        [...rules].map((rule) => ({
          kind: "secret" as const,
          rule: rule === RULES.length ? "known-secret" : RULES[rule]![0],
          path: file.path,
          line,
        })),
      );
  });
  return [...secrets, ...spanning];
};

export const scanSealed = (input: ScanInput): ReadonlyArray<Finding> => [
  ...secretsIn(
    [
      ...input.files,
      // A name can carry a secret as well as a content (review #4, audit 3a-4 B1).
      { path: PATHS, content: input.changedPaths.join("\n") },
      submissionFile(input.submission),
    ],
    input.knownSecrets,
  ),
  ...input.changedPaths.flatMap((path) => {
    const glob = input.protectedPaths.find((candidate) => protects(candidate, path));
    return glob === undefined ? [] : [{ kind: "protected" as const, path, glob }];
  }),
];

/**
 * The broker's screen of a submission before the store takes it (3a-5, review #3 and #9):
 * what `scanSealed` would find in the value, as words for the AI naming each kind of
 * secret once, never the value. A refused value never reaches exec.sealing, the events
 * nor the SSE.
 */
export const screenSubmission = (
  value: unknown,
  knownSecrets: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const rules = new Set(
    secretsIn([submissionFile(value)], knownSecrets).map((finding) => finding.rule),
  );
  return [...rules]
    .sort()
    .map((rule) => `the submission carries a credential (${rule}); remove it and submit again`);
};
