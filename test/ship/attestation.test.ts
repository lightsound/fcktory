import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import type { Attestation } from "../../src/schema/types.ts";
import {
  buildShipStamp,
  ShipStampError,
  verifyShipStamp,
  type BuildShipStampInput,
} from "../../src/ship/attestation.ts";

const BASE_TREE = "a".repeat(40);
const TARGET_TREE = "b".repeat(40);
const OTHER_TREE = "c".repeat(40);
const POLICY_DIGEST = "1".repeat(64);
const OTHER_POLICY = "2".repeat(64);
const TOOLCHAIN = "toolchain-" + "3".repeat(64) + "+v1";
const DEPS = "lock-" + "4".repeat(64);
const SPEC_LINT = "5".repeat(64);
const SPEC_TEST = "6".repeat(64);

const makeApproval = (
  overrides: Partial<Extract<Attestation, { readonly kind: "human_approval" }>> = {},
): Extract<Attestation, { readonly kind: "human_approval" }> => ({
  kind: "human_approval",
  gateId: "gate-1",
  port: "approve",
  sourceTreeSha: TARGET_TREE,
  policyDigest: POLICY_DIGEST,
  seq: 10,
  ...overrides,
});

const makeProof = (
  checkId: string,
  checkSpecDigest: string,
  overrides: Partial<Extract<Attestation, { readonly kind: "machine_proof" }>> = {},
): Extract<Attestation, { readonly kind: "machine_proof" }> => ({
  kind: "machine_proof",
  checkId,
  checkSpecDigest,
  toolchainDigest: TOOLCHAIN,
  depsDigest: DEPS,
  treeSha: TARGET_TREE,
  treeKind: "source",
  status: "pass",
  covers: ["types", "lint"],
  seq: 12,
  ...overrides,
});

const validInput = (overrides: Partial<BuildShipStampInput> = {}): BuildShipStampInput => ({
  runId: "run-2026-01",
  nodeId: "ship-pr",
  treeSha: TARGET_TREE,
  baseTreeSha: BASE_TREE,
  policyDigest: POLICY_DIGEST,
  env: {
    baseTreeSha: BASE_TREE,
    toolchainDigest: TOOLCHAIN,
    depsDigest: DEPS,
  },
  requiredChecks: ["test", "lint"],
  checkSpecDigests: {
    lint: SPEC_LINT,
    test: SPEC_TEST,
  },
  attestations: [
    makeApproval(),
    makeProof("test", SPEC_TEST, { seq: 15, covers: ["unit", "integration"] }),
    makeProof("lint", SPEC_LINT, { seq: 14, covers: ["format", "ast"] }),
  ],
  ...overrides,
});

const runOk = async <A>(effect: Effect.Effect<A, ShipStampError>): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    throw new Error(`expected success, got failure: ${JSON.stringify(exit.cause)}`);
  }
  return exit.value;
};

const runErr = async <A>(effect: Effect.Effect<A, ShipStampError>): Promise<ShipStampError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) {
    throw new Error(`expected ShipStampError, got success: ${JSON.stringify(exit.value)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail" || !(reason.error instanceof ShipStampError)) {
    throw new Error(`expected ShipStampError failure, got: ${JSON.stringify(exit.cause)}`);
  }
  return reason.error;
};

describe("buildShipStamp", () => {
  it("builds deterministic trailers, note JSON, and 64-hex SHA-256 digest", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    expect(stamp.attestationsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(stamp.commitMessage).toBe(
      [
        "fcktory: ship run-2026-01",
        "",
        "Fcktory-Run: run-2026-01",
        `Fcktory-Attestations: sha256:${stamp.attestationsDigest}`,
        `Fcktory-Tree: ${TARGET_TREE}`,
        `Fcktory-Policy: ${POLICY_DIGEST}`,
        "",
      ].join("\n"),
    );
    const parsedNote = JSON.parse(stamp.noteJson) as Record<string, unknown>;
    expect(parsedNote.v).toBe(1);
    expect(parsedNote.runId).toBe("run-2026-01");
    expect(parsedNote.nodeId).toBe("ship-pr");
    expect(parsedNote.treeSha).toBe(TARGET_TREE);
    expect(parsedNote.baseTreeSha).toBe(BASE_TREE);
    expect(parsedNote.policyDigest).toBe(POLICY_DIGEST);
    expect(parsedNote.attestationsDigest).toBe(stamp.attestationsDigest);
    expect(
      stamp.attestations.map((a) => (a.kind === "human_approval" ? "approval" : a.checkId)),
    ).toEqual(["approval", "lint", "test"]);
  });

  it("is order-independent across attestations, requiredChecks, and covers", async () => {
    const a = await runOk(buildShipStamp(validInput()));
    const b = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: ["lint", "test", "lint"],
          attestations: [
            makeProof("lint", SPEC_LINT, { seq: 14, covers: ["ast", "format", "ast"] }),
            makeApproval(),
            makeProof("test", SPEC_TEST, { seq: 15, covers: ["integration", "unit"] }),
          ],
        }),
      ),
    );
    expect(b.attestationsDigest).toBe(a.attestationsDigest);
    expect(b.noteJson).toBe(a.noteJson);
    expect(b.commitMessage).toBe(a.commitMessage);
  });

  it("adopts the latest consistent human approval and latest matching proof (including reverse seq order, B10)", async () => {
    const stamp = await runOk(
      buildShipStamp(
        validInput({
          attestations: [
            makeApproval({ seq: 5, gateId: "gate-1" }),
            makeApproval({ seq: 20, gateId: "gate-2" }),
            makeProof("lint", SPEC_LINT, { seq: 11 }),
            makeProof("lint", SPEC_LINT, { seq: 18 }),
            makeProof("test", SPEC_TEST, { seq: 19 }),
          ],
        }),
      ),
    );
    expect(stamp.attestations[0]).toMatchObject({
      kind: "human_approval",
      seq: 20,
      gateId: "gate-2",
    });
    expect(stamp.attestations[1]).toMatchObject({
      kind: "machine_proof",
      checkId: "lint",
      seq: 18,
    });

    // High seq placed BEFORE low seq: must still select seq 18 / 20, not the array tail.
    const reversed = await runOk(
      buildShipStamp(
        validInput({
          attestations: [
            makeApproval({ seq: 20, gateId: "gate-2" }),
            makeApproval({ seq: 5, gateId: "gate-1" }),
            makeProof("lint", SPEC_LINT, { seq: 18 }),
            makeProof("lint", SPEC_LINT, { seq: 11 }),
            makeProof("test", SPEC_TEST, { seq: 19 }),
          ],
        }),
      ),
    );
    expect(reversed.attestations[0]).toMatchObject({
      kind: "human_approval",
      seq: 20,
      gateId: "gate-2",
    });
    expect(reversed.attestations[1]).toMatchObject({
      kind: "machine_proof",
      checkId: "lint",
      seq: 18,
    });
    expect(reversed.attestationsDigest).toBe(stamp.attestationsDigest);
  });

  it("supports custom single-line commit titles", async () => {
    const stamp = await runOk(buildShipStamp(validInput({ title: "feat: add attested shipping" })));
    expect(stamp.commitMessage.startsWith("feat: add attested shipping\n\nFcktory-Run: ")).toBe(
      true,
    );
  });

  it("rejects missing human approval", async () => {
    const err = await runErr(
      buildShipStamp(
        validInput({
          attestations: [
            makeProof("lint", SPEC_LINT, { seq: 14 }),
            makeProof("test", SPEC_TEST, { seq: 15 }),
          ],
        }),
      ),
    );
    expect(err.code).toBe("missing_approval");
  });

  it("rejects non-approve, artifact-only, wrong-tree, wrong-policy, and conflicting approvals", async () => {
    for (const attestations of [
      [
        makeApproval({ port: "reject" }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval({ sourceTreeSha: undefined, artifactDigest: "f".repeat(64) }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval({ sourceTreeSha: OTHER_TREE }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval({ seq: 10, sourceTreeSha: TARGET_TREE }),
        makeApproval({ seq: 11, sourceTreeSha: OTHER_TREE }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval({ policyDigest: OTHER_POLICY }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval({ seq: 10, selectedKey: "opt-a" }),
        makeApproval({ seq: 11, selectedKey: "opt-b" }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval({ seq: 10, gateId: "gate-a" }),
        makeApproval({ seq: 10, gateId: "gate-b" }),
        makeProof("lint", SPEC_LINT),
        makeProof("test", SPEC_TEST),
      ],
    ]) {
      const err = await runErr(buildShipStamp(validInput({ attestations })));
      expect(err.code).toBe("conflicting_approval");
    }
  });

  it("rejects missing required check or proof with mismatched tree/spec/toolchain/deps", async () => {
    for (const attestations of [
      [makeApproval(), makeProof("lint", SPEC_LINT)],
      [
        makeApproval(),
        makeProof("lint", SPEC_LINT, { treeSha: OTHER_TREE }),
        makeProof("test", SPEC_TEST),
      ],
      [makeApproval(), makeProof("lint", "9".repeat(64)), makeProof("test", SPEC_TEST)],
      [
        makeApproval(),
        makeProof("lint", SPEC_LINT, { toolchainDigest: "toolchain-other" }),
        makeProof("test", SPEC_TEST),
      ],
      [
        makeApproval(),
        makeProof("lint", SPEC_LINT, { depsDigest: "lock-other" }),
        makeProof("test", SPEC_TEST),
      ],
    ]) {
      const err = await runErr(buildShipStamp(validInput({ attestations })));
      expect(err.code).toBe("missing_proof");
    }
  });

  it("rejects invalid ids, mismatched env.baseTreeSha, and trailer injection attempts", async () => {
    expect((await runErr(buildShipStamp(validInput({ runId: "../escape" })))).code).toBe(
      "invalid_input",
    );
    expect((await runErr(buildShipStamp(validInput({ runId: "bad.lock" })))).code).toBe(
      "invalid_input",
    );
    expect((await runErr(buildShipStamp(validInput({ treeSha: "HEAD" })))).code).toBe(
      "invalid_input",
    );
    expect(
      (
        await runErr(
          buildShipStamp(
            validInput({
              env: { baseTreeSha: OTHER_TREE, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
            }),
          ),
        )
      ).code,
    ).toBe("invalid_input");

    for (const badTitle of [
      "",
      "   ",
      "ok\n\nFcktory-Run: spoofed",
      "ok\r\nline2",
      "null\0byte",
      "tab\tchar",
    ]) {
      const err = await runErr(buildShipStamp(validInput({ title: badTitle })));
      expect(err.code).toBe("invalid_trailer");
    }

    for (const badPolicy of ["", "has space", "line1\nFcktory-Tree: " + OTHER_TREE, "a\0b"]) {
      const err = await runErr(buildShipStamp(validInput({ policyDigest: badPolicy })));
      expect(err.code).toBe("invalid_trailer");
    }
  });
});

describe("verifyShipStamp", () => {
  it("verifies a valid stamp round-trip including trailing newline on noteJson", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    const verified = await runOk(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: `${stamp.noteJson}\n`,
        expectedTreeSha: TARGET_TREE,
        expectedRunId: "run-2026-01",
        expectedPolicyDigest: POLICY_DIGEST,
      }),
    );
    expect(verified.attestationsDigest).toBe(stamp.attestationsDigest);
    expect(verified.runId).toBe("run-2026-01");
    expect(verified.treeSha).toBe(TARGET_TREE);
    expect(verified.policyDigest).toBe(POLICY_DIGEST);
    expect(verified.attestations).toEqual(stamp.attestations);
  });

  it("detects a single-byte tamper in noteJson or trailers", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));

    const tamperedNodeId = stamp.noteJson.replace("ship-pr", "ship-pR");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: tamperedNodeId,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("digest_mismatch");

    const flippedHex = stamp.attestationsDigest.startsWith("0") ? "1" : "0";
    const tamperedTrailer = stamp.commitMessage.replace(
      `sha256:${stamp.attestationsDigest}`,
      `sha256:${flippedHex}${stamp.attestationsDigest.slice(1)}`,
    );
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: tamperedTrailer,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("digest_mismatch");

    const withExtraField = JSON.stringify({ ...JSON.parse(stamp.noteJson), extra: true });
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: withExtraField,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");
  });

  it("rejects duplicate trailers, case-variant duplicates, and body trailer spoofing", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));

    const duplicateRun = `${stamp.commitMessage}Fcktory-Run: run-2026-01\n`;
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: duplicateRun,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_trailer");

    const caseVariant = `${stamp.commitMessage}fcktory-run: run-2026-01\n`;
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: caseVariant,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_trailer");

    const bodySpoof = stamp.commitMessage.replace(
      "fcktory: ship run-2026-01\n\n",
      "fcktory: ship run-2026-01\n\nFcktory-Run: evil\n\n",
    );
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: bodySpoof,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_trailer");
  });

  it("rejects mismatched expectedTreeSha, expectedRunId, or expectedPolicyDigest", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: OTHER_TREE,
          }),
        )
      ).code,
    ).toBe("subject_mismatch");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRunId: "other-run",
          }),
        )
      ).code,
    ).toBe("subject_mismatch");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedPolicyDigest: OTHER_POLICY,
          }),
        )
      ).code,
    ).toBe("subject_mismatch");
  });

  it("verifies expectedRequiredChecks and rejects missing or mismatched check specs", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    const ok = await runOk(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedBaseTreeSha: BASE_TREE,
        expectedEnv: { baseTreeSha: BASE_TREE, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
        expectedRequiredChecks: ["lint", "test"],
        expectedCheckSpecDigests: { lint: SPEC_LINT, test: SPEC_TEST },
      }),
    );
    expect(ok.attestationsDigest).toBe(stamp.attestationsDigest);

    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint", "test", "security"],
          }),
        )
      ).code,
    ).toBe("missing_proof");

    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint"],
            expectedCheckSpecDigests: { lint: "f".repeat(64) },
          }),
        )
      ).code,
    ).toBe("missing_proof");
  });

  it("allows empty requiredChecks when human approval is valid and stays order-independent with older seq ties", async () => {
    const noChecks = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: [],
          checkSpecDigests: {},
          attestations: [makeApproval()],
        }),
      ),
    );
    const verified = await runOk(
      verifyShipStamp({
        commitMessage: noChecks.commitMessage,
        noteJson: noChecks.noteJson,
        expectedTreeSha: TARGET_TREE,
      }),
    );
    expect(verified.attestations).toHaveLength(1);

    const a = await runOk(
      buildShipStamp(
        validInput({
          attestations: [
            makeApproval({ seq: 20, gateId: "gate-final" }),
            makeApproval({ seq: 10, gateId: "gate-a" }),
            makeApproval({ seq: 10, gateId: "gate-b" }),
            makeProof("lint", SPEC_LINT),
            makeProof("test", SPEC_TEST),
          ],
        }),
      ),
    );
    const b = await runOk(
      buildShipStamp(
        validInput({
          attestations: [
            makeApproval({ seq: 10, gateId: "gate-a" }),
            makeApproval({ seq: 10, gateId: "gate-b" }),
            makeApproval({ seq: 20, gateId: "gate-final" }),
            makeProof("test", SPEC_TEST),
            makeProof("lint", SPEC_LINT),
          ],
        }),
      ),
    );
    expect(a.attestationsDigest).toBe(b.attestationsDigest);
  });

  it("rejects malformed runtime inputs with ShipStampError instead of dying (#3)", async () => {
    const cases: ReadonlyArray<unknown> = [
      null,
      { ...validInput(), runId: 123 },
      { ...validInput(), env: undefined },
      { ...validInput(), attestations: [null] },
      { ...validInput(), requiredChecks: null },
      { ...validInput(), checkSpecDigests: null },
      { ...validInput(), title: 42 },
    ];
    for (const bad of cases) {
      const err = await runErr(buildShipStamp(bad as BuildShipStampInput));
      expect(err.code).toBe("invalid_input");
    }
  });

  it("verifies expectedCheckSpecDigests even when expectedRequiredChecks is omitted (#4, #9)", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    const mismatch = await runErr(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedCheckSpecDigests: { lint: "f".repeat(64) },
      }),
    );
    expect(mismatch.code).toBe("missing_proof");

    const missing = await runErr(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedCheckSpecDigests: { missing: "9".repeat(64) },
      }),
    );
    expect(missing.code).toBe("missing_proof");
  });

  it("rejects Git patch divider lines (---) and matches git interpret-trailers --parse (#7)", async () => {
    for (const badTitle of ["---", "--- release"]) {
      const err = await runErr(buildShipStamp(validInput({ title: badTitle })));
      expect(err.code).toBe("invalid_trailer");
    }

    const stamp = await runOk(buildShipStamp(validInput()));
    const parsedByGit = execFileSync("git", ["interpret-trailers", "--parse"], {
      input: stamp.commitMessage,
      encoding: "utf8",
    }).trim();
    expect(parsedByGit.split("\n")).toEqual([
      "Fcktory-Run: run-2026-01",
      `Fcktory-Attestations: sha256:${stamp.attestationsDigest}`,
      `Fcktory-Tree: ${TARGET_TREE}`,
      `Fcktory-Policy: ${POLICY_DIGEST}`,
    ]);

    const dividerSmuggled = stamp.commitMessage.replace(
      "fcktory: ship run-2026-01\n\n",
      "feat: x\n\nOther-Trailer: spoof\n\n---\n\n",
    );
    const err = await runErr(
      verifyShipStamp({
        commitMessage: dividerSmuggled,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
      }),
    );
    expect(err.code).toBe("invalid_trailer");
  });

  it("rejects duplicate-key or non-canonical noteJson (#8)", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    const dupNote = `{"treeSha":"${OTHER_TREE}",${stamp.noteJson.slice(1)}`;
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: dupNote,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");

    const prettyNote = JSON.stringify(JSON.parse(stamp.noteJson), null, 2);
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: prettyNote,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");

    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: `${stamp.noteJson}\n\n`,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");
  });

  it("parses messages with long newline runs in linear time without backtracking (#10)", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    const trailers = stamp.commitMessage.split("\n\n")[1]!;
    const bloated = `fcktory: ship run-2026-01${"\n".repeat(200_000)}${trailers}\n`;
    const started = performance.now();
    const verified = await runOk(
      verifyShipStamp({
        commitMessage: bloated,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
      }),
    );
    const elapsedMs = performance.now() - started;
    expect(verified.attestationsDigest).toBe(stamp.attestationsDigest);
    expect(elapsedMs).toBeLessThan(250);
  });

  it("checks independent SHA-256 reference digest, reverse order, numeric rounding tamper, and recomputed missing-check rejection (B7, B10)", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    // Independent canonical JSON & SHA-256 reference without calling production canonicalJson.
    const independentPayload =
      `{"attestations":[` +
      `{"gateId":"gate-1","kind":"human_approval","policyDigest":"${POLICY_DIGEST}","port":"approve","seq":10,"sourceTreeSha":"${TARGET_TREE}"},` +
      `{"checkId":"lint","checkSpecDigest":"${SPEC_LINT}","covers":["ast","format"],"depsDigest":"${DEPS}","kind":"machine_proof","seq":14,"status":"pass","toolchainDigest":"${TOOLCHAIN}","treeKind":"source","treeSha":"${TARGET_TREE}"},` +
      `{"checkId":"test","checkSpecDigest":"${SPEC_TEST}","covers":["integration","unit"],"depsDigest":"${DEPS}","kind":"machine_proof","seq":15,"status":"pass","toolchainDigest":"${TOOLCHAIN}","treeKind":"source","treeSha":"${TARGET_TREE}"}` +
      `],"baseTreeSha":"${BASE_TREE}","env":{"baseTreeSha":"${BASE_TREE}","depsDigest":"${DEPS}","toolchainDigest":"${TOOLCHAIN}"},"nodeId":"ship-pr","policyDigest":"${POLICY_DIGEST}","runId":"run-2026-01","treeSha":"${TARGET_TREE}","v":1}`;
    const expectedHash = createHash("sha256").update(independentPayload, "utf8").digest("hex");
    expect(stamp.attestationsDigest).toBe(expectedHash);

    // Numeric rounding tamper in noteJson (seq: 10.0000000000000001 parses to 10 in IEEE-754).
    const roundedSeqNote = stamp.noteJson.replace('"seq":10,', '"seq":10.0000000000000001,');
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: roundedSeqNote,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");

    // Duplicate key tampering on approval port ("port":"reject","port":"approve").
    const dupPortNote = stamp.noteJson.replace(
      '"port":"approve"',
      '"port":"reject","port":"approve"',
    );
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: dupPortNote,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");

    // Validly re-stamped payload with only lint must still fail when expectedRequiredChecks demands test.
    const partialStamp = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: ["lint"],
          checkSpecDigests: { lint: SPEC_LINT },
        }),
      ),
    );
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: partialStamp.commitMessage,
            noteJson: partialStamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint", "test"],
          }),
        )
      ).code,
    ).toBe("missing_proof");
  });

  it("checks every proof in note when expectedCheckSpecDigests is passed without expectedRequiredChecks (B3)", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    // Stamp contains both lint and test; passing only { lint: SPEC_LINT } must reject unverified test proof.
    const err = await runErr(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedCheckSpecDigests: { lint: SPEC_LINT },
      }),
    );
    expect(err.code).toBe("missing_proof");
  });

  it("accepts DSL-valid covers containing empty strings or newlines and empty checkId (B9)", async () => {
    const stamp = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: [""],
          checkSpecDigests: { "": SPEC_LINT },
          attestations: [
            makeApproval(),
            makeProof("", SPEC_LINT, { covers: ["", "a\nb", "types"] }),
          ],
        }),
      ),
    );
    const verified = await runOk(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedRequiredChecks: [""],
        expectedCheckSpecDigests: { "": SPEC_LINT },
      }),
    );
    expect(verified.attestations[1]).toMatchObject({
      kind: "machine_proof",
      checkId: "",
      covers: ["", "a\nb", "types"],
    });
  });

  it("enforces MAX_NOTE_BYTES (8 MiB) consistently in buildShipStamp (B8)", async () => {
    const bigCover = "x".repeat(9 * 1024 * 1024);
    const err = await runErr(
      buildShipStamp(
        validInput({
          requiredChecks: ["lint"],
          checkSpecDigests: { lint: SPEC_LINT },
          attestations: [makeApproval(), makeProof("lint", SPEC_LINT, { covers: [bigCover] })],
        }),
      ),
    );
    expect(err.code).toBe("invalid_input");
  });

  it("rejects Symbol elements in requiredChecks and expectedRequiredChecks without dying (#19)", async () => {
    const buildErr = await runErr(
      buildShipStamp(
        validInput({
          requiredChecks: [Symbol("bad"), "lint"] as unknown as ReadonlyArray<string>,
        }),
      ),
    );
    expect(buildErr.code).toBe("invalid_input");

    const stamp = await runOk(buildShipStamp(validInput()));
    const verifyErr = await runErr(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedRequiredChecks: [Symbol("bad")] as unknown as ReadonlyArray<string>,
      }),
    );
    expect(verifyErr.code).toBe("invalid_input");
  });

  it("accepts well-formed empty/tab nodeId, selectedKey, and artifactDigest that never enter trailers (#22)", async () => {
    for (const [nodeId, selectedKey, artifactDigest] of [
      ["", "", ""],
      ["ship\t1", "opt\t1", "art\t1"],
    ] as const) {
      const stamp = await runOk(
        buildShipStamp(
          validInput({
            nodeId,
            attestations: [
              makeApproval({ selectedKey, artifactDigest }),
              makeProof("lint", SPEC_LINT, { seq: 14 }),
              makeProof("test", SPEC_TEST, { seq: 15 }),
            ],
          }),
        ),
      );
      const verified = await runOk(
        verifyShipStamp({
          commitMessage: stamp.commitMessage,
          noteJson: stamp.noteJson,
          expectedTreeSha: TARGET_TREE,
        }),
      );
      expect(verified.nodeId).toBe(nodeId);
      expect(verified.attestations[0]).toMatchObject({
        kind: "human_approval",
        selectedKey,
        artifactDigest,
      });
    }
  });

  it("allows full checkSpecDigests map with optional unexecuted checks when expectedRequiredChecks is given, while rejecting tampered optional proofs (B3)", async () => {
    const SPEC_OPT = "7".repeat(64);
    const stamp = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: ["test"],
          checkSpecDigests: { test: SPEC_TEST, optional: SPEC_OPT },
          attestations: [makeApproval(), makeProof("test", SPEC_TEST, { seq: 15 })],
        }),
      ),
    );
    // Plan's full checkSpecDigests table includes optional check not in requiredChecks: must pass.
    const verified = await runOk(
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedRequiredChecks: ["test"],
        expectedCheckSpecDigests: { test: SPEC_TEST, optional: SPEC_OPT },
      }),
    );
    expect(verified.attestationsDigest).toBe(stamp.attestationsDigest);

    // Missing required check must still fail.
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["test", "lint"],
            expectedCheckSpecDigests: { test: SPEC_TEST, lint: SPEC_LINT, optional: SPEC_OPT },
          }),
        )
      ).code,
    ).toBe("missing_proof");

    // If an optional proof IS present in the note with a mismatched spec digest, it must fail.
    const stampWithOptional = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: ["test", "optional"],
          checkSpecDigests: { test: SPEC_TEST, optional: "8".repeat(64) },
          attestations: [
            makeApproval(),
            makeProof("test", SPEC_TEST, { seq: 15 }),
            makeProof("optional", "8".repeat(64), { seq: 16 }),
          ],
        }),
      ),
    );
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stampWithOptional.commitMessage,
            noteJson: stampWithOptional.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["test"],
            expectedCheckSpecDigests: { test: SPEC_TEST, optional: SPEC_OPT },
          }),
        )
      ).code,
    ).toBe("missing_proof");
  });

  it("kills core mutation gaps across parseNoteAttestations, parseTrailers, selectApproval/Proofs, and expectedEnv/Specs", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));

    // Helper: build a self-consistent noteJson + commitMessage with recomputed SHA-256 so
    // digest_mismatch never masks schema/invariant bugs inside parseNoteAttestations.
    const canonicalTestJson = (value: unknown): string => {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalTestJson(item)).join(",")}]`;
      }
      if (typeof value === "object" && value !== null) {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record)
          .toSorted()
          .map((k) => `${JSON.stringify(k)}:${canonicalTestJson(record[k])}`)
          .join(",")}}`;
      }
      return JSON.stringify(value);
    };
    const restampRaw = (payload: Record<string, unknown>) => {
      const canonicalPayload = canonicalTestJson(payload);
      const digest = createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
      const full = { ...payload, attestationsDigest: digest };
      const noteJson = canonicalTestJson(full);
      const commitMessage = [
        "fcktory: ship run-2026-01",
        "",
        `Fcktory-Run: ${String(payload.runId)}`,
        `Fcktory-Attestations: sha256:${digest}`,
        `Fcktory-Tree: ${String(payload.treeSha)}`,
        `Fcktory-Policy: ${String(payload.policyDigest)}`,
        "",
      ].join("\n");
      return { commitMessage, noteJson };
    };
    const basePayload = (attestations: ReadonlyArray<unknown>) => ({
      attestations,
      baseTreeSha: BASE_TREE,
      env: { baseTreeSha: BASE_TREE, depsDigest: DEPS, toolchainDigest: TOOLCHAIN },
      nodeId: "ship-pr",
      policyDigest: POLICY_DIGEST,
      runId: "run-2026-01",
      treeSha: TARGET_TREE,
      v: 1,
    });
    const goodApproval = {
      gateId: "gate-1",
      kind: "human_approval",
      policyDigest: POLICY_DIGEST,
      port: "approve",
      seq: 10,
      sourceTreeSha: TARGET_TREE,
    };
    const goodProof = {
      checkId: "lint",
      checkSpecDigest: SPEC_LINT,
      covers: ["ast", "format"],
      depsDigest: DEPS,
      kind: "machine_proof",
      seq: 14,
      status: "pass",
      toolchainDigest: TOOLCHAIN,
      treeKind: "source",
      treeSha: TARGET_TREE,
    };

    // 1) parseNoteAttestations invariants (with valid recomputed digest!)
    for (const badAttestations of [
      [],
      [null],
      [{ ...goodApproval, extra: 1 }],
      [{ ...goodApproval, kind: "machine_proof" }],
      [{ ...goodApproval, gateId: "" }],
      [{ ...goodApproval, port: "reject" }],
      [{ ...goodApproval, sourceTreeSha: OTHER_TREE }],
      [{ ...goodApproval, policyDigest: OTHER_POLICY }],
      [{ ...goodApproval, seq: 0 }],
      [{ ...goodApproval, selectedKey: 123 }],
      [{ ...goodApproval, artifactDigest: 123 }],
      [goodApproval, null],
      [goodApproval, { ...goodProof, extra: 1 }],
      [goodApproval, { ...goodProof, kind: "human_approval" }],
      [goodApproval, { ...goodProof, checkId: 123 }],
      [goodApproval, { ...goodProof, checkSpecDigest: "" }],
      [goodApproval, { ...goodProof, toolchainDigest: "wrong" }],
      [goodApproval, { ...goodProof, depsDigest: "wrong" }],
      [goodApproval, { ...goodProof, treeSha: OTHER_TREE }],
      [goodApproval, { ...goodProof, treeKind: "invalid" }],
      [goodApproval, { ...goodProof, status: "fail" }],
      [goodApproval, { ...goodProof, seq: 0 }],
      [goodApproval, { ...goodProof, covers: [123] }],
      [goodApproval, { ...goodProof, covers: ["ok", 123] }],
      [goodApproval, { ...goodProof, covers: ["format", "ast"] }],
      [goodApproval, { ...goodProof, covers: ["a", "c", "b"] }],
      [goodApproval, { ...goodProof, covers: ["ast", "ast"] }],
      [goodApproval, goodProof, { ...goodProof, checkId: "lint" }],
      [goodApproval, { ...goodProof, checkId: "test" }, { ...goodProof, checkId: "lint" }],
    ]) {
      const { commitMessage, noteJson } = restampRaw(basePayload(badAttestations));
      expect(
        (await runErr(verifyShipStamp({ commitMessage, noteJson, expectedTreeSha: TARGET_TREE })))
          .code,
      ).toBe("invalid_note");
    }

    // 2) Trailer-vs-note metadata mismatches (runId / treeSha / policyDigest individually)
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage.replace(
              "Fcktory-Run: run-2026-01",
              "Fcktory-Run: run-2026-99",
            ),
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("subject_mismatch");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage.replace(
              `Fcktory-Tree: ${TARGET_TREE}`,
              `Fcktory-Tree: ${OTHER_TREE}`,
            ),
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("subject_mismatch");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage.replace(
              `Fcktory-Policy: ${POLICY_DIGEST}`,
              `Fcktory-Policy: ${OTHER_POLICY}`,
            ),
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("subject_mismatch");

    // 3) expectedEnv per-field mismatch & non-record expectedEnv / expectedCheckSpecDigests
    for (const badEnv of [
      null,
      { baseTreeSha: OTHER_TREE, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
      { baseTreeSha: BASE_TREE, toolchainDigest: "other-tc", depsDigest: DEPS },
      { baseTreeSha: BASE_TREE, toolchainDigest: TOOLCHAIN, depsDigest: "other-deps" },
    ]) {
      expect(
        (
          await runErr(
            verifyShipStamp({
              commitMessage: stamp.commitMessage,
              noteJson: stamp.noteJson,
              expectedTreeSha: TARGET_TREE,
              expectedEnv: badEnv as unknown as BuildShipStampInput["env"],
            }),
          )
        ).code,
      ).toBe("subject_mismatch");
    }
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedCheckSpecDigests: null as unknown as Readonly<Record<string, string>>,
          }),
        )
      ).code,
    ).toBe("invalid_input");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint"],
            expectedCheckSpecDigests: { lint: 123 as unknown as string },
          }),
        )
      ).code,
    ).toBe("missing_proof");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint"],
            expectedCheckSpecDigests: {},
          }),
        )
      ).code,
    ).toBe("missing_proof");

    // 4) parseTrailers strict boundaries (single-point mutations on valid commitMessage so each guard is isolated)
    for (const badMsg of [
      "",
      "only subject line\n",
      stamp.commitMessage.replace("fcktory: ship run-2026-01", "   "),
      stamp.commitMessage.replaceAll("\n", "\r\n"),
      stamp.commitMessage.replace("run-2026-01", "run-2026-01\x7f"),
      `${stamp.commitMessage}Bad Key: val\n`,
      `${stamp.commitMessage}NoSeparator\n`,
      `${stamp.commitMessage}X-Extra:\n`,
      `${stamp.commitMessage}X-Extra: \n`,
      `${stamp.commitMessage}X-Extra:  val\n`,
      `${stamp.commitMessage}X-Extra: val \n`,
      stamp.commitMessage.replace("Fcktory-Policy:", "Fcktory-Policy-Missing:"),
      stamp.commitMessage.replace("sha256:", "sha512:"),
      stamp.commitMessage.replace("Fcktory-Run: run-2026-01", "Fcktory-Run: ../bad"),
      `${stamp.commitMessage}---x: y\n`,
    ]) {
      expect(
        (
          await runErr(
            verifyShipStamp({
              commitMessage: badMsg,
              noteJson: stamp.noteJson,
              expectedTreeSha: TARGET_TREE,
            }),
          )
        ).code,
      ).toBe("invalid_trailer");
    }

    // 4b) Git scissors divider lines (#9 / #6): rejected in both buildShipStamp and verifyShipStamp
    const scissorsDefault = "# ------------------------ >8 ------------------------";
    const scissorsCustom = "; ------------------------ >8 ------------------------";
    expect((await runErr(buildShipStamp(validInput({ title: scissorsDefault })))).code).toBe(
      "invalid_trailer",
    );
    expect((await runErr(buildShipStamp(validInput({ title: scissorsCustom })))).code).toBe(
      "invalid_trailer",
    );
    const trailerBlock = stamp.commitMessage.split("\n\n").at(-1)!;
    const scissorsSpoof = `feat: x\n\nSigned-off-by: Eve <e@x>\n\n${scissorsDefault}\n\n${trailerBlock}`;
    expect(
      execFileSync("git", ["interpret-trailers", "--parse"], {
        input: scissorsSpoof,
        encoding: "utf8",
      }).trim(),
    ).toBe("Signed-off-by: Eve <e@x>");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: scissorsSpoof,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_trailer");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: `${stamp.commitMessage}${scissorsDefault}\n`,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_trailer");

    // 5) verifyShipStamp input & noteJson guards + buildShipStamp combined treeKind & malformed proofs
    expect(
      (await runErr(verifyShipStamp(null as unknown as Parameters<typeof verifyShipStamp>[0])))
        .code,
    ).toBe("invalid_input");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: "not-a-sha",
          }),
        )
      ).code,
    ).toBe("invalid_input");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: 123 as unknown as string,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");
    // Valid canonical JSON + valid recomputed SHA-256 + valid trailers exceeding MAX_NOTE_BYTES (8 MiB):
    // fails ONLY because of the MAX_NOTE_BYTES check at verifyShipStamp entry, not JSON.parse.
    const oversizedValid = restampRaw({
      ...basePayload([goodApproval, goodProof]),
      nodeId: "a".repeat(8 * 1024 * 1024),
    });
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: oversizedValid.commitMessage,
            noteJson: oversizedValid.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("invalid_note");
    // Tamper ONLY noteJson.attestationsDigest while keeping trailers valid -> must return digest_mismatch (kills L577).
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson.replace(stamp.attestationsDigest, "0".repeat(64)),
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).code,
    ).toBe("digest_mismatch");

    // combined treeKind round-trip + malformed proof/approval rejection in buildShipStamp
    const combinedStamp = await runOk(
      buildShipStamp(
        validInput({
          requiredChecks: ["lint"],
          checkSpecDigests: { lint: SPEC_LINT },
          attestations: [makeApproval(), makeProof("lint", SPEC_LINT, { treeKind: "combined" })],
        }),
      ),
    );
    expect(
      (
        await runOk(
          verifyShipStamp({
            commitMessage: combinedStamp.commitMessage,
            noteJson: combinedStamp.noteJson,
            expectedTreeSha: TARGET_TREE,
          }),
        )
      ).attestations[1],
    ).toMatchObject({ treeKind: "combined" });

    for (const badAtt of [
      [makeApproval({ gateId: "" }), makeProof("lint", SPEC_LINT)],
      [makeApproval({ seq: 0 }), makeProof("lint", SPEC_LINT)],
      [makeApproval(), makeProof("lint", SPEC_LINT, { seq: 0 })],
      [makeApproval(), makeProof("lint", SPEC_LINT, { treeKind: "bad" as unknown as "source" })],
      [makeApproval(), makeProof("lint", SPEC_LINT, { covers: [123 as unknown as string] })],
      [
        makeApproval(),
        makeProof("lint", SPEC_LINT, { seq: 14, covers: ["a"] }),
        makeProof("lint", SPEC_LINT, { seq: 14, covers: ["b"] }),
      ],
    ]) {
      expect(
        (
          await runErr(
            buildShipStamp(
              validInput({
                requiredChecks: ["lint"],
                checkSpecDigests: { lint: SPEC_LINT },
                attestations: badAtt,
              }),
            ),
          )
        ).code,
      ).toBe("invalid_input");
    }
    // 6) Remaining attestation safety guards (v, env.baseTreeSha, expectedBaseTreeSha, mixed expectedRequiredChecks/Specs, missing checkSpecDigest)
    for (const badPayload of [
      { ...basePayload([goodApproval, goodProof]), v: 2 },
      {
        ...basePayload([goodApproval, goodProof]),
        env: { baseTreeSha: OTHER_TREE, depsDigest: DEPS, toolchainDigest: TOOLCHAIN },
      },
    ]) {
      const { commitMessage, noteJson } = restampRaw(badPayload);
      expect(
        (await runErr(verifyShipStamp({ commitMessage, noteJson, expectedTreeSha: TARGET_TREE })))
          .code,
      ).toBe("invalid_note");
    }
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedBaseTreeSha: OTHER_TREE,
          }),
        )
      ).code,
    ).toBe("subject_mismatch");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint", 123 as unknown as string],
          }),
        )
      ).code,
    ).toBe("invalid_input");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedRequiredChecks: ["lint", "test"],
            expectedCheckSpecDigests: { lint: 123 as unknown as string, test: SPEC_TEST },
          }),
        )
      ).code,
    ).toBe("missing_proof");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedCheckSpecDigests: { lint: 123 as unknown as string, test: SPEC_TEST },
          }),
        )
      ).code,
    ).toBe("missing_proof");
    expect(
      (
        await runErr(
          verifyShipStamp({
            commitMessage: stamp.commitMessage,
            noteJson: stamp.noteJson,
            expectedTreeSha: TARGET_TREE,
            expectedCheckSpecDigests: { lint: SPEC_LINT, test: "0".repeat(64) },
          }),
        )
      ).code,
    ).toBe("missing_proof");
    expect(
      (
        await runErr(
          buildShipStamp(
            validInput({
              requiredChecks: ["lint"],
              checkSpecDigests: {},
              attestations: [makeApproval(), makeProof("lint", SPEC_LINT)],
            }),
          ),
        )
      ).code,
    ).toBe("invalid_input");
  });

  it("verifies the listed spec digests when expectedRequiredChecks is omitted", async () => {
    const stamp = await runOk(buildShipStamp(validInput()));
    const verify = (expectedCheckSpecDigests: Readonly<Record<string, string>>) =>
      verifyShipStamp({
        commitMessage: stamp.commitMessage,
        noteJson: stamp.noteJson,
        expectedTreeSha: TARGET_TREE,
        expectedCheckSpecDigests,
      });
    expect((await runOk(verify({ lint: SPEC_LINT, test: SPEC_TEST }))).attestationsDigest).toBe(
      stamp.attestationsDigest,
    );
    // Only the digest of a check that did run is another one.
    expect((await runErr(verify({ lint: SPEC_LINT, test: SPEC_LINT }))).code).toBe("missing_proof");
  });

  it("takes no proof that did not pass, and no other entry that looks like one", async () => {
    for (const odd of [{ status: "fail" }, { kind: "machine_claim" }]) {
      const attestations = [
        makeApproval(),
        makeProof("test", SPEC_TEST),
        { ...makeProof("lint", SPEC_LINT), ...odd },
      ] as unknown as ReadonlyArray<Attestation>;
      expect((await runErr(buildShipStamp(validInput({ attestations })))).code).toBe(
        "missing_proof",
      );
    }
  });

  it("refuses approvals of two artifacts, malformed choices and half-malformed covers", async () => {
    const codeOf = async (attestations: ReadonlyArray<unknown>) =>
      (
        await runErr(
          buildShipStamp(
            validInput({ attestations: attestations as unknown as ReadonlyArray<Attestation> }),
          ),
        )
      ).code;
    const proofs = [makeProof("test", SPEC_TEST), makeProof("lint", SPEC_LINT)];
    expect(
      await codeOf([
        makeApproval({ artifactDigest: "one" }),
        makeApproval({ artifactDigest: "two", seq: 11 }),
        ...proofs,
      ]),
    ).toBe("conflicting_approval");
    for (const bad of [{ selectedKey: 1 }, { artifactDigest: 1 }]) {
      expect(await codeOf([{ ...makeApproval(), ...bad }, ...proofs])).toBe("invalid_input");
    }
    expect(await codeOf([makeApproval(), proofs[0], { ...proofs[1], covers: ["unit", 1] }])).toBe(
      "invalid_input",
    );
  });

  it("refuses a title with a space at an end or the last control character", async () => {
    for (const title of [" a title", "a title ", "a\u001ftitle", " "]) {
      expect((await runErr(buildShipStamp(validInput({ title })))).code).toBe("invalid_trailer");
    }
  });
});
