import { basename, posix } from "node:path";
import { bunMode, vitestMode } from "../tools/check-outcome.ts";
import { programPath } from "../tools/deps/bun-lock.ts";

/*
 * What a repository may be checked with, read from its package.json, CI workflows and settings
 * files and nothing run (docs/design/do-command.md, stage 6 ⑥). A candidate is a tool that is
 * known here, or a script of the repository's own that its checks or its CI call; all else is
 * named and left alone.
 */

export interface CheckCandidate {
  readonly kind: "check" | "test" | "fix";
  readonly id: string;
  readonly label: string;
  /** As its owner writes it. */
  readonly shown: string;
  /** As a box runs it; without one `why` says what is in the way, or its package is not found. */
  readonly run?: readonly [string, ...Array<string>];
  readonly why?: string;
  readonly failCodes?: ReadonlyArray<number>;
  readonly inCi: boolean;
}

type Known = Pick<CheckCandidate, "kind" | "id" | "label" | "failCodes">;

/** The commands of a line of a shell, or none where it is more than words joined by `&&`. */
const commandsOf = (line: string): ReadonlyArray<ReadonlyArray<string>> | undefined => {
  const commands: Array<Array<string>> = [[]];
  let word: string | undefined;
  let quote = "";
  const end = () => {
    if (word !== undefined) commands.at(-1)!.push(word);
    word = undefined;
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (quote === '"' && "$`\\".includes(c)) return undefined;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === " " || c === "\t") end();
    else if (c === "&" && line[i + 1] === "&") {
      end();
      commands.push([]);
      i += 1;
    } else if (/[;&|<>`$(){}*?[\]\\~#]|\p{Cc}/u.test(c)) return undefined;
    else word = `${word ?? ""}${c}`;
  }
  end();
  return quote === "" && commands.every(([first]) => first !== undefined && !/^\w+=/.test(first))
    ? commands
    : undefined;
};

/** `words` as a shell would take them: no two commands are written the same. */
const written = (words: ReadonlyArray<string>): string =>
  words
    .map((word) =>
      /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`,
    )
    .join(" ");

/** What has a tool change what it looks at, by any name of it: `--fix-suggestions`, `--write`. */
const isFixing = (args: ReadonlyArray<string>) =>
  args.some((arg) => /^--(?:fix|write|apply)(?![a-z])/i.test(arg) && !arg.endsWith("=false"));
/** And what it goes by: snapshots, baselines, what is let pass. */
const isUpdating = (args: ReadonlyArray<string>) =>
  args.some((arg) => /^(?:-u$|-u=|--(?:update|save|suppress|prune))/i.test(arg));

const has = (args: ReadonlyArray<string>, ...flags: ReadonlyArray<string>): boolean =>
  args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));

const LINT: Known = { kind: "check", id: "lint", label: "lint" };
const TIDY: Known = { kind: "check", id: "format_check", label: "整形の確認" };
const FORMAT: Known = { kind: "fix", id: "format", label: "整形" };
const TEST: Known = { kind: "test", id: "test", label: "テスト" };
const UNUSED: Known = { kind: "check", id: "dead_code", label: "使われていないコード" };
const lint = (args: ReadonlyArray<string>): Known =>
  isFixing(args) ? { kind: "fix", id: "lint_fix", label: "lint の自動修正" } : LINT;
const types = (args: ReadonlyArray<string>): Known | undefined => {
  if (has(args, "-w", "-b", "--build")) return undefined;
  const project = args[args.findIndex((arg) => arg === "-p" || arg === "--project") + 1];
  const of = has(args, "-p", "--project") ? project : undefined;
  const which = of === undefined ? "" : (/^tsconfig\.(.+)\.json$/.exec(basename(of))?.[1] ?? of);
  const label = `型チェック${which === "" ? "" : `（${which}）`}`;
  return { kind: "check", id: "typecheck", label, failCodes: [1, 2] };
};
const FALLOW: Readonly<Record<string, Known>> = {
  "": { kind: "check", id: "fallow", label: "fallow の全部" },
  "dead-code": UNUSED,
  dupes: { kind: "check", id: "dupes", label: "コードの重複" },
  health: { kind: "check", id: "health", label: "コードの複雑さ" },
  security: { kind: "check", id: "security", label: "危ない書き方" },
  audit: { kind: "check", id: "audit", label: "変わった所の診断" },
};

/** What each tool is there for by the way it is called, if it judges or puts in order. */
const TOOLS: Readonly<Record<string, (args: ReadonlyArray<string>) => Known | undefined>> = {
  biome: (args) => {
    if (args[0] === "format") return has(args, "--write", "--fix") ? FORMAT : TIDY;
    return ["check", "lint", "ci"].includes(args[0]!) ? lint(args) : undefined;
  },
  eslint: lint,
  oxlint: lint,
  stylelint: lint,
  prettier: (args) => {
    if (has(args, "--write", "-w")) return FORMAT;
    return has(args, "--check", "-c", "--list-different", "-l") ? TIDY : undefined;
  },
  oxfmt: (args) => (has(args, "--check", "--list-different") ? TIDY : FORMAT),
  tsc: types,
  tsgo: types,
  vitest: (args) => (args[0] === "run" ? TEST : undefined),
  vp: ([sub, ...args]) => {
    if (sub === "test") return args[0] === "run" ? TEST : undefined;
    if (sub === "fmt") return has(args, "--check") ? TIDY : FORMAT;
    return sub === "lint" || sub === "check" ? lint(args) : undefined;
  },
  fallow: ([sub = ""]) => {
    const name = sub.startsWith("-") ? "" : sub;
    return Object.hasOwn(FALLOW, name) ? FALLOW[name] : undefined;
  },
  knip: () => UNUSED,
  "import-lint": () => ({ kind: "check", id: "import_lint", label: "import の決まり" }),
  "react-doctor": () => ({ kind: "check", id: "react_doctor", label: "React の診断" }),
};
/** Of any tool: it does not end, writes a report, or judges nothing. */
const NO_CHECK = ["--watch", "--coverage", "--init", "--help", "--version", "--update-snapshots"];

const wordsIn = (words: string) => new RegExp(`(?<![a-z])(?:${words})(?![a-z])`);
/** What a script of the repository's own is called where it checks something. */
const CHECKS = wordsIn(
  "checks?|lint|tests?|typecheck|types|verify|ci|fmt|format|unit|unused|knip|audit",
);
/** And where it fetches, publishes, makes, or stays: never tried, whoever calls it. */
const OTHER = new RegExp(
  `deploy|publish|release|install|upload|download|migrat|generat|codegen|compile|${
    wordsIn(
      "(?:pre|post|re)?(?:push|login|fetch|ensure|setup|vendor|seed|bump|build|dev|start|serve|watch|preview|clean|bench)",
    ).source
  }`,
);
/** `name` in small letters, with its words apart: `checkAndPush`. */
const apart = (name: string) => name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase();
const isCheckName = (name: string) => CHECKS.test(apart(name));
const isOtherName = (name: string) => OTHER.test(apart(name));
const isFile = (word: string) => /\.[cm]?[jt]sx?$/.test(word);

/** How far a repository's scripts are followed; no honest one is near. */
const MOST = { looks: 2_000, deep: 60, found: 100, letters: 10_000 };

interface Place {
  /** The script it is in, and whether that is this command alone. */
  readonly script?: string;
  readonly alone: boolean;
  /** Called by a check, or by CI. */
  readonly held: boolean;
  readonly inCi: boolean;
  readonly within: ReadonlyArray<string>;
}

export const collectChecks = (from: {
  readonly packageJson: string | undefined;
  readonly lockfile: string | undefined;
  readonly paths: ReadonlyArray<string>;
  /** The texts of the CI's workflows. */
  readonly workflows: ReadonlyArray<string>;
}): {
  readonly found: ReadonlyArray<CheckCandidate>;
  readonly left: ReadonlyArray<string>;
  /** There was more than is looked at. */
  readonly isCut: boolean;
} => {
  const scripts = scriptsIn(from.packageJson);
  const files = new Set(from.paths);
  const found = new Map<string, CheckCandidate>();
  const gave = new Set<string>();
  const unknown = new Set<string>();
  const places = new Map<string, string | undefined>();
  let looks = 0;
  let deep = 0;
  let isCut = false;
  const isSpent = () => looks >= MOST.looks || found.size >= MOST.found;

  const add = (one: CheckCandidate): true => {
    const key = one.shown;
    const before = found.get(key);
    if (before === undefined) found.set(key, one);
    else if (one.inCi) found.set(key, { ...before, inCi: true });
    return true;
  };

  /** Whether anything came of the script `name`, called with `more`. */
  const enter = (name: string, more: ReadonlyArray<string>, at: Place): boolean => {
    if (isOtherName(name) || at.within.includes(name)) return false;
    if (isSpent() || scripts.get(name)!.length > MOST.letters) {
      isCut = true;
      return false;
    }
    const commands = commandsOf(scripts.get(name)!);
    const held = at.held || isCheckName(name);
    if (commands === undefined) {
      const shown = scripts.get(name)!;
      const why = "`&&` のほかに、シェルの書き方（パイプ・環境変数など）を使っています";
      const id = name;
      if (!isCheckName(name) || isOtherName(shown)) return false;
      gave.add(name);
      return add({ kind: "check", id, label: name, shown, why, inCi: at.inCi });
    }
    const alone = commands.length === 1;
    if (more.length > 0 && !alone) return false;
    const within = [...at.within, name];
    const results = commands.map((command) =>
      look([...command, ...more], { script: name, alone, held, inCi: at.inCi, within }),
    );
    const isGiving = results.includes(true);
    if (isGiving) {
      gave.add(name);
      if (held)
        for (const [i, command] of commands.entries())
          if (!results[i] && command[0] !== "cd" && !isCall(command)) unknown.add(written(command));
    }
    return isGiving;
  };
  const isCall = (command: ReadonlyArray<string>) => command.some((word) => scripts.has(word));

  const look = (command: ReadonlyArray<string>, at: Place): boolean => {
    if (isSpent() || deep >= MOST.deep) {
      isCut = true;
      return false;
    }
    looks += 1;
    deep += 1;
    const isGiving = lookIn(command, at);
    deep -= 1;
    return isGiving;
  };

  const lookIn = (command: ReadonlyArray<string>, at: Place): boolean => {
    const [first = "", ...rest] = command;
    if (["bun", "npm", "pnpm", "yarn"].includes(first)) {
      const words = rest.filter((word) => word !== "--bun");
      const [verb = "", ...others] = words;
      if (verb.startsWith("-") || (verb === "run" && others[0]?.startsWith("-"))) {
        const name = words.findLast((word) => !word.startsWith("-") && isCheckName(word));
        if (name === undefined || isOtherName(name) || !(at.held || at.alone)) return false;
        const why = "ワークスペースの中の script は、まだ動かせません";
        const shown = written(command);
        const label = /type/.test(name) ? "型チェック" : name;
        return add({ kind: "check", id: name, label, shown, why, inCi: at.inCi });
      }
      if (verb === "x" || verb === "exec") return look(others, at);
      const [name = "", ...given] = verb === "run" ? others : words;
      const more = given[0] === "--" ? given.slice(1) : given;
      if (first === "bun" && verb === "test") return tool("bun", words, TEST, at);
      if (scripts.has(name)) return enter(name, more, at);
      if (first === "bun" && isFile(name)) return own("bun", name, more, at);
      return verb === "run" || first === "pnpm" || first === "yarn"
        ? look([name, ...more], at)
        : false;
    }
    if (first === "bunx" || first === "npx") {
      const from = rest.findIndex((word) => !word.startsWith("-"));
      return from >= 0 && look(rest.slice(from), at);
    }
    if (first === "node" && isFile(rest[0] ?? "")) return own("node", rest[0]!, rest.slice(1), at);
    const known = Object.hasOwn(TOOLS, first) ? TOOLS[first]!(rest) : undefined;
    return known !== undefined && tool(first, rest, known, at);
  };

  const tool = (name: string, given: ReadonlyArray<string>, known: Known, at: Place): boolean => {
    // How a CI has it print makes it no other check.
    const args = given.filter(
      (arg, i) =>
        arg !== "--format=github" &&
        !(arg === "--format" && given[i + 1] === "github") &&
        !(arg === "github" && given[i - 1] === "--format"),
    );
    if (has(args, ...NO_CHECK) || isUpdating(args) || !(at.held || at.alone)) return false;
    // Changes nothing, and does not fail for what it would change.
    if (args.some((arg) => arg.endsWith("-dry-run"))) return false;
    if (known.kind !== "fix" && isFixing(args)) return false;
    const shown = written([name, ...args]);
    if (from.lockfile !== undefined && name !== "bun" && !places.has(name))
      places.set(name, programPath(from.lockfile, name));
    const path = places.get(name);
    const run =
      name === "bun"
        ? ([name, ...args] as const)
        : path === undefined
          ? undefined
          : (["node", path, ...args] as const);
    // One that ends well with no test run is no test: only those that are counted are.
    if (known.kind === "test" && run !== undefined) {
      const { mode } = name === "bun" ? bunMode(args) : vitestMode(run.slice(1));
      const why = "通ったテストの数を数えられない呼び方なので、テストとして使えません";
      if (mode !== "test") return add({ ...known, shown, why, inCi: at.inCi });
    }
    return add({
      ...known,
      shown,
      inCi: at.inCi,
      ...(run === undefined ? {} : { run }),
    });
  };

  const own = (
    program: "bun" | "node",
    file: string,
    args: ReadonlyArray<string>,
    at: Place,
  ): boolean => {
    // A path it is given is what it looks at, not what it does.
    const said = [at.script ?? "", file, ...args.filter((arg) => !arg.includes("/"))].join(" ");
    if (isFixing(args.map(apart)) || isUpdating(args) || has(args, "-w")) return false;
    if (!at.held || isOtherName(said) || (at.script === undefined && !isCheckName(said)))
      return false;
    const path = posix.normalize(file);
    const run = [program, `./${path}`, ...args] as const;
    const label = at.alone && at.script !== undefined ? at.script : basename(path);
    return add({
      kind: "check",
      id: label,
      label,
      shown: written(run),
      inCi: at.inCi,
      ...(files.has(path) ? { run } : { why: `${path} が、コミットされた中にありません` }),
    });
  };

  const nowhere = { alone: true, held: true, inCi: true, within: [] };
  for (const text of from.workflows)
    for (const [, line] of text.matchAll(/^[ \t]*(?:-[ \t]+)?run:[ \t]+([^|>\s].*)$/gm))
      for (const command of commandsOf(line!.trim()) ?? []) look(command, nowhere);
  const roots = [...scripts.keys()].toSorted(
    (a, b) => Number(isCheckName(b)) - Number(isCheckName(a)),
  );
  for (const name of roots) enter(name, [], { ...nowhere, held: false, inCi: false });
  // Set up for a tool, and no script calls it.
  const calls = (name: string) => [...found.values()].some(({ shown }) => shown.startsWith(name));
  const alone = { ...nowhere, inCi: false };
  if (["biome.json", "biome.jsonc"].some((path) => files.has(path)) && !calls("biome "))
    look(["biome", "check", "."], alone);
  if (files.has("tsconfig.json") && !/(?:^|\n)(?:tsc|tsgo) /.test([...found.keys()].join("\n")))
    look(["tsc", "--noEmit"], alone);

  return {
    found: [...found.values()],
    left: [...families([...scripts.keys()].filter((name) => !gave.has(name))), ...unknown],
    isCut,
  };
};

const scriptsIn = (packageJson: string | undefined): ReadonlyMap<string, string> => {
  try {
    const { scripts } = JSON.parse(packageJson ?? "{}") as { readonly scripts?: unknown };
    if (typeof scripts !== "object" || scripts === null) return new Map();
    return new Map(
      Object.entries(scripts).filter((one): one is [string, string] => typeof one[1] === "string"),
    );
  } catch {
    return new Map();
  }
};

/** Names of which two or more begin alike, as `build:*`. */
const families = (names: ReadonlyArray<string>): ReadonlyArray<string> => {
  const familyOf = (name: string) => /^(.+?):/.exec(name)?.[1];
  const sizes = Map.groupBy(names, familyOf);
  return [
    ...new Set(
      names.map((name) => {
        const family = familyOf(name);
        return family !== undefined && sizes.get(family)!.length > 1 ? `${family}:*` : name;
      }),
    ),
  ];
};

/** `found` with ids and labels that no two have, nor any of `taken`, as the settings want them. */
export const withOwnNames = (
  found: ReadonlyArray<CheckCandidate>,
  taken: ReadonlyArray<string>,
): ReadonlyArray<CheckCandidate> => {
  const ids = new Set(taken);
  const labels = new Set<string>();
  return found.map((one) => {
    const plain = one.id
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[^a-z]+/, "");
    const id = free(plain.slice(0, 21) || "check", ids, (name, n) => `${name}_${n}`);
    // One line of 40 letters at most, with nothing hidden in it.
    const label = one.label
      .replace(/[\p{C}\p{Z}]+/gu, " ")
      .trim()
      .slice(0, 34);
    return { ...one, id, label: free(label || "検査", labels, (name, n) => `${name}（${n}）`) };
  });
};
const free = (name: string, used: Set<string>, next: (name: string, n: number) => string) => {
  let one = name;
  for (let n = 2; used.has(one); n += 1) one = next(name, n);
  used.add(one);
  return one;
};
