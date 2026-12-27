import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it as base } from "vitest";
import { type Client, receiveFromCloud } from "../../../src/do/cloud/client.ts";
import { fileDigest } from "../../../src/do/cloud/pack.ts";
import {
  orderDigest,
  type PlanOrder,
  type PlanState,
  receiptOf,
  reportDigest,
} from "../../../src/do/cloud/protocol.ts";
import { cloudBundle, resultOf } from "../../../src/do/cloud/side.ts";
import { resolveDoPaths } from "../../../src/do/home.ts";
import { refuse } from "../../../src/spec/spec-parts.ts";

/** The branch of a run on the cloud machine, made here from the files that it sends (§2-2). */

const PLAN = "p-abc-012345";
const RUN = `run-${PLAN}`;
const BRANCH = `refs/heads/fcktory/${RUN}`;
const REPORT = "報告\n";

const it = base.extend<{ world: ReturnType<typeof makeWorld> }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = makeWorld();
    await use(world);
    rmSync(world.dir, { recursive: true, force: true });
  },
});

/** `twins`: the commit that is sent has two names already that are one on a Mac's disk. */
const makeWorld = ({ twins = false } = {}) => {
  const dir = realpathSync(mkdtempSync("/tmp/fckb-"));
  const side = { home: join(dir, "m/home"), root: join(dir, "m/cloud") };
  const [repo, there] = [join(dir, "repo"), join(side.root, PLAN, "repo")];
  const gitIn =
    (at: string) =>
    (args: ReadonlyArray<string>, input = "") =>
      execFileSync("git", ["-C", at, "-c", "user.name=vm", "-c", "user.email=vm@vm", ...args], {
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
  const [git, vm] = [gitIn(repo), gitIn(there)];
  mkdirSync(repo);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Owner"]);
  git(["config", "user.email", "owner@example.com"]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(["add", "."]);
  git(["commit", "-qm", "one"]);
  writeFileSync(join(repo, "a.txt"), "two\n");
  writeFileSync(join(repo, "keep.txt"), "kept\n");
  git(["add", "."]);
  git(["commit", "-qm", "two"]);
  if (twins) {
    const tree = git(
      ["mktree"],
      `${git(["ls-tree", "HEAD", "a.txt"])}\n${git(["ls-tree", "HEAD", "a.txt"]).replace("a.txt", "A.txt")}\n`,
    );
    git(["update-ref", "HEAD", git(["commit-tree", tree, "-p", "HEAD"], "twins")]);
  }
  const sha = git(["rev-parse", "HEAD"]);
  mkdirSync(dirname(there), { recursive: true });
  // As the machine has it: a history that begins at the base.
  execFileSync("git", ["clone", "-q", "--depth=1", `file://${repo}`, there]);

  const order: PlanOrder = {
    version: 1,
    planId: PLAN,
    baseCommitSha: sha,
    request: { request: "r", flow: "implement" },
    settings: {},
  };
  const mine = join(dir, "home/cloud", PLAN);
  mkdirSync(mine, { recursive: true });
  const keep = (file: string, what: unknown) =>
    writeFileSync(join(mine, file), JSON.stringify(what));
  keep("from.json", { worktreeRoot: repo });
  keep("order.json", order);

  const out = join(side.root, PLAN, "out.bundle");
  /** A commit there with what `change` leaves in the work tree, said to be what the run made. */
  const commit = (change: () => void, message = "直した\n\nfcktory-run: x") => {
    change();
    vm(["add", "-A"]);
    vm(["commit", "-qm", message]);
    return vm(["rev-parse", "HEAD"]);
  };
  const deliver = async (commitSha: string) => {
    const at = join(side.home, "plans", PLAN);
    mkdirSync(at, { recursive: true });
    writeFileSync(
      join(at, "delivered.json"),
      JSON.stringify({
        version: 1,
        planId: PLAN,
        runId: RUN,
        flow: "implement",
        subjectSha: vm(["rev-parse", `${commitSha}^{tree}`]),
        deliveredAt: "now",
        branch: `fcktory/${RUN}`,
        commitSha,
        reportPath: join(at, "report.md"),
      }),
    );
    return Effect.runPromise(cloudBundle(side, PLAN, sha));
  };
  const state: {
    more: object;
    received: Array<string>;
    lost: number;
    /** What is said of having received it does not come through. */
    deaf: boolean;
  } = {
    deaf: false,
    more: {},
    received: [],
    lost: 0,
  };
  const asked: Array<string> = [];
  const client: Client = {
    home: join(dir, "home"),
    say: () => Effect.void,
    machine: {
      up: () => Effect.void,
      power: Effect.succeed(undefined),
      remove: Effect.fail(refuse("never")),
      call: ([what = "", , receipt = ""]) =>
        Effect.promise(async () => {
          asked.push(what);
          if (what === "received" && state.deaf) return { lost: "cut off" };
          const says: PlanState = {
            planId: PLAN,
            runId: RUN,
            baseCommitSha: sha,
            orderDigest: orderDigest(
              JSON.parse(readFileSync(join(mine, "order.json"), "utf8")) as PlanOrder,
            ),
            status: "completed",
            detail: "",
            summary: "",
            askBeforeStart: false,
            live: false,
            reportSha256: reportDigest(REPORT),
            result: existsSync(out)
              ? {
                  kind: "branch",
                  bundleSha256: await Effect.runPromise(fileDigest(out)),
                  treeSha: vm([
                    "rev-parse",
                    `${vm(["bundle", "list-heads", out]).slice(0, 40)}^{tree}`,
                  ]),
                }
              : { kind: "none" },
            received: false,
            ...state.more,
          };
          if (what === "received") {
            state.received.push(receipt);
            if (receipt !== receiptOf(says)) return { reply: '{"failed":"another"}' };
          }
          return {
            reply: JSON.stringify({
              state: { ...says, received: what === "received" },
              ...(what === "report" ? { report: REPORT } : {}),
            }),
          };
        }),
      fetch: (args, file) =>
        Effect.sync(() => {
          asked.push(args[0]!);
          copyFileSync(out, file);
          if (state.lost-- > 0) truncateSync(file, 100);
          return undefined;
        }),
    },
  };
  return {
    dir,
    repo,
    there,
    sha,
    git,
    vm,
    out,
    commit,
    deliver,
    state,
    asked,
    keep,
    mine,
    side,
    /** Everything in the owner's repository that somebody would miss or wonder about. */
    refs: () => git(["for-each-ref"]),
    receive: () =>
      Effect.runPromise(
        receiveFromCloud(client, PLAN).pipe(
          Effect.catch((error) => Effect.succeed({ no: String(error.userMessage) })),
        ),
      ),
    protect: async (paths: ReadonlyArray<string>) => {
      const { repoSettingsPath } = await Effect.runPromise(
        resolveDoPaths({ repoDir: repo, env: { FCKTORY_HOME: join(dir, "home") } }),
      );
      mkdirSync(dirname(repoSettingsPath), { recursive: true, mode: 0o700 });
      writeFileSync(
        repoSettingsPath,
        JSON.stringify({ visibility: "private", protectedPaths: paths }),
        { mode: 0o600 },
      );
    },
  };
};
type World = ReturnType<typeof makeWorld>;

const change = (world: World) => () => {
  writeFileSync(join(world.there, "a.txt"), "three\n");
  writeFileSync(join(world.there, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("a.txt", join(world.there, "link"));
  rmSync(join(world.there, "keep.txt"));
};

/** Nothing came of it here, and the machine still has it. */
const refused = async (world: World, why: string) => {
  const before = world.refs();
  expect(await world.receive()).toEqual({ no: expect.stringContaining(why) });
  expect(world.refs()).toBe(before);
  expect(readdirSync(world.mine).toSorted()).toEqual(["from.json", "order.json"]);
  expect(world.state.received).toEqual([]);
};

/** A bundle of refs that are made with `make`, in place of the one of the run. */
const forged = (world: World, refs: ReadonlyArray<string>, not = `^${world.sha}`) => {
  rmSync(world.out, { force: true });
  world.vm(["bundle", "create", "-q", world.out, ...refs, not]);
};
const OUT = "refs/fcktory/out";
/** A commit on `parents` with a tree that git itself would not make of a work tree. */
const treeCommit = (world: World, entries: string, ...parents: ReadonlyArray<string>) => {
  const tree = world.vm(["mktree", "--missing"], entries);
  const commit = world.vm(
    ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent])],
    "m",
  );
  world.vm(["update-ref", OUT, commit]);
  forged(world, [OUT]);
};

describe.concurrent("the branch of a run on the machine", { timeout: 60_000 }, () => {
  it("is made here with the same files, by the owner, on the commit that was sent", async ({
    world,
  }) => {
    const theirs = world.commit(change(world));
    await world.deliver(theirs);
    // The owner went on meanwhile.
    writeFileSync(join(world.repo, "a.txt"), "mine\n");
    world.git(["commit", "-qam", "mine"]);
    const head = world.git(["rev-parse", "HEAD"]);
    const came = await world.receive();
    const commit = world.git(["rev-parse", BRANCH]);
    expect(came).toMatchObject({ branch: `fcktory/${RUN}`, commitSha: commit });
    expect(world.git(["rev-parse", `${commit}^{tree}`])).toBe(
      world.vm(["rev-parse", `${theirs}^{tree}`]),
    );
    expect(world.git(["log", "-1", "--format=%P|%an|%ce|%B", commit])).toBe(
      `${world.sha}|Owner|owner@example.com|直した\n\nfcktory-run: ${RUN}`,
    );
    expect(world.git(["rev-parse", "HEAD"])).toBe(head);
    expect(world.git(["status", "--porcelain"])).toBe("");
    expect(world.git(["for-each-ref", "refs/fcktory"])).toBe("");
    expect(world.state.received).toHaveLength(1);
    // From here on it is the owner's, who may do away with it.
    world.git(["update-ref", "-d", BRANCH]);
    expect(await world.receive()).toMatchObject({ commitSha: commit });
    expect(world.refs()).not.toContain(BRANCH);
    expect(world.state.received).toHaveLength(1);
  });

  it("is one branch when it was cut off before it was on record here", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    await world.receive();
    const commit = world.git(["rev-parse", BRANCH]);
    for (const file of ["saved.json", "received.json", "report.md"]) rmSync(join(world.mine, file));
    expect(await world.receive()).toMatchObject({ commitSha: commit });
    expect(world.git(["for-each-ref", "refs/heads/fcktory"]).split("\n")).toHaveLength(1);
  });

  it("is never put over one of the owner's", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    world.git(["update-ref", BRANCH, world.sha]);
    await refused(world, "すでに別のコミット");
  });

  // On the Mac, too, a job makes its branch when the owner approved its last tree.
  describe("with a protected place", () => {
    const touched = ["keep.txt", "run.sh"];
    /** `said` keeps an answer of the owner's: an approval of this very tree, but for `more`. */
    const guarded = async (world: World) => {
      const commit = world.commit(change(world));
      await world.deliver(commit);
      await world.protect(touched);
      const treeSha = world.vm(["rev-parse", `${commit}^{tree}`]);
      const said = (number: string, more: object = {}) =>
        world.keep(`answer-${number.repeat(16)}.json`, {
          nth: 1,
          gate: "g",
          port: "approve",
          treeSha,
          touched,
          ...more,
        });
      const before = world.refs();
      const isRefused = async () => {
        expect(await world.receive()).toEqual({ no: expect.stringContaining("protectedPaths") });
        expect(world.refs()).toBe(before);
      };
      return { treeSha, said, isRefused };
    };

    it.for<readonly [string, object | undefined]>([
      ["nobody was asked", undefined],
      ["it was pushed back", { port: "pushback" }],
      ["it was discarded", { port: "discard" }],
      ["another tree was approved", { treeSha: "0".repeat(40) }],
      ["only some of the places were shown", { touched: ["keep.txt"] }],
      ["none of the places was shown", { touched: [] }],
    ])("is not made when %s", async ([, answer], { world }) => {
      const { said, isRefused } = await guarded(world);
      if (answer !== undefined) said("0", answer);
      await isRefused();
    });

    it("is made when the owner's last word approved this very tree and its places", async ({
      world,
    }) => {
      const { treeSha, said, isRefused } = await guarded(world);
      said("0");
      // Of the same tree, but the last word was another.
      said("1", { gate: "h", nth: 2, port: "pushback" });
      await isRefused();
      said("2", { gate: "i", nth: 3 });
      expect(await world.receive()).toMatchObject({ branch: `fcktory/${RUN}` });
      expect(world.git(["rev-parse", `${BRANCH}^{tree}`])).toBe(treeSha);
    });
  });

  it.for<readonly [string, string, (there: string) => void]>([
    ["taken away by a new name", "keep.txt", (at) => renameSync(`${at}/keep.txt`, `${at}/new.txt`)],
    ["there by a new name", "new.txt", (at) => renameSync(`${at}/keep.txt`, `${at}/new.txt`)],
    [
      "a link now",
      "a.txt",
      (at) => {
        rmSync(`${at}/a.txt`);
        symlinkSync("keep.txt", `${at}/a.txt`);
      },
    ],
    ["to be run now", "a.txt", (at) => chmodSync(`${at}/a.txt`, 0o755)],
  ])(
    "has no protected place that is %s without the owner's word for it",
    async ([, path, make], { world }) => {
      const commit = world.commit(() => make(world.there));
      await world.deliver(commit);
      await world.protect([path]);
      const treeSha = world.vm(["rev-parse", `${commit}^{tree}`]);
      const approve = { nth: 1, gate: "g", port: "approve", treeSha };
      world.keep(`answer-${"0".repeat(16)}.json`, { ...approve, touched: [] });
      expect(await world.receive()).toEqual({ no: expect.stringContaining("protectedPaths") });
      world.keep(`answer-${"0".repeat(16)}.json`, { ...approve, touched: [path] });
      expect(await world.receive()).toMatchObject({ branch: `fcktory/${RUN}` });
    },
  );

  it("is asked for again when it did not come whole", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    world.state.lost = 1;
    expect(await world.receive()).toMatchObject({ branch: `fcktory/${RUN}` });
    expect(world.asked.filter((what) => what === "bundle")).toHaveLength(2);
  });

  it("is none when it never comes whole", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    world.state.lost = 9;
    await refused(world, "束");
  });

  it("is none of a plan that was to make none", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    world.keep("order.json", {
      version: 1,
      planId: PLAN,
      baseCommitSha: world.sha,
      request: { request: "r", flow: "checks" },
      settings: {},
    });
    await refused(world, "頼んでいない");
  });

  it("is none of a run that did not come to its end", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    world.state.more = { status: "failed" };
    await refused(world, "頼んでいない");
  });

  // Audit 1: Sol 1.
  it.for([
    ["without the bundle", { result: { kind: "branch", treeSha: "0".repeat(40) } }, "返事の形"],
    ["without a word on it", { result: undefined }, "成果があるか"],
    [
      "that is another",
      { result: { kind: "branch", bundleSha256: "BUNDLE", treeSha: "0".repeat(40) } },
      "木",
    ],
  ] as const)("is not taken for received %s", async ([, more, why], { world }) => {
    await world.deliver(world.commit(change(world)));
    const digest = await Effect.runPromise(fileDigest(world.out));
    world.state.more = JSON.parse(JSON.stringify(more).replace("BUNDLE", digest)) as object;
    if (more.result === undefined) world.state.more = more;
    await refused(world, why);
  });

  it("is none of a run that changed nothing, and says so", async ({ world }) => {
    const came = await world.receive();
    expect(came).toMatchObject({ status: "completed", report: REPORT });
    expect(came).not.toHaveProperty("branch");
    expect(world.state.received).toHaveLength(1);
  });

  // Audit 1: Sol 2.
  it("is told of as it is now when the machine hears of it later", async ({ world }) => {
    await world.deliver(world.commit(change(world)));
    world.state.deaf = true;
    expect(await world.receive()).not.toHaveProperty("branchNow");
    const commit = world.git(["rev-parse", BRANCH]);
    expect(await world.receive()).toMatchObject({ commitSha: commit, branchNow: "there" });
    world.git(["update-ref", BRANCH, world.sha]);
    expect(await world.receive()).toMatchObject({ commitSha: commit, branchNow: "moved" });
    world.git(["update-ref", "-d", BRANCH]);
    // Audit 2: Sol 1. One below its name is another.
    world.git(["update-ref", `${BRANCH}/follow-up`, commit]);
    world.state.deaf = false;
    expect(await world.receive()).toMatchObject({ commitSha: commit, branchNow: "gone" });
    // It is not made again, and nothing waits for it.
    expect(world.git(["for-each-ref", "--format=%(refname)", BRANCH])).toBe(`${BRANCH}/follow-up`);
    expect(world.state.received).toHaveLength(1);
    expect(existsSync(join(world.mine, "received.json"))).toBe(true);
  });

  it("does not touch what the owner protects", async ({ world }) => {
    await world.protect(["keep.txt"]);
    await world.deliver(world.commit(change(world)));
    await refused(world, "keep.txt");
  });

  it("is one commit, whose parent is the commit that was sent", async ({ world }) => {
    world.commit(() => writeFileSync(join(world.there, "b"), "b"));
    await world.deliver(world.commit(() => writeFileSync(join(world.there, "c"), "c")));
    await refused(world, "コミット 1 つ");
  });

  it("is on no other commit", async ({ world }) => {
    const tree = world.vm(["rev-parse", "HEAD^{tree}"]);
    const root = world.vm(["commit-tree", tree], "root");
    world.vm(["update-ref", OUT, root]);
    forged(world, [OUT]);
    await refused(world, "コミット 1 つ");
  });

  it("comes under its one name", async ({ world }) => {
    const commit = world.commit(change(world));
    world.vm(["update-ref", OUT, commit]);
    world.vm(["update-ref", "refs/heads/more", commit]);
    forged(world, [OUT, "refs/heads/more"]);
    await refused(world, "参照");
    forged(world, ["refs/heads/more"]);
    await refused(world, "参照");
  });

  it.for([
    [".git at the root", "100644 blob ID\t.git\n"],
    ["a way up", "040000 tree TREE\t..\n"],
    ["a submodule", "160000 commit COMMIT\tsub\n"],
    ["another .git", "040000 tree GIT\tsub\n"],
    ["a name that is .git on a Mac", "100644 blob ID\t.g\u200cit\n"],
  ] as const)("has no %s in it", async ([, entry], { world }) => {
    const id = world.vm(["rev-parse", "HEAD:a.txt"]);
    treeCommit(
      world,
      entry
        .replace("ID", id)
        .replace("TREE", world.vm(["rev-parse", "HEAD^{tree}"]))
        .replace("GIT", () => world.vm(["mktree"], `100644 blob ${id}\t.GIT\n`))
        .replace("COMMIT", world.sha),
      world.sha,
    );
    await refused(world, "");
  });

  it("names nothing that did not come with it, though the owner has it", async ({ world }) => {
    const secret = world.git(["hash-object", "-w", "--stdin"], "of another branch\n");
    const kept = world.vm(["hash-object", "-w", "--stdin"], "of another branch\n");
    expect(kept).toBe(secret);
    treeCommit(world, `100644 blob ${secret}\ta.txt\n`, world.sha);
    // The same bundle, with the pack of the commit and its tree alone.
    const bytes = readFileSync(world.out);
    const head = bytes.subarray(0, bytes.indexOf("\n\n") + 2);
    const [commit, tree] = world.vm(["rev-parse", OUT, `${OUT}^{tree}`]).split("\n");
    const pack = execFileSync("git", ["-C", world.there, "pack-objects", "--stdout", "-q"], {
      input: `${commit}\n${tree}\n`,
    });
    writeFileSync(world.out, Buffer.concat([head, pack]));
    await refused(world, "");
  });

  // Audit 1: Neon B1. A few objects that come to very much, once they are files.
  it("is not unpacked past its limit", async ({ world }) => {
    const file = join(world.there, "big");
    writeFileSync(file, "");
    truncateSync(file, 10 * 2 ** 20);
    const blob = world.vm(["hash-object", "-w", "big"]);
    treeCommit(
      world,
      Array.from({ length: 110 }, (_, i) => `100644 blob ${blob}\tf${i}\n`).join(""),
      world.sha,
    );
    await refused(world, "広げると");
  });

  it("has no more files and folders than a run may make", async ({ world }) => {
    let entries = `100644 blob ${world.vm(["rev-parse", "HEAD:a.txt"])}\tf`;
    const ten = () => `${Array.from({ length: 10 }, (_, i) => `${entries}${i}`).join("\n")}\n`;
    for (let depth = 0; depth < 4; depth += 1)
      entries = `040000 tree ${world.vm(["mktree"], ten())}\td`;
    treeCommit(world, ten(), world.sha);
    await refused(world, "100000 個");
  });

  // Audit 1: Neon B2.
  const TWINS = [
    ["in case", ["a.txt", "A.TXT"]],
    ["in how a letter is written", ["\u00e9", "e\u0301"]],
  ] as const;
  it.for(TWINS)("has no two names that differ only %s", async ([, names], { world }) => {
    const id = world.vm(["rev-parse", "HEAD:a.txt"]);
    treeCommit(world, names.map((name) => `100644 blob ${id}\t${name}\n`).join(""), world.sha);
    await refused(world, "同じ名前");
  });

  it("has no two folders that are one on a Mac", async ({ world }) => {
    const id = world.vm(["rev-parse", "HEAD:a.txt"]);
    const [x, y] = ["x", "y"].map((name) => world.vm(["mktree"], `100644 blob ${id}\t${name}\n`));
    treeCommit(world, `040000 tree ${x}\tSub\n040000 tree ${y}\tsub\n`, world.sha);
    await refused(world, "同じ名前");
  });

  // Audit 2: Sol 2.
  it("has no name that is too long for a disk", async ({ world }) => {
    const id = world.vm(["rev-parse", "HEAD:a.txt"]);
    // 86 letters of three bytes: 258, though a Mac would count the letters.
    for (const name of ["a".repeat(256), "あ".repeat(86)]) {
      treeCommit(world, `100644 blob ${id}\t${name}\n`, world.sha);
      await refused(world, "長すぎる");
    }
    let entry = `100644 blob ${id}\tf`;
    for (let depth = 0; depth < 5; depth += 1)
      entry = `040000 tree ${world.vm(["mktree"], `${entry}\n`)}\t${"d".repeat(255)}`;
    treeCommit(world, `${entry}\n`, world.sha);
    await refused(world, "長すぎる");
    treeCommit(world, `100644 blob ${id}\t${"a".repeat(255)}\n`, world.sha);
    expect(await world.receive()).toMatchObject({ branch: `fcktory/${RUN}` });
  });

  it("may have such names that were there before, and no third", async () => {
    const world = makeWorld({ twins: true });
    try {
      const id = world.vm(["rev-parse", "HEAD:a.txt"]);
      const twins = `100644 blob ${id}\ta.txt\n100644 blob ${id}\tA.txt\n`;
      treeCommit(world, `${twins}100644 blob ${id}\tA.TXT\n`, world.sha);
      await refused(world, "A.TXT");
      treeCommit(world, `${twins}100644 blob ${id}\tb\n`, world.sha);
      expect(await world.receive()).toMatchObject({ branch: `fcktory/${RUN}` });
    } finally {
      rmSync(world.dir, { recursive: true, force: true });
    }
  });
});

describe.concurrent("the bundle on the machine", { timeout: 60_000 }, () => {
  it("stays the same once it is made, and is none without a branch", async ({ world }) => {
    const first = await world.deliver(world.commit(change(world)));
    world.commit(() => writeFileSync(join(world.there, "b"), "b"));
    expect(await Effect.runPromise(cloudBundle(world.side, PLAN, world.sha))).toEqual(first);
    expect(world.vm(["bundle", "list-heads", world.out])).toMatch(
      /^[0-9a-f]{40} refs\/fcktory\/out$/,
    );
    rmSync(join(world.side.home, "plans", PLAN, "delivered.json"));
    expect(await Effect.runPromise(cloudBundle(world.side, PLAN, world.sha))).toBeUndefined();
  });

  // Audit 1: Sol 1.
  it("is said to be there or not, and never left out", async () => {
    const said = (json: object, bundle?: Parameters<typeof resultOf>[1]) =>
      Effect.runPromise(Effect.result(resultOf(json, bundle))).then((result) =>
        result._tag === "Success" ? result.success : "refused",
      );
    const branch = { kind: "branch", bundleSha256: "b", treeSha: "t" } as const;
    const deliver = { flow: "implement", outcome: { kind: "deliver" } };
    expect(await said(deliver, branch)).toEqual(branch);
    expect(await said(deliver)).toBe("refused");
    expect(await said({ flow: "implement", outcome: { kind: "empty" } })).toEqual({ kind: "none" });
    expect(await said({ flow: "checks", outcome: { kind: "deliver" } })).toEqual({ kind: "none" });
  });
});
