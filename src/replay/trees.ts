import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { CaptureError, failCapture, runGit } from "../capture/capture.ts";
import { EMPTY_TREE, isTreeSha } from "../tree/git-args.ts";

const uncopied = (error: unknown) =>
  new CaptureError({ kind: "IoError", message: `cannot copy the bundle: ${String(error)}` });

/** The bundle as it was checked, in a file nobody else writes, for as long as git reads it. */
const copyOf = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.try({
        try: () => mkdtempSync(join(tmpdir(), "fck-bundle-")),
        catch: uncopied,
      }),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    const file = join(dir, "trees.bundle");
    yield* Effect.try({
      try: () => writeFileSync(file, bytes, { mode: 0o600, flag: "wx" }),
      catch: uncopied,
    });
    return file;
  });

/**
 * Has `treeSha` of a case in trees.git: it is there, or it comes from the case's bundle. Git
 * looks at every object it takes in (fsck), and the tree must be the very one the case names;
 * a ref keeps it from then on. Doing it again changes nothing.
 */
export const takeInTree = (options: {
  readonly treesDir: string;
  readonly treeSha: string;
  /** The case's integritySha256: another case never moves this one's ref. */
  readonly caseDigest: string;
  readonly name: string;
  readonly bundle?: { readonly bytes: Uint8Array; readonly ref: string } | undefined;
}) =>
  Effect.gen(function* () {
    const { treesDir, treeSha, bundle } = options;
    if (!isTreeSha(treeSha)) return yield* failCapture("GitFailed", `not a tree: ${treeSha}`);
    if (treeSha === EMPTY_TREE) return yield* Effect.asVoid(runGit(treesDir, ["mktree"]));
    const type = yield* runGit(treesDir, ["cat-file", "-t", treeSha]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    const ref = `refs/fcktory/replays/${options.caseDigest}/${options.name}`;
    const held = runGit(treesDir, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]);
    if (type.trim() === "tree") {
      const isHeld = Effect.map(
        Effect.catch(held, () => Effect.succeed("")),
        (found) => found.trim() === treeSha,
      );
      if (yield* isHeld) return;
      return yield* Effect.asVoid(runGit(treesDir, ["update-ref", ref, treeSha])).pipe(
        // Another replay of the case may be at the same ref, for the same tree.
        Effect.catch((error) =>
          Effect.flatMap(isHeld, (is) => (is ? Effect.void : Effect.fail(error))),
        ),
      );
    }
    if (bundle === undefined) {
      return yield* failCapture(
        "GitFailed",
        `tree ${treeSha} is neither in the case's bundle nor in ${treesDir}`,
      );
    }
    yield* Effect.gen(function* () {
      const file = yield* copyOf(bundle.bytes);
      yield* runGit(
        treesDir,
        [
          "-c",
          "fetch.fsckObjects=true",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          file,
          `+${bundle.ref}:${ref}`,
        ],
        { timeoutMs: 120_000 },
      );
      const found = (yield* held).trim();
      if (found !== treeSha) {
        return yield* failCapture(
          "BundleIntegrityMismatch",
          `the bundle's ${options.name} is tree ${found}, not the case's ${treeSha}`,
        );
      }
    }).pipe(
      Effect.scoped,
      // Whatever went wrong, the ref keeps nothing that is not the case's tree.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : Effect.ignore(runGit(treesDir, ["update-ref", "-d", ref])),
      ),
    );
  });
