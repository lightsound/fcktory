import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { vi } from "vitest";
import { Shipper } from "../../src/engine/services.ts";
import { initialEngineState } from "../../src/engine/trail.ts";
import type { NodeIR } from "../../src/ir/types.ts";
import type { Attestation } from "../../src/schema/types.ts";
import { buildShipStamp, MAX_NOTE_BYTES } from "../../src/ship/attestation.ts";
import { githubShipperLayer, isValidGitAuthor, parseRemoteUrl } from "../../src/ship/shipper.ts";

interface GitCall {
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string>;
}
const spied = vi.hoisted(() => ({ onGit: undefined as ((call: GitCall) => void) | undefined }));
// The shipper starts git by execFile alone; the tests' own git goes by execFileSync.
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const execFile = (file: string, args: ReadonlyArray<string>, opts: GitCall, done: () => void) => {
    spied.onGit?.({ args, env: opts.env });
    return real.execFile(file, args, opts, done);
  };
  return { ...real, execFile };
});

const IDENT = { NAME: "T", EMAIL: "t@example.com", DATE: "@1700000000 +0000" };
const GIT_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
for (const [k, v] of Object.entries(IDENT)) {
  GIT_ENV[`GIT_AUTHOR_${k}`] = v;
  GIT_ENV[`GIT_COMMITTER_${k}`] = v;
}

const root = mkdtempSync(join(tmpdir(), "fck-ship-no-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const keyFile = join(root, "app.pem");
writeFileSync(
  keyFile,
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }),
  { mode: 0o600 },
);

const NOTES = "refs/notes/fcktory";
const BRANCH = "refs/heads/fcktory/r1";
const TOKEN = "plain-installation-secret";
const URL_OF_PR = "https://github.com/acme/widget/pull/10";
const MERGED = { state: "closed", merged_at: "2026-12-22T00:00:00Z" };

let dir = "";
let remote = "";
let local = "";
let baseTree = "";
let base = "";
let tree = "";
let calls: Array<GitCall> = [];

const gitIn = (repo: string, args: ReadonlyArray<string>, input?: string | Buffer) =>
  execFileSync("git", [`--git-dir=${repo}`, ...args], {
    env: GIT_ENV,
    maxBuffer: 1 << 26,
    stdio: ["pipe", "pipe", "ignore"],
    ...(input === undefined ? {} : { input }),
  });
const git = (args: ReadonlyArray<string>, input?: string | Buffer, repo = remote) =>
  gitIn(repo, args, input).toString("utf8").trim();
const blob = (content: string | Buffer) => git(["hash-object", "-w", "--stdin"], content);
const refs = (pattern: string, repo = remote) => git(["for-each-ref", pattern], undefined, repo);
/** A tree of the remote, from "<mode> <sha> <path>" lines; a path may hold directories. */
const treeOf = (lines: ReadonlyArray<string>): string => {
  const here: Array<string> = [];
  const below = new Map<string, Array<string>>();
  for (const line of lines) {
    const [mode, sha, path] = line.split(" ") as [string, string, string];
    const [head, ...rest] = path.split("/");
    if (rest.length === 0) {
      here.push(`${mode} ${mode === "160000" ? "commit" : "blob"} ${sha}\t${head}`);
    } else below.set(head!, [...(below.get(head!) ?? []), `${mode} ${sha} ${rest.join("/")}`]);
  }
  for (const [name, inside] of below) here.push(`040000 tree ${treeOf(inside)}\t${name}`);
  return git(["mktree", "--missing"], here.map((l) => `${l}\n`).join(""));
};
const notesOf = (lines: ReadonlyArray<string>) => {
  const commit = git(["commit-tree", treeOf(lines)], "notes\n");
  git(["update-ref", NOTES, commit]);
  return commit;
};

// GitHub: what the shipper asks of it goes by fetch.
interface Pull {
  readonly number: number;
  readonly node_id: string;
  readonly html_url: string;
  readonly state: string;
  readonly merged_at: string | null;
  readonly head: { readonly ref: string; readonly sha: string; readonly repo: unknown };
  readonly base: { readonly ref: string };
}
let pulls: Array<Pull> = [];
let onLook: Array<() => void> = [];
const pullOf = (sha: string, over: Partial<Pull> = {}): Pull => ({
  number: 10,
  node_id: "PR_10",
  html_url: URL_OF_PR,
  state: "open",
  merged_at: null,
  head: { ref: "fcktory/r1", sha, repo: { full_name: "acme/widget" } },
  base: { ref: "main" },
  ...over,
});
const github = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;

// Every test begins with a copy of these two, or of what one ship left of them.
const fresh = join(root, "fresh");
const after = join(root, "after");
beforeAll(() => {
  const [from, to] = [join(fresh, "remote.git"), join(fresh, "local.git")];
  mkdirSync(fresh);
  remote = from;
  for (const repo of [from, to])
    git(["init", "--bare", "--initial-branch=main", "--template="], "", repo);
  const files = ["hello\n", "export const x = 1;\n"].map(blob);
  baseTree = treeOf([`100644 ${files[0]} README.md`]);
  tree = treeOf([`100644 ${files[0]} README.md`, `100644 ${files[1]} src/app.ts`]);
  // The box's trees are in the local store before a ship begins.
  cpSync(join(from, "objects"), join(to, "objects"), { recursive: true });
  base = git(["commit-tree", baseTree], "initial\n");
  git(["update-ref", "refs/heads/main", base]);
});

beforeEach(() => {
  dir = mkdtempSync(join(root, "t-"));
  remote = join(dir, "remote.git");
  local = join(dir, "local.git");
  cpSync(fresh, dir, { recursive: true });

  pulls = [];
  onLook = [];
  calls = [];
  spied.onGit = (call) => void calls.push(call);
  github.mockReset().mockImplementation(async (url, init) => {
    const at = url as string;
    if (at.endsWith("/access_tokens")) return Response.json({ token: TOKEN });
    if (init?.method === "GET") {
      onLook.shift()?.();
      return Response.json(pulls);
    }
    const asked = JSON.parse(init?.body as string) as { readonly head: string };
    pulls = [pullOf(git(["rev-parse", `refs/heads/${asked.head}`]))];
    return Response.json(pulls[0]);
  });
  globalThis.fetch = github;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  spied.onGit = undefined;
});

const NODE = {
  kind: "ship",
  id: "ship",
  label: "ship",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["unit"],
  portJsonSchemas: {},
} as unknown as Extract<NodeIR, { readonly kind: "ship" }>;
const POLICY = "a".repeat(64);
const SPEC = "b".repeat(64);
const COVERS = ["src/app.ts"];
type Config = Parameters<typeof githubShipperLayer>[0];
const configOf = (over: object = {}): Config => ({
  gitDir: local,
  owner: "acme",
  repo: "widget",
  baseBranch: "main",
  remoteUrl: `file://${remote}`,
  allowLocalRemote: true,
  appId: 1,
  installationId: 2,
  privateKeyFile: keyFile,
  ...over,
});
/** What is approved and proven of `tree` in a run. */
const approved = (runId: string, covers: ReadonlyArray<string>) => {
  const env = { baseTreeSha: baseTree, toolchainDigest: "tc", depsDigest: "dep" };
  const attestations: ReadonlyArray<Attestation> = [
    {
      kind: "human_approval",
      gateId: "g",
      port: "approve",
      sourceTreeSha: tree,
      policyDigest: POLICY,
      seq: 2,
    },
    {
      kind: "machine_proof",
      checkId: "unit",
      checkSpecDigest: SPEC,
      toolchainDigest: "tc",
      depsDigest: "dep",
      treeSha: tree,
      treeKind: "source",
      status: "pass",
      covers,
      seq: 1,
    },
  ];
  return {
    runId,
    treeSha: tree,
    baseTreeSha: baseTree,
    attestations,
    policyDigest: POLICY,
    env,
    checkSpecDigests: { unit: SPEC },
  };
};
const stampOf = (covers: ReadonlyArray<string> = COVERS) =>
  buildShipStamp({ ...approved("r1", covers), nodeId: NODE.id, requiredChecks: ["unit"] });
const ship = (over: object = {}, runId = "r1", covers: ReadonlyArray<string> = COVERS) =>
  Effect.flatMap(Shipper, (s) =>
    s.ship({
      scope: [],
      state: initialEngineState(runId),
      node: NODE,
      ...approved(runId, covers),
    }),
  ).pipe(Effect.provide(githubShipperLayer(configOf(over))));
const reasonOf = (over: object = {}, runId = "r1") =>
  Effect.map(Effect.result(ship(over, runId)), (r) =>
    Result.isFailure(r) ? r.failure.reason : `went on: ${r.success.port}`,
  );
const made = { commit: "", note: "" };
/** Ships once, for the first test that asks: its commit and its note, with all as it left them. */
const shipped = Effect.gen(function* () {
  if (made.commit === "") {
    const done = yield* ship();
    expect(done).toMatchObject({ port: "shipped", prNumber: 10, queued: false });
    made.note = git(["rev-parse", `${NOTES}:${done.commitSha!}`]);
    cpSync(dir, after, { recursive: true });
    made.commit = done.commitSha!;
  } else {
    rmSync(dir, { recursive: true });
    cpSync(after, dir, { recursive: true });
  }
  pulls = [pullOf(made.commit)];
  return made;
});
/** As if the ship had never been: nothing of it is left but objects. */
const forget = () => {
  pulls = [];
  git(["update-ref", "-d", BRANCH]);
  git(["update-ref", "-d", NOTES]);
  for (const ref of [BRANCH, NOTES]) git(["update-ref", "-d", ref], undefined, local);
};

describe("what is refused before git or GitHub hears of it", () => {
  const ids = "shipper config requires positive safe numeric appId and installationId";
  const author = "shipper config has invalid Git author name, email, or timestamp";
  const time = "shipper config timeoutMs must be an integer between 1000 and 1800000";
  it.effect("a setting that is not what it should be", () =>
    Effect.gen(function* () {
      for (const [over, reason] of [
        [{ owner: ".." }, "shipper config has invalid owner or repo"],
        [{ repo: "a/b" }, "shipper config has invalid owner or repo"],
        [{ baseBranch: "a..b" }, "shipper config has invalid baseBranch 'a..b'"],
        [{ appId: 0 }, ids],
        [{ installationId: "x" }, ids],
        [{ author: { name: "", email: "a@b" } }, author],
        [{ timeoutMs: 999 }, time],
        [{ timeoutMs: 1_800_001 }, time],
        [{ timeoutMs: 1000.5 }, time],
        [
          { enqueue: true },
          "shipper config enqueue=true conflicts with graph node action 'create_pr'",
        ],
        [
          { remoteUrl: "nowhere" },
          "shipper config rejected remoteUrl: remoteUrl is not a valid URL",
        ],
        [{ apiBaseUrl: "http://a.example" }, "apiBaseUrl forbids plaintext http://"],
        [{ graphqlUrl: "http://a.example" }, "graphqlUrl forbids plaintext http://"],
      ] as const)
        expect(yield* reasonOf(over)).toContain(reason);
      // The limits themselves are let through, to the next check.
      for (const timeoutMs of [1000, 1_800_000])
        expect(yield* reasonOf({ timeoutMs }, "a..b")).toBe(
          "invalid runId 'a..b' for delivery branch",
        );
      expect(calls).toEqual([]);
      expect(github).not.toHaveBeenCalled();
    }),
  );

  it("an author git would not write down as given", () => {
    const ok = { name: "A B", email: "a@b" };
    for (const good of [ok, { ...ok, timestampSec: 0 }, { name: "é.", email: "x-" }])
      expect(isValidGitAuthor(good), JSON.stringify(good)).toBe(true);
    const bad = ["", 5, null, "\ud800", "a\nb", "a<b", "a>b", " a", "a ", "\ta"];
    bad.push(...",:;<>\"'\\".split("").flatMap((c) => [`${c}a`, `a${c}`]));
    for (const field of bad) {
      expect(isValidGitAuthor({ ...ok, name: field as string }), String(field)).toBe(false);
      expect(isValidGitAuthor({ ...ok, email: field as string }), String(field)).toBe(false);
    }
    for (const timestampSec of [-1, 1.5, NaN, 2 ** 53])
      expect(isValidGitAuthor({ ...ok, timestampSec })).toBe(false);
  });

  it("a remote that is more, or less, than one place", () => {
    const why = (remoteUrl: unknown, over: object = {}) => {
      const r = parseRemoteUrl({ ...configOf(over), remoteUrl: remoteUrl as string });
      return r.ok ? `ok ${r.protocol} ${r.url}` : r.reason;
    };
    const plain = "remoteUrl must be a non-empty URL without whitespace or control chars";
    const bare = "remoteUrl must not embed credentials, query, or fragment";
    const file =
      "remoteUrl forbids file:// unless allowLocalRemote is enabled with an absolute path";
    const http = "remoteUrl forbids plaintext http:// outside explicit loopback local testing";
    const helper = "remoteUrl forbids Git remote helper protocols";
    for (const [url, reason] of [
      ["", plain],
      [5, plain],
      ["file:///a\ud800", plain],
      ["file:///a b", plain],
      ["-x", "remoteUrl must not start with '-'"],
      ["ext::sh", helper],
      ["a+b.c-1::x", helper],
      ["nowhere", "remoteUrl is not a valid URL"],
      ["http://u@localhost/a", bare],
      ["http://:p@localhost/a", bare],
      ["file:///a?q", bare],
      ["file:///a#f", bare],
      ["ssh://a/b", "remoteUrl protocol 'ssh:' is not allowed"],
      ["http://a.example/a", http],
      ["file://host/a", file],
      ["https://github.com/acme/other", "remoteUrl must match the API host and owner/repo"],
      ["https://github.com/acme/widget.git", "ok https https://github.com/acme/widget.git"],
      ["http://LOCALHOST/a::b-", "ok http http://LOCALHOST/a::b-"],
      ["http://[::1]:1/a", "ok http http://[::1]:1/a"],
      ["file:///a", "ok file file:///a"],
    ] as const)
      expect(why(url), String(url)).toBe(reason);
    expect(why("http://localhost/a", { allowLocalRemote: false })).toBe(http);
    expect(why("file:///a", { allowLocalRemote: false })).toBe(file);
    const ghe = { apiBaseUrl: "https://ghe.example/api/v3" };
    expect(why("https://ghe.example/acme/widget", ghe)).toMatch(/^ok https/);
    expect(why("https://github.com/acme/widget", ghe)).toMatch(/must match/);
    expect(why("https://github.com/acme/widget", { apiBaseUrl: "x" })).toBe("invalid apiBaseUrl");
  });
});

describe("the installation token", () => {
  const serve = (listener: RequestListener) =>
    Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
            const server = createServer(listener);
            server.listen(0, "127.0.0.1", () =>
              resolve({
                url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
                close: () => {
                  server.closeAllConnections();
                  server.close();
                },
              }),
            );
          }),
      ),
      (server) => Effect.sync(server.close),
    );
  const basic = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;

  it.effect("goes to git by a file only this user reads, which is emptied and removed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<string | undefined> = [];
        const server = yield* serve((req, res) => {
          seen.push(req.headers.authorization);
          res.writeHead(req.headers.authorization === undefined ? 401 : 403, {
            "www-authenticate": 'Basic realm="git"',
            "content-type": "text/plain",
          });
          res.end(`denied ${TOKEN}\n`);
        });
        const kept = join(dir, "kept");
        const files: Array<string> = [];
        spied.onGit = ({ args, env }) => {
          const file = env.FCK_ASKPASS_TOKEN_FILE;
          if (file === undefined) return;
          files.push(file);
          const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
          expect([file, dirname(file), env.GIT_ASKPASS!].map(mode)).toEqual(["600", "700", "700"]);
          expect(readFileSync(file, "utf8")).toBe(`${TOKEN}\n`);
          expect(args.join(" ")).not.toContain(TOKEN);
          expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" });
          // A name of its own for what the file holds after its folder is gone.
          if (!existsSync(kept)) linkSync(file, kept);
        };
        const reason = yield* reasonOf({ remoteUrl: `${server.url}/widget.git` });
        expect(seen).toContain(basic);
        expect(reason).toContain("denied [REDACTED]");
        expect(reason).not.toContain(TOKEN);
        expect(files.length).toBeGreaterThan(0);
        expect(existsSync(dirname(files[0]!))).toBe(false);
        expect(readFileSync(kept, "utf8")).toBe("");
      }),
    ),
  );

  it.effect("does not follow a remote that sends git elsewhere", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const trapped: Array<string | undefined> = [];
        const trap = yield* serve((req, res) => {
          trapped.push(req.url);
          res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
        });
        const server = yield* serve((req, res) => {
          res.writeHead(302, { location: `${trap.url}${req.url}` }).end();
        });
        expect(yield* reasonOf({ remoteUrl: `${server.url}/widget.git` })).toMatch(/^git -c: /);
        expect(trapped).toEqual([]);
      }),
    ),
  );

  it.effect("is not given to a remote on this disk, where git may use that protocol alone", () =>
    Effect.gen(function* () {
      expect((yield* ship()).port).toBe("shipped");
      const talks = calls.filter(({ args }) => args.includes(`file://${remote}`));
      expect(talks.length).toBeGreaterThanOrEqual(5);
      for (const { args, env } of talks) {
        const set = args.filter((_, i) => args[i - 1] === "-c").slice(-2);
        expect(set).toEqual(["protocol.allow=never", "protocol.file.allow=always"]);
        expect(env).not.toHaveProperty("GIT_ASKPASS");
      }
      for (const { env } of calls.filter((c) => c.args.includes("cat-file")))
        expect(env.GIT_NO_REPLACE_OBJECTS).toBe("1");
      expect(refs("refs/fcktory/remote", local)).toBe("");
    }),
  );
});

describe("notes that are there before the ship's own", () => {
  const other = "0123456789abcdef0123456789abcdef01234567";
  it.effect("are kept, each where it was", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      const b = blob("of another run");
      const rows = [
        `100755 ${b} ${other.slice(0, 2)}/${other.slice(2)}`,
        `100644 ${b} ${other.slice(0, 2)}/${other.slice(2, 4)}/${"f".repeat(36)}`,
        `100644 ${b} README`,
        `100644 ${b} XYZ/AB`,
        `100644 ${b} ABCD/x`,
        // Git files a note under folders of two letters alone.
        `100644 ${b} ${commit.slice(0, 4)}/${commit.slice(4)}`,
        `120000 ${b} ${"AB".repeat(20)}`,
        `100644 ${b} ${"e".repeat(39)}`,
      ];
      forget();
      const before = notesOf(rows);
      expect(yield* ship()).toMatchObject({ port: "shipped", commitSha: commit });
      expect(git(["rev-parse", `${NOTES}^`])).toBe(before);
      expect(git(["rev-parse", `${NOTES}^{tree}`])).toBe(
        treeOf([...rows, `100644 ${note} ${commit}`]),
      );
      expect(git(["log", "-1", "--format=%an <%ae> %ad %s", "--date=raw", NOTES])).toBe(
        "fcktory-shipper <fcktory-shipper@users.noreply.github.com> 0 +0000 fcktory: record attestation note",
      );
    }),
  );

  it.effect("are not added to when they already say the same, however they are filed", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      for (const path of [commit, `${commit.slice(0, 2)}/${commit.slice(2)}`]) {
        forget();
        const before = notesOf([`100644 ${note} ${path}`]);
        expect((yield* ship()).port).toBe("shipped");
        expect(git(["rev-parse", NOTES])).toBe(before);
      }
    }),
  );

  for (const [what, rows, answer] of [
    [
      "another note of the commit",
      (c: string, _: string, b: string) => [`100644 ${b} ${c}`],
      "went on: conflict",
    ],
    [
      "two notes of the commit",
      (c: string, n: string) => [`100644 ${n} ${c}`, `100644 ${n} ${c.slice(0, 2)}/${c.slice(2)}`],
      "went on: conflict",
    ],
    ["a link at its place", (c: string, n: string) => [`120000 ${n} ${c}`], "refusing to over"],
    ["a folder at its place", (c: string, n: string) => [`100644 ${n} ${c}/x`], "refusing to over"],
    [
      "a note in capitals",
      (_: string, n: string) => [`100644 ${n} ${"AB".repeat(20)}`],
      "non-canonical uppercase",
    ],
    [
      "a folder in capitals",
      (_: string, n: string) => [`100644 ${n} AB/${"cd".repeat(19)}`],
      "non-canonical uppercase",
    ],
    [
      "a folder in capitals inside another",
      (_: string, n: string) => [`100644 ${n} ab/CD/x`],
      "non-canonical uppercase",
    ],
    [
      "a file and a folder of one name",
      (_: string, n: string) => [`100644 ${n} x`, `100644 ${n} x/y`],
      "conflicting entry 'x' in refs/notes/fcktory tree",
    ],
    [
      "a folder in capitals with something else in it",
      (_: string, n: string) => [`100644 ${n} AB/x`],
      "non-canonical uppercase",
    ],
  ] as const) {
    it.effect(`stop the ship, untouched: ${what}`, () =>
      Effect.gen(function* () {
        const { commit, note } = yield* shipped;
        forget();
        const before = notesOf(rows(commit, note, blob("something else")));
        expect(yield* reasonOf()).toContain(answer);
        expect(git(["rev-parse", NOTES])).toBe(before);
        expect(refs("refs/heads/fcktory")).toBe("");
        expect(refs(BRANCH, local)).toBe("");
        expect(pulls).toEqual([]);
      }),
    );
  }
});

describe("a branch that is there already", () => {
  /** Puts `raw` in the branch's place, with the note that belongs to the commit it replaces. */
  const replace = (raw: Buffer, note: string, type = "commit") => {
    const sha = git(["hash-object", "-t", type, "-w", "--literally", "--stdin"], raw);
    notesOf([`100644 ${note} ${sha}`]);
    writeFileSync(join(remote, BRANCH), `${sha}\n`);
    pulls = [pullOf(sha)];
    return sha;
  };
  const conflicts = (sha: string) =>
    Effect.gen(function* () {
      expect(yield* ship()).toMatchObject({ port: "conflict", commitSha: sha });
    });

  it.effect("is the run's own when only blank lines were added at its end", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      const raw = gitIn(remote, ["cat-file", "commit", commit]);
      const sha = replace(Buffer.concat([raw, Buffer.from("\n\n")]), note);
      expect(yield* ship()).toMatchObject({ port: "shipped", commitSha: sha });
    }),
  );

  for (const [what, change] of [
    ["a second tree", (raw: string) => raw.replace(/^(tree .*\n)/, "$1$1")],
    ["a second author", (raw: string) => raw.replace(/(\nauthor .*)/, "$1$1")],
    ["a second committer", (raw: string) => raw.replace(/(\ncommitter .*)/, "$1$1")],
    ["no author", (raw: string) => raw.replace(/\nauthor .*/, "")],
    ["a committer by another word", (raw: string) => raw.replace("\ncommitter ", "\ncommittor ")],
    ["no committer", (raw: string) => raw.replace(/\ncommitter .*/, "")],
    ["another header", (raw: string) => raw.replace("\n\n", "\nencoding x\n\n")],
    ["a header of its own", (raw: string) => raw.replace("\n\n", "\nx y\n\n")],
    ["a word more", (raw: string) => `${raw}x`],
    ["a line before its message", (raw: string) => raw.replace("\n\n", "\n\n\n")],
    ["a NUL", (raw: string) => `${raw}\0`],
    ["a byte that is no text", (raw: string) => `${raw}\xff`],
    ["no message", (raw: string) => raw.slice(0, raw.indexOf("\n\n") + 1)],
    ["a mark before its message", (raw: string) => raw.replace("\n\n", "\n\n\xef\xbb\xbf")],
  ] as const) {
    it.effect(`is another's with ${what}`, () =>
      Effect.gen(function* () {
        const { commit, note } = yield* shipped;
        const raw = gitIn(remote, ["cat-file", "commit", commit]).toString("latin1");
        const next = change(raw);
        expect(next).not.toBe(raw);
        yield* conflicts(replace(Buffer.from(next, "latin1"), note));
      }),
    );
  }

  it.effect("is another's when the base commit under it has another tree", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      const later = git(["commit-tree", treeOf([`100644 ${note} x`]), "-p", base], "later\n");
      git(["update-ref", "refs/heads/main", later]);
      const raw = gitIn(remote, ["cat-file", "commit", commit]).toString("latin1");
      yield* conflicts(replace(Buffer.from(raw.replace(base, later), "latin1"), note));
    }),
  );

  it.effect("is not even fetched by git with a mark before it all", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      const raw = gitIn(remote, ["cat-file", "commit", commit]);
      replace(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]), note);
      expect(yield* reasonOf()).toContain("bogus commit object");
    }),
  );

  it.effect("is another's when git cannot read the base commit under it", () =>
    Effect.gen(function* () {
      const { commit } = yield* shipped;
      let asked = 0;
      spied.onGit = ({ args }) => {
        if (!args.includes(`${base}^{tree}`)) return;
        asked += 1;
        renameSync(join(local, "objects"), join(local, "away"));
      };
      yield* conflicts(commit);
      expect(asked).toBe(1);
    }),
  );

  it.effect("is another's when it changes nothing, even if just that was approved", () =>
    Effect.gen(function* () {
      const changed = tree;
      tree = baseTree;
      try {
        const { commitMessage, noteJson } = yield* stampOf();
        const who = "fcktory-shipper <fcktory-shipper@users.noreply.github.com> 0 +0000";
        const raw = `tree ${tree}\nparent ${base}\nauthor ${who}\ncommitter ${who}\n\n${commitMessage}`;
        mkdirSync(join(remote, "refs/heads/fcktory"));
        yield* conflicts(replace(Buffer.from(raw), blob(noteJson)));
      } finally {
        tree = changed;
      }
    }),
  );

  it.effect("is another's when a byte that is no text stands for the mark git shows for one", () =>
    Effect.gen(function* () {
      const swapped = (raw: Buffer) => {
        const next = raw.toString("latin1").replaceAll("\xef\xbf\xbd", "\xff");
        expect(next).toHaveLength(raw.length - 2 * (next.split("\xff").length - 1));
        expect(next).toContain("\xff");
        return Buffer.from(next, "latin1");
      };
      const over = { author: { name: "A\ufffdB", email: "a@b" } };
      const covers = ["a\ufffdb"];
      const { commitSha } = yield* ship(over, "r1", covers);
      expect(yield* ship(over, "r1", covers)).toMatchObject({ port: "shipped", commitSha });
      const note = git(["rev-parse", `${NOTES}:${commitSha!}`]);
      notesOf([`100644 ${blob(swapped(gitIn(remote, ["cat-file", "blob", note])))} ${commitSha!}`]);
      expect((yield* ship(over, "r1", covers)).port).toBe("conflict");
      const sha = replace(swapped(gitIn(remote, ["cat-file", "commit", commitSha!])), note);
      expect(yield* ship(over, "r1", covers)).toMatchObject({ port: "conflict", commitSha: sha });
    }),
  );

  it.effect("is the run's own with the longest note there may be", () =>
    Effect.gen(function* () {
      const { noteJson } = yield* stampOf([""]);
      const covers = ["x".repeat(MAX_NOTE_BYTES - noteJson.length)];
      const { commitSha } = yield* ship({}, "r1", covers);
      expect(git(["cat-file", "-s", `${NOTES}:${commitSha!}`])).toBe(String(MAX_NOTE_BYTES));
      expect(yield* ship({}, "r1", covers)).toMatchObject({ port: "shipped", commitSha });
    }),
  );

  it.effect("is another's when it names a tag of the commit", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      const tag = `object ${commit}\ntype commit\ntag x\ntagger T <t@example.com> 0 +0000\n\nx\n`;
      yield* conflicts(replace(Buffer.from(tag), note, "tag"));
    }),
  );

  for (const [what, change] of [
    ["is empty", () => Buffer.alloc(0)],
    ["is too long", (n: Buffer) => Buffer.concat([n, Buffer.alloc(MAX_NOTE_BYTES, " ")])],
    ["is longer than git may answer", () => Buffer.alloc(17 << 20, " ")],
    ["holds a NUL", (n: Buffer) => Buffer.concat([n, Buffer.from([0])])],
    ["is no text", (n: Buffer) => Buffer.concat([n, Buffer.from([0xff])])],
    ["begins with a mark", (n: Buffer) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), n])],
    ["says something else", () => Buffer.from("{}")],
  ] as const) {
    it.effect(`is another's when its note ${what}`, () =>
      Effect.gen(function* () {
        const { commit, note } = yield* shipped;
        notesOf([`100644 ${blob(change(gitIn(remote, ["cat-file", "blob", note])))} ${commit}`]);
        yield* conflicts(commit);
      }),
    );
  }

  it.effect("is another's when its note is filed twice, as a link, or beside capitals", () =>
    Effect.gen(function* () {
      const { commit, note } = yield* shipped;
      const own = `100644 ${note} ${commit}`;
      for (const rows of [
        [own, `100644 ${note} ${commit.slice(0, 2)}/${commit.slice(2)}`],
        [`120000 ${note} ${commit}`],
        [own, `100644 ${note} ${"AB".repeat(20)}`],
        [own, `100644 ${note} AB/x`],
      ]) {
        notesOf(rows);
        yield* conflicts(commit);
      }
      notesOf([`100755 ${note} ${commit}`]);
      expect((yield* ship()).port).toBe("shipped");
    }),
  );
});

describe("a branch that is gone while its PR is there", () => {
  const gone = () => git(["update-ref", "-d", BRANCH]);
  it.effect("is not made again for a PR closed, or merged elsewhere", () =>
    Effect.gen(function* () {
      const { commit } = yield* shipped;
      gone();
      for (const over of [{ state: "closed" }, { ...MERGED, base: { ref: "release" } }]) {
        pulls = [pullOf(commit, over)];
        expect(yield* ship()).toEqual({
          port: "conflict",
          branch: "fcktory/r1",
          commitSha: commit,
          prUrl: URL_OF_PR,
          prNumber: 10,
          attestationsDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
      }
      pulls = [pullOf(commit), pullOf(commit, { number: 11 })];
      expect(yield* ship()).toEqual({
        port: "conflict",
        branch: "fcktory/r1",
        attestationsDigest: expect.any(String),
      });
      expect(refs(BRANCH)).toBe("");
    }),
  );

  it.effect("is not taken for shipped by a merged PR whose head is no commit's name", () =>
    Effect.gen(function* () {
      yield* shipped;
      gone();
      pulls = [pullOf("HEAD", MERGED)];
      const res = yield* ship();
      expect(res).toMatchObject({ port: "conflict", prUrl: URL_OF_PR, prNumber: 10 });
      expect(res).not.toHaveProperty("commitSha");
      expect(calls.some(({ args }) => args.some((a) => a.startsWith("HEAD")))).toBe(false);
    }),
  );

  it.effect("is looked at once more when the PR is open", () =>
    Effect.gen(function* () {
      const { commit } = yield* shipped;
      const back = () => git(["update-ref", BRANCH, commit]);
      gone();
      onLook = [back];
      expect(yield* ship()).toMatchObject({ port: "shipped", commitSha: commit, prNumber: 10 });

      // Back, but not at the head the PR shows.
      gone();
      pulls = [pullOf(base)];
      onLook = [back];
      expect(yield* ship()).toMatchObject({
        port: "conflict",
        commitSha: commit,
        prUrl: URL_OF_PR,
        prNumber: 10,
      });

      // Back at the PR's head, which is not what was approved.
      gone();
      pulls = [pullOf(base)];
      onLook = [() => git(["update-ref", BRANCH, base])];
      expect(yield* ship()).toMatchObject({ port: "conflict", commitSha: base });

      // Still gone, with the PR closed meanwhile, and with the PR still open.
      gone();
      pulls = [pullOf(commit)];
      onLook = [() => {}, () => void (pulls = [pullOf(commit, { state: "closed" })])];
      expect(yield* ship()).toMatchObject({
        port: "conflict",
        commitSha: commit,
        prUrl: URL_OF_PR,
        prNumber: 10,
      });
      pulls = [pullOf(commit)];
      expect(yield* reasonOf()).toBe(
        "transient remote state: PR #10 is open while remote branch 'fcktory/r1' is absent",
      );
      expect(refs(BRANCH)).toBe("");
    }),
  );
});

it.effect("a branch that cannot be fetched is not taken for one that is not there", () =>
  Effect.gen(function* () {
    const broken = `tree ${"1".repeat(40)}\nparent ${base}\nauthor T <t@e> 0 +0000\ncommitter T <t@e> 0 +0000\n\nx\n`;
    const sha = git(["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], broken);
    mkdirSync(join(remote, "refs/heads/fcktory"));
    writeFileSync(join(remote, BRANCH), `${sha}\n`);
    expect(yield* reasonOf()).toMatch(/^git -c: .*1{40}/s);
    expect(github).not.toHaveBeenCalled();
    expect(refs(NOTES)).toBe("");
  }),
);

describe("a push that does not land", () => {
  /** The remote turns the branch away, after it has done `first`. */
  const turnAway = (first: string) => {
    mkdirSync(join(remote, "hooks"), { recursive: true });
    const hook = join(remote, "hooks", "update");
    writeFileSync(
      hook,
      `#!/bin/sh\n[ "$1" = ${BRANCH} ] || exit 0\nunset GIT_QUARANTINE_PATH\n${first}\nexit 1\n`,
    );
    chmodSync(hook, 0o755);
  };

  it.effect("leaves no branch behind, here or there", () =>
    Effect.gen(function* () {
      turnAway(":");
      expect(yield* reasonOf()).toMatch(/^git -c: /);
      expect([refs(BRANCH), refs(BRANCH, local)]).toEqual(["", ""]);
      expect(pulls).toEqual([]);
    }),
  );

  it.effect("goes on with the branch that came before it only if that is the same", () =>
    Effect.gen(function* () {
      const { commit } = yield* shipped;
      for (const [sha, port] of [
        [commit, "shipped"],
        [base, "conflict"],
      ] as const) {
        forget();
        turnAway(`git update-ref ${BRANCH} ${sha}`);
        calls = [];
        expect(yield* ship()).toMatchObject({ port, commitSha: sha });
        // What it finds is held against the base it began with, not a newer one.
        expect(
          calls.filter(({ args }) => args.some((a) => a.startsWith("+refs/heads/main:"))),
        ).toHaveLength(1);
        expect(git(["rev-parse", BRANCH])).toBe(sha);
        expect(pulls).toHaveLength(port === "shipped" ? 1 : 0);
      }
    }),
  );
});

describe("the base the ship builds on", () => {
  it.effect("is the branch it is told, not the one the remote shows first", () =>
    Effect.gen(function* () {
      git(["update-ref", "refs/heads/other", git(["commit-tree", baseTree], "other\n")]);
      git(["symbolic-ref", "HEAD", "refs/heads/other"]);
      const { commitSha } = yield* ship();
      expect(git(["rev-parse", `${commitSha}^`])).toBe(base);
    }),
  );

  it.effect("is a commit", () =>
    Effect.gen(function* () {
      const tag = `object ${base}\ntype commit\ntag x\ntagger T <t@example.com> 0 +0000\n\nx\n`;
      const sha = git(["hash-object", "-t", "tag", "-w", "--stdin"], tag);
      writeFileSync(join(remote, "refs/heads/main"), `${sha}\n`);
      expect(yield* reasonOf()).toBe("remote base branch 'main' does not point to a commit");
    }),
  );

  it.effect("is the newest one of the base's own line that has the tree the run began from", () =>
    Effect.gen(function* () {
      const on = (t: string, ...parents: ReadonlyArray<string>) =>
        git(["commit-tree", t, ...parents.flatMap((p) => ["-p", p])], "x\n");
      const again = on(baseTree, on(tree, base));
      const side = on(baseTree, again);
      git(["update-ref", "refs/heads/main", on(tree, again, side)]);
      const { commitSha } = yield* ship();
      expect(git(["rev-parse", `${commitSha}^`])).toBe(again);
    }),
  );
});

it.effect("a ship leaves nothing in the temporary folder", () =>
  Effect.gen(function* () {
    // Its own folder, by what it hands to git: other tests ship at the same time.
    const used = new Set<string>();
    spied.onGit = ({ env }) => {
      if (env.FCK_ASKPASS_TOKEN_FILE !== undefined) used.add(dirname(env.FCK_ASKPASS_TOKEN_FILE));
    };
    yield* reasonOf({ remoteUrl: "http://127.0.0.1:1/widget.git" });
    expect([...used]).toEqual([expect.stringContaining(join(tmpdir(), "fck-askpass-"))]);
    expect([...used].filter((dir) => existsSync(dir))).toEqual([]);
    // Somebody else may have cleaned up there first: that is no failure of the ship's.
    spied.onGit = ({ env }) => {
      const file = env.FCK_ASKPASS_TOKEN_FILE;
      if (file !== undefined) rmSync(dirname(file), { recursive: true, force: true });
    };
    expect(yield* reasonOf({ remoteUrl: "http://127.0.0.1:1/widget.git" })).toMatch(/^git -c: /);
  }),
);
