import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  matchGlob,
  protects,
  redactSecrets,
  redactStrings,
  scanSealed,
  screenSubmission,
} from "../../../src/sandbox/claude/secret-scan.ts";

const file = (path: string, content: string) => ({ path, content });
const clean = { files: [], changedPaths: [], protectedPaths: [], knownSecrets: [] };

describe("matchGlob", () => {
  it.each([
    ["vite.config.ts", "vite.config.ts", true],
    ["vite.config.ts", "src/vite.config.ts", false],
    ["*.ts", "a.ts", true],
    ["*.ts", "src/a.ts", false],
    ["src/*", "src/a.ts", true],
    ["src/*", "src/x/a.ts", false],
    ["src/**", "src/x/a.ts", true],
    ["src/**", "src", false],
    ["**/package.json", "package.json", true],
    ["**/package.json", "a/b/package.json", true],
    ["**/package.json", "a/b/package.jsonx", false],
    [".github/**", ".github/workflows/ci.yml", true],
    ["scripts/verify.ts", "scripts/verify.ts", true],
    ["scripts/verify?ts", "scripts/verify.ts", true],
    ["scripts/verify?ts", "scripts/verify/ts", false],
    ["a.b", "axb", false],
    ["a+b", "a+b", true],
    ["(x)", "(x)", true],
    ["[ab]", "a", false],
    ["test/**/*.oracle.test.ts", "test/a/b/x.oracle.test.ts", true],
    ["test/**/*.oracle.test.ts", "test/x.oracle.test.ts", true],
    ["test/**/*.oracle.test.ts", "test/x.test.ts", false],
    ["test/**", "test/x\ny.md", true],
    ["**", "a\nb/c\nd.ts", true],
    ["src/**", "src/a\nb/c.ts", true],
  ])("%s matches %s: %s", (glob, path, expected) => {
    expect(matchGlob(glob, path)).toBe(expected);
  });
});

describe("scanSealed", () => {
  it("finds nothing in clean files", () => {
    expect(scanSealed({ ...clean, files: [file("a.ts", "export const a = 1;\n")] })).toEqual([]);
  });

  it.each([
    ["-----BEGIN OPENSSH PRIVATE KEY-----", "private-key"],
    ["-----BEGIN RSA PRIVATE KEY-----", "private-key"],
    ["-----BEGIN PRIVATE KEY-----", "private-key"],
    ["-----BEGIN EC PRIVATE KEY-----", "private-key"],
    ["key = AKIAABCDEFGHIJKLMNOP", "aws-access-key"],
    [`token: ghp_${"a".repeat(36)}`, "github-token"],
    [`gho_${"B".repeat(36)}`, "github-token"],
    [`github_pat_${"x".repeat(82)}`, "github-token"],
    [`sk-ant-api03-${"y".repeat(40)}`, "anthropic-key"],
    [`sk-ant-oat01-${"y".repeat(40)}`, "anthropic-key"],
    [`sk-proj-${"z".repeat(40)}`, "openai-key"],
    [`sk-${"z".repeat(48)}`, "openai-key"],
    [`AIza${"q".repeat(35)}`, "google-api-key"],
    [`xoxb-${"1".repeat(12)}-${"2".repeat(12)}-${"a".repeat(24)}`, "slack-token"],
    ['"type": "service_account", "private_key_id": "abc"', "gcp-service-account"],
  ])("flags %s as %s", (secret, rule) => {
    const findings = scanSealed({
      ...clean,
      files: [file("src/x.ts", `const a = 1;\n${secret}\n`)],
    });
    expect(findings).toEqual([{ kind: "secret", rule, path: "src/x.ts", line: 2 }]);
  });

  it.each([
    "AKIAABCDEFGHIJKLMNO",
    `ghp_${"a".repeat(35)}`,
    "sk-ant-short",
    "sk-short",
    "-----BEGIN PUBLIC KEY-----",
    "-----BEGIN CERTIFICATE-----",
    "task-ant-api03",
  ])("does not flag %s", (text) => {
    expect(scanSealed({ ...clean, files: [file("a.ts", text)] })).toEqual([]);
  });

  it("flags an exact known secret wherever it appears, without echoing it", () => {
    const token = "oauth-refresh-0123456789abcdef";
    const findings = scanSealed({
      ...clean,
      knownSecrets: [token],
      files: [file("notes.md", `line\nprefix${token}suffix\n`), file("b.txt", "nothing")],
    });
    expect(findings).toEqual([{ kind: "secret", rule: "known-secret", path: "notes.md", line: 2 }]);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it("ignores known secrets shorter than 12 characters", () => {
    expect(
      scanSealed({ ...clean, knownSecrets: ["shortvalue", ""], files: [file("a", "shortvalue")] }),
    ).toEqual([]);
  });

  it("reports every finding, in file then line order", () => {
    const findings = scanSealed({
      ...clean,
      files: [
        file("b.ts", `AKIAABCDEFGHIJKLMNOP\n\n-----BEGIN PRIVATE KEY-----`),
        file("a.ts", `x\nAKIAABCDEFGHIJKLMNOP AKIAABCDEFGHIJKLMNOQ`),
      ],
    });
    expect(findings).toEqual([
      { kind: "secret", rule: "aws-access-key", path: "b.ts", line: 1 },
      { kind: "secret", rule: "private-key", path: "b.ts", line: 3 },
      { kind: "secret", rule: "aws-access-key", path: "a.ts", line: 2 },
    ]);
  });

  it("flags changes to protected paths", () => {
    const findings = scanSealed({
      ...clean,
      changedPaths: ["src/a.ts", "vite.config.ts", ".github/workflows/ci.yml", "test/x.test.ts"],
      protectedPaths: ["vite.config.ts", ".github/**", "scripts/verify.ts"],
    });
    expect(findings).toEqual([
      { kind: "protected", path: "vite.config.ts", glob: "vite.config.ts" },
      { kind: "protected", path: ".github/workflows/ci.yml", glob: ".github/**" },
    ]);
  });

  it("never throws and finds nothing in text without secrets", () => {
    fc.assert(
      fc.property(fc.array(fc.record({ path: fc.string(), content: fc.string() })), (files) => {
        const findings = scanSealed({ ...clean, files });
        for (const finding of findings) expect(finding.kind).toBe("secret");
      }),
    );
  });
});

describe("protected paths, as an owner writes them", () => {
  const hits = (entry: string, path: string) =>
    scanSealed({ ...clean, changedPaths: [path], protectedPaths: [entry] });

  it.each([
    // A folder's name covers what is in it, a glob's too.
    [".github", ".github/workflows/ci.yml"],
    [".github/", ".github/workflows/ci.yml"],
    ["packages/*", "packages/a/b"],
    ["**/secrets", "a/secrets/b/c.txt"],
    // Empty and "." steps say nothing.
    ["./vite.config.ts", "vite.config.ts"],
    ["src//./a.ts", "src/a.ts"],
    ["vite.config.ts/", "vite.config.ts"],
    [".", "any/file.ts"],
    ["./", "file.ts"],
    // Braces and classes, as Node reads them.
    ["*.{ts,js}", "a.js"],
    ["vite.config.[jt]s", "vite.config.ts"],
    ["{src,test}", "test/a/b.ts"],
    ["src**/x", "src/x"],
    // A choice's own "./" and "/" say nothing either.
    ["{docs/,notes/}", "docs/a.md"],
    ["{docs/,notes/}", "notes/a/b.md"],
    ["{./docs,notes}", "docs/a.md"],
    ["{docs,./notes/}", "notes/a.md"],
    ["a/{b,{./c/,d}}", "a/c/x"],
    // As written, that slash may part the choice from what follows.
    ["{docs/,notes/}x", "docs/x"],
    // The same characters as themselves (the folders of Next.js).
    ["app/[id]/page.tsx", "app/[id]/page.tsx"],
    ["app/[id]", "app/[id]/page.tsx"],
    ["a{b,c}", "a{b,c}"],
  ])("%s protects %s, and is reported as written", (entry, path) => {
    expect(hits(entry, path)).toEqual([{ kind: "protected", path, glob: entry }]);
  });

  it.each([
    [".github", ".github-old/x"],
    [".github", "a/.github/x"],
    ["src", "srcs/a"],
    ["src/a", "src"],
    ["./vite.config.ts", "src/vite.config.ts"],
    ["*.{ts,js}", "a.json"],
    ["*.{ts,js}", "src/a.ts"],
    ["vite.config.[jt]s", "vite.config.cs"],
    // The seal takes letter case as it is.
    [".github", ".GitHub/x"],
  ])("%s does not protect %s", (entry, path) => {
    expect(hits(entry, path)).toEqual([]);
  });

  it("takes the letter case of a brace glob as Node does: exact, but either on a Mac", () => {
    expect(hits("*.{ts,js}", "a.TS")).toHaveLength(process.platform === "darwin" ? 1 : 0);
  });

  it("protects whatever matchGlob matches", () => {
    const text = (...parts: ReadonlyArray<string>) =>
      fc.array(fc.constantFrom(...parts), { maxLength: 8 }).map((found) => found.join(""));
    fc.assert(
      fc.property(
        text("a", "b", "/", ".", "[", "]", "{", "}", ",", "!", "?", "*", "**", "**/"),
        text("a", "b", "/", ".", "[", "]", "{", "}", ",", "!"),
        (entry, path) => {
          if (matchGlob(entry, path)) expect(hits(entry, path)).toHaveLength(1);
        },
      ),
      { numRuns: 2_000 },
    );
  });
});

describe("protects, against its first definition", () => {
  /** Both readings, asked of every folder above: slow, and what it protected stays so. */
  const first = (entry: string, path: string, ignoreCase: boolean): boolean => {
    const fold = (text: string) => (ignoreCase ? text.toLowerCase() : text);
    const glob = entry
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".")
      .join("/");
    if (glob === "" || matchGlob(entry, path, { ignoreCase })) return true;
    return path.split("/").some((_, index, segments) => {
      const above = segments.slice(0, index + 1).join("/");
      return matchGlob(glob, above, { ignoreCase }) || posix.matchesGlob(fold(above), fold(glob));
    });
  };
  const text = (parts: ReadonlyArray<string>, minLength: number, maxLength: number) =>
    fc.array(fc.constantFrom(...parts), { minLength, maxLength }).map((found) => found.join(""));
  /** As git names a file: no segment is empty. */
  const path = fc
    .array(text(["a", "b", "A", ".", "[", "]", "{", "}", ",", "\n"], 1, 3), {
      minLength: 1,
      maxLength: 5,
    })
    .map((segments) => segments.join("/"));
  const plain = ["a", "b", "A", ".", "/", "/", "?", "*", "**", "**/", "/**"];

  it("protects all it protected", () => {
    fc.assert(
      fc.property(
        text([...plain, "[", "]", "{", "}", ",", "(", ")", "!", "@", "+"], 1, 8),
        path,
        fc.boolean(),
        (entry, changed, ignoreCase) => {
          if (first(entry, changed, ignoreCase))
            expect(protects(entry, changed, { ignoreCase })).toBe(true);
        },
      ),
      { numRuns: 20_000 },
    );
  });

  it("protects nothing more, but for an entry with choices", () => {
    fc.assert(
      fc.property(text(plain, 1, 8), path, fc.boolean(), (entry, changed, ignoreCase) => {
        expect(protects(entry, changed, { ignoreCase })).toBe(first(entry, changed, ignoreCase));
      }),
      { numRuns: 20_000 },
    );
  });
});

describe("scanSealed details", () => {
  it("flags a service account written with spaces before the colon and without any", () => {
    for (const text of ['"type" : "service_account"', '"type":"service_account"']) {
      expect(scanSealed({ ...clean, files: [file("k.json", text)] })).toEqual([
        { kind: "secret", rule: "gcp-service-account", path: "k.json", line: 1 },
      ]);
    }
  });

  it("flags a known secret of exactly 12 characters", () => {
    expect(
      scanSealed({
        ...clean,
        knownSecrets: ["abcdefghijkl"],
        files: [file("a", "xabcdefghijklx")],
      }),
    ).toEqual([{ kind: "secret", rule: "known-secret", path: "a", line: 1 }]);
  });
});

describe("scan gaps from the audit (N5)", () => {
  it("matches every path with a lone **", () => {
    expect(matchGlob("**", "a/b/c.txt")).toBe(true);
    expect(matchGlob("**", "x")).toBe(true);
    expect(matchGlob("src/**", "src/a/b")).toBe(true);
  });

  it("finds Anthropic keys of any kind, admin keys included", () => {
    const key = (kind: string) => `sk-ant-${kind}-${"A".repeat(32)}`;
    for (const kind of ["api03", "oat01", "admin01"]) {
      expect(
        scanSealed({
          files: [{ path: "f", content: key(kind) }],
          changedPaths: [],
          protectedPaths: [],
          knownSecrets: [],
        }),
      ).toEqual([{ kind: "secret", rule: "anthropic-key", path: "f", line: 1 }]);
    }
  });

  it("finds a known secret that spans lines, at the line it starts on", () => {
    const pem = "-----BEGIN KEY-----\nAAAABBBBCCCCDDDD\nEEEE\n-----END KEY-----";
    expect(
      scanSealed({
        files: [{ path: "k", content: `intro\n${pem}\n` }],
        changedPaths: [],
        protectedPaths: [],
        knownSecrets: [pem],
      }),
    ).toEqual([{ kind: "secret", rule: "known-secret", path: "k", line: 2 }]);
  });
});

describe("multi-line known secrets: boundaries found by mutation", () => {
  it("reports nothing when the secret is absent", () => {
    expect(
      scanSealed({
        files: [{ path: "k", content: "intro\nnothing here\n" }],
        changedPaths: [],
        protectedPaths: [],
        knownSecrets: ["-----BEGIN KEY-----\nAAAABBBBCCCCDDDD"],
      }),
    ).toEqual([]);
  });

  it("finds a secret that starts with a newline on the line that newline ends", () => {
    const secret = "\nAAAABBBBCCCC";
    expect(
      scanSealed({ ...clean, files: [file("k", `one\ntwo${secret}`)], knownSecrets: [secret] }),
    ).toEqual([{ kind: "secret", rule: "known-secret", path: "k", line: 2 }]);
  });

  it("finds a secret at the very start of a file, on line 1", () => {
    const pem = "AAAABBBBCCCC\nDDDD";
    expect(
      scanSealed({
        files: [{ path: "k", content: `${pem}\n` }],
        changedPaths: [],
        protectedPaths: [],
        knownSecrets: [pem],
      }),
    ).toEqual([{ kind: "secret", rule: "known-secret", path: "k", line: 1 }]);
  });
});

describe("a private key", () => {
  const BODY = ["MIIEvQIBADANBgkqhkiG9w0BAQEF", "AASCBKcwggSjAgEAAoIBAQC7VJTU", "Zz9="];
  const pem = (label = "", end = label) => [
    `-----BEGIN ${label}PRIVATE KEY-----`,
    ...BODY,
    `-----END ${end}PRIVATE KEY-----`,
  ];
  const both = (text: string) => {
    const kept = redactStrings(text, []);
    expect(redactSecrets(text)).toBe(kept);
    return kept;
  };

  it("is taken out from its first line to its last, and no further", () => {
    for (const label of ["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "]) {
      const key = pem(label);
      expect(both(`a\n${key.join("\n")}\nb`)).toBe("a\n…\nb");
      expect(both(`a ${key.join("\r\n")} b`)).toBe("a … b");
      // Quoted, set in, in a diff, or as JSON has it.
      expect(both(key.map((line) => `> ${line}`).join("\n"))).toBe("> …");
      expect(both(key.map((line) => `    ${line}`).join("\n"))).toBe("    …");
      expect(both(`${key.map((line) => `+${line}`).join("\n")}\n+b`)).toBe("+…\n+b");
      expect(both(JSON.stringify({ key: key.join("\n"), b: 1 }))).toBe('{"key":"…","b":1}');
    }
    for (const label of ["", "RSA "]) {
      const two = [...pem(), "between", ...pem(label)].join("\n");
      expect(both(two)).toBe("…\nbetween\n…");
    }
  });

  it("takes all that follows with it where its last line is not whole, or another's", () => {
    const key = pem("RSA ");
    for (const cut of [
      key.slice(0, 1),
      key.slice(0, 2),
      key.slice(0, -1),
      [...key.slice(0, -1), key.at(-1)!.slice(0, -1)],
      pem("RSA ", ""),
      pem("", "EC "),
      [...key.slice(0, -1), "-----END CERTIFICATE-----"],
    ])
      expect(both(`a\n${[...cut, "after"].join("\n")}`)).toBe("a\n…");
    // Up to the end of another one of the same kind, if there is one.
    expect(both([...key.slice(0, 2), ...key, "after"].join("\n"))).toBe("…\nafter");
  });

  it("is found with what hides in its first line, or in its last", () => {
    const text = pem().join("\n");
    for (const hidden of ["\u200b", "\u{E0020}"]) {
      const first = `${text.slice(0, 14)}${hidden}${text.slice(14)}`;
      expect(redactStrings(`a ${first}\nb`, [])).toBe("a …\nb");
      const last = `${text.slice(0, -8)}${hidden}${text.slice(-8)}`;
      expect(redactStrings(`a ${last}\nb`, [])).toBe("a …");
    }
  });

  it("is still named by the line it begins at, each of them", () => {
    const content = [...pem().slice(0, 2), ...pem()].join("\n");
    const found = scanSealed({
      files: [{ path: "k", content }],
      changedPaths: [],
      protectedPaths: [],
      knownSecrets: [],
    });
    expect(found).toEqual(
      [1, 3].map((line) => ({ kind: "secret", rule: "private-key", path: "k", line })),
    );
  });

  it("is looked for in one pass, however many begin and none ends", () => {
    const before = process.cpuUsage();
    for (const unit of [pem()[0]!, `${pem("RSA ")[0]!}${pem("EC ").at(-1)!}`, "-----END A "])
      redactStrings(`${pem()[0]!}${unit.repeat((1 << 20) / unit.length)}`, []);
    expect(process.cpuUsage(before).user / 1000).toBeLessThan(2000);
  }, 60_000);
});

describe("a key longer than the least there is", () => {
  it("is taken out to its end, plain or split by what hides", () => {
    const tail = "Zz9_Zz9-".repeat(12);
    for (const key of [
      `sk-ant-api03-${tail}`,
      `sk-ant-oat01-${tail}`,
      `sk-proj-${tail}`,
      `github_pat_${tail.replaceAll("-", "_")}`,
      `xoxb-${tail.replaceAll("_", "-")}`,
    ]) {
      const split = `${key.slice(0, 30)}\u200b${key.slice(30)}`;
      for (const text of [key, split]) {
        expect(redactSecrets(`a ${key} b`)).toBe("a … b");
        expect(redactStrings(`a ${text} b`, [])).toBe("a … b");
      }
    }
  });
});

describe("screenSubmission (the broker's screen, 3a-5)", () => {
  const KNOWN = "capability-0123456789abcdef";
  const KEY = `sk-ant-api03-${"k".repeat(40)}`;

  it("passes a clean value", () => {
    expect(screenSubmission({ answer: "fine", list: [1, "two"] }, [KNOWN])).toEqual([]);
  });

  it("names each kind of secret once, in a key, a nested string or the JSON, never its value", () => {
    const problems = screenSubmission({ [KNOWN]: 1, deep: [{ x: `a ${KEY} b` }, `again ${KEY}`] }, [
      KNOWN,
    ]);
    expect(problems).toEqual([
      "the submission carries a credential (anthropic-key); remove it and submit again",
      "the submission carries a credential (known-secret); remove it and submit again",
    ]);
    for (const problem of problems) {
      expect(problem).not.toContain(KNOWN);
      expect(problem).not.toContain(KEY);
    }
  });

  it("names the kinds in alphabetical order, not the rules' order", () => {
    // private-key comes before aws-access-key among the rules.
    expect(
      screenSubmission({ a: "-----BEGIN PRIVATE KEY-----", b: `AKIA${"B".repeat(16)}` }, []),
    ).toEqual([
      "the submission carries a credential (aws-access-key); remove it and submit again",
      "the submission carries a credential (private-key); remove it and submit again",
    ]);
  });

  it("finds a service account written as the value's own structure", () => {
    expect(screenSubmission({ type: "service_account" }, [])).toEqual([
      "the submission carries a credential (gcp-service-account); remove it and submit again",
    ]);
  });

  it("ignores known secrets too short to look for, as the seal's scan does", () => {
    expect(screenSubmission({ answer: "short" }, ["short"])).toEqual([]);
  });

  it("never echoes any secret it finds (property)", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 12 }), fc.string(), (secret, around) => {
        const problems = screenSubmission({ v: `${around}${secret}${around}` }, [secret]);
        expect(problems.length).toBeGreaterThan(0);
        for (const problem of problems) expect(problem.includes(secret)).toBe(false);
      }),
    );
  });
});

describe("the capability rule (audit 3a-5 B3)", () => {
  const CAP = `fck_cap_${"Ab9-_".repeat(9)}`;

  it("finds a capability wherever it is written, whoever knows it", () => {
    for (const text of [CAP, `x_${CAP}`, `"${CAP}"`, `token=${CAP};`]) {
      expect(
        scanSealed({
          files: [{ path: "a.txt", content: text }],
          changedPaths: [],
          protectedPaths: [],
          knownSecrets: [],
        }),
      ).toEqual([{ kind: "secret", rule: "fcktory-capability", path: "a.txt", line: 1 }]);
    }
    expect(screenSubmission({ v: CAP }, [])).toEqual([
      "the submission carries a credential (fcktory-capability); remove it and submit again",
    ]);
    expect(redactSecrets(`a ${CAP} b`)).toBe("a … b");
  });

  it("leaves a short or a bare prefix alone", () => {
    expect(screenSubmission({ v: "fck_cap_short fck_cap_" }, [])).toEqual([]);
  });
});

/*
 * The factory never reads codex's auth file, so only rules can find its login. The forms are
 * those of the public codex source (secret-scan.ts names the files); every value is made up.
 */
describe("codex's login (M4-2b)", () => {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const JWT = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ sub: "nobody", exp: 1 })}.${"s-_9".repeat(20)}`;
  const PAT = `at-${"aB3_".repeat(10)}`;
  const REFRESH = `rt_${"xY7-".repeat(8)}.${"zW1_".repeat(8)}`;
  const OPAQUE = "q".repeat(32);
  const rulesOf = (content: string) =>
    scanSealed({ ...clean, files: [file("f", content)] }).map((finding) =>
      finding.kind === "secret" ? finding.rule : finding.kind,
    );

  it.each([
    ["a JWT", JWT, "jwt"],
    ["a JWT stuck to a word", `x_${JWT}`, "jwt"],
    ["the least JWT", `eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(16)}`, "jwt"],
    ["a codex access token", `CODEX_ACCESS_TOKEN=${PAT}`, "codex-access-token"],
    ["the least codex access token", `at-${"a".repeat(31)}1`, "codex-access-token"],
    ["a codex access token after _", `x_${PAT}`, "codex-access-token"],
    ["a refresh token", REFRESH, "codex-refresh-token"],
    ["a refresh token with a dot", `rt.${"aB3_".repeat(40)}`, "codex-refresh-token"],
    ["a refresh token in three parts", `rt.1.${"aB3_".repeat(48)}`, "codex-refresh-token"],
    ["the same without its rt", `x=Qz.1.${"aB3_".repeat(40)}`, "codex-refresh-token"],
    ["the same whose capital comes late", `x=qz.1.${"a".repeat(170)}Z`, "codex-refresh-token"],
    ["a refresh token whose digit comes late", `rt_${"aB".repeat(30)}7`, "codex-refresh-token"],
    ["a refresh token whose capital comes late", `rt_${"a1".repeat(300)}Z`, "codex-refresh-token"],
    ["an access token whose digit comes late", `at-${"aB".repeat(300)}7`, "codex-access-token"],
    ["the least refresh token", `rt_${"a".repeat(38)}A1`, "codex-refresh-token"],
    ...[
      "access_token",
      "refresh_token",
      "id_token",
      "personal_access_token",
      "agent_private_key",
    ].map((key) => [`auth.json's ${key}`, `"${key}": "${OPAQUE}"`, "codex-auth-json"]),
    ["auth.json on one line", `{"refresh_token":"${OPAQUE}"}`, "codex-auth-json"],
    ["auth.json spaced out", `"refresh_token" :\n  "${OPAQUE}"`, "codex-auth-json"],
    ["auth.json quoted in a string", `{\\"refresh_token\\":\\"${OPAQUE}\\"}`, "codex-auth-json"],
  ])("finds %s", (_, content, rule) => {
    expect(rulesOf(content!)).toEqual([rule]);
    expect(redactSecrets(content!)).toContain("…");
  });

  it("finds an auth.json written as the submission's own structure", () => {
    expect(screenSubmission({ tokens: { refresh_token: OPAQUE } }, [])).toEqual([
      "the submission carries a credential (codex-auth-json); remove it and submit again",
    ]);
  });

  it("keeps no signature nor claims of a JWT it redacts", () => {
    const kept = redactSecrets(`a ${JWT} b`);
    for (const part of JWT.split(".").slice(1)) expect(kept).not.toContain(part);
    expect(redactSecrets(`a ${REFRESH} b`)).not.toContain("zW1_");
    expect(redactSecrets(`a ${PAT} b`)).toBe("a … b");
  });

  it.each([
    ["a JWT without its signature", JWT.split(".").slice(0, 2).join(".")],
    ["a short signature", `eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(15)}`],
    ["a short header", `eyJ${"a".repeat(9)}.eyJ${"b".repeat(10)}.${"c".repeat(16)}`],
    ["base64 of one JSON object", b64({ version: 3, sources: ["a.ts"], mappings: "AAAA" })],
    ["a property chain", "eyJust.eyJunk.somethingLongerThanThat1"],
    ["a short at-", `at-${"a".repeat(30)}1`],
    ["a class name", "at-the-very-top-of-the-page-header-container"],
    ...[
      "docs/2026-12-20-a-look-at-node-26-and-its-new-permission-model.md",
      "https://example.com/blog/a-look-at-es2024-features-in-modern-browsers",
      "#what-we-learned-at-the-2026-planning-meeting-in-tokyo",
      "screenshot-at-2026-12-22T10-15-30-main-window-dark.png",
    ].map((text) => [`a slug (audit Opus B2): ${text}`, text]),
    ["a slug that starts with at-", "at-the-very-top-of-the-page-header-container-row-2"],
    [
      "a slug that starts with at-, with another at- and a digit after it",
      "at-the-very-top-of-the-page-header-container-seen-at-2pm",
    ],
    ["a chain on rt", `rt.Http2.${"someVeryLongName.".repeat(6)}`],
    ["a refresh token's form, too short", `ab.1.${"aB3_".repeat(39)}aB3`],
    ["a word that ends in at-", `format-${"a1".repeat(20)}`],
    ["a short rt_", `rt_${"a".repeat(37)}A1`],
    ["a C name", "rt_mutex_adjust_prio_chain_walk_with_deadlock_detection_2"],
    ["an upper-case C name", "RT_MUTEX_rt_MUTEX_FULL_CHAINWALK_DEADLOCK_DETECTION_ON"],
    ["a word that ends in rt_", `start_${"aB3".repeat(20)}`],
    ["a field's type", '"refresh_token": { "type": "string" }, "id_token": string'],
    ["a short placeholder", `"refresh_token": "${"q".repeat(31)}"`],
    ["a sentence", '"access_token": "The token the server gave when the user logged in"'],
    ["another field", `"next_page_token": "${OPAQUE}"`],
    ["an integrity hash", `integrity: sha512-${"aB3+/".repeat(17)}==`],
    ["a SHA-256", `"sha256": "${"0a1b".repeat(16)}"`],
    ["a UUID", "550e8400-e29b-41d4-a716-446655440000"],
  ])("leaves %s alone", (_, content) => {
    expect(rulesOf(content!)).toEqual([]);
  });

  it("does not count what it leaves alone among the hits of a file", () => {
    const noise = `at-${"a-b".repeat(12)} `.repeat(100);
    expect(rulesOf(`${noise}${PAT}`)).toEqual(["codex-access-token"]);
    expect(redactSecrets(`${noise}${PAT}`)).toBe(`${noise}…`);
  });

  it("finds none in this repository's lockfile and sources", () => {
    const root = join(import.meta.dirname, "../../..");
    const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .map((path) => join("src", path));
    const files = ["pnpm-lock.yaml", "package.json", ...sources].map((path) =>
      file(path, readFileSync(join(root, path), "utf8")),
    );
    expect(files.length).toBeGreaterThan(50);
    const added = new Set(["jwt", "codex-access-token", "codex-refresh-token", "codex-auth-json"]);
    expect(
      scanSealed({ ...clean, files }).filter((f) => f.kind === "secret" && added.has(f.rule)),
    ).toEqual([]);
  });

  it("reads hostile text in one pass (no rule goes back over a long run)", () => {
    const size = 1 << 20;
    const started = performance.now();
    for (const unit of [
      "eyJ",
      "eyJaaaaaaaaaa.",
      "at-",
      "_at-",
      "rt.",
      ".rt_",
      "rt_",
      "rt_.",
      '"id_token" ',
      '"id_token":"',
    ])
      rulesOf(unit.repeat(size / unit.length));
    rulesOf(`"id_token"${" ".repeat(size)}`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("redactStrings (every CLI's observations, M4-2b)", () => {
  const SECRET = "k7Qp-2mXz_9LrT4vBn8W";

  it("replaces a known secret in every string, nested ones included, and nothing else", () => {
    const value = {
      _tag: "quota",
      n: 1,
      none: undefined,
      nil: null,
      yes: true,
      inner: { window: `w ${SECRET}`, list: [`${SECRET}${SECRET}`, 2] },
    };
    expect(redactStrings(value, [SECRET])).toStrictEqual({
      ...value,
      inner: { window: "w …", list: ["…", 2] },
    });
  });

  it("replaces what the secret rules find, whoever knows it", () => {
    expect(redactStrings({ gist80: `run fck_cap_${"a".repeat(43)}` }, [])).toEqual({
      gist80: "run …",
    });
  });

  it("replaces a piece of a known secret of 12 characters, cut anywhere, not a shorter one", () => {
    expect(redactStrings(`a ${SECRET.slice(0, 12)}`, [SECRET])).toBe("a …");
    expect(redactStrings(`${SECRET.slice(-12)} b`, [SECRET])).toBe("… b");
    expect(redactStrings(`[${SECRET.slice(3, 16)}]`, [SECRET])).toBe("[…]");
    expect(redactStrings(`a ${SECRET.slice(0, 11)}`, [SECRET])).toBe(`a ${SECRET.slice(0, 11)}`);
  });

  it("finds a secret split by characters nobody sees", () => {
    const split = `${SECRET.slice(0, 9)}\u200b${SECRET.slice(9, 14)}\u0007${SECRET.slice(14)}`;
    expect(redactStrings(`a ${split} b`, [SECRET])).toBe("a … b");
  });

  const run = (unit: string, times: number) => unit.repeat(times);
  const TOKENS: ReadonlyArray<readonly [string, string]> = [
    ["aws-access-key", `AKIA${run("AB", 6)}WXYZ`],
    ["github-token", `ghp_${run("aB3x", 8)}wXyZ`],
    ["github-token (fine-grained)", `github_pat_${run("aB3x", 19)}wXyZ`],
    ["anthropic-key", `sk-ant-api03-${run("aB3x", 7)}wXyZ`],
    ["openai-key", `sk-proj-${run("aB3x", 9)}wXyZ`],
    ["google-api-key", `AIza${run("aB3x", 7)}abcwXyZ`],
    ["slack-token", `xoxb-${run("1a2b", 4)}wXyZ`],
    ["fcktory-capability", `fck_cap_${run("aB3x", 9)}wXyZ`],
    ["jwt", `eyJ${run("a1", 8)}.eyJ${run("b2", 8)}.${run("c3", 8)}wXyZ`],
    ["codex-access-token", `at-${run("aB3x", 9)}wXyZ`],
    ["codex-refresh-token", `rt_${run("aB3x", 11)}wXyZ`],
    ["codex-refresh-token (dots)", `rt.1.${run("aB3x", 47)}wXyZ`],
    ["gcp-service-account", '"type":"service_account"'],
    ["codex-auth-json", `"refresh_token":"${run("q", 32)}wXyZ`],
  ];
  const HIDDEN = [
    ["a newline", "\n"],
    ["a tab", "\t"],
    ["a zero-width space", "\u200b"],
    // Two UTF-16 units: a tag character, which nobody sees (audit Opus R2-B1).
    ["a tag space", "\u{E0020}"],
  ] as const;

  describe.each(HIDDEN)("with %s (audit Opus B1)", (_, hidden) => {
    it.each(TOKENS)("finds %s right after it, and split as well", (_rule, token) => {
      const end = token.slice(-4);
      expect(redactStrings(`login${hidden}${token}`, [])).not.toContain(end);
      const splits = [2, 6, token.length - 4].flatMap((at) =>
        ["\u200b", "\u{E0020}"].map((by) => `${token.slice(0, at)}${by}${token.slice(at)}`),
      );
      for (const split of splits) {
        const kept = redactStrings(`login${hidden}${split}${hidden} next`, []);
        expect(kept).not.toContain(end);
        // What is around it stays (a JWT's header too, which is no secret).
        expect(kept.startsWith(`login${hidden}`)).toBe(true);
        expect(kept.endsWith(`…${hidden} next`)).toBe(true);
        // Audit Opus R2-N1: a word right after it does not hide the token's end.
        expect(redactStrings(`${split}${hidden}next`, [])).not.toContain(end);
      }
    });
  });

  it("keeps what is around a secret, and a text without one whole (audit Gemini N1)", () => {
    expect(redactStrings(`one\ntwo\t${SECRET}\nthree\u200b`, [SECRET])).toBe(
      "one\ntwo\t…\nthree\u200b",
    );
    expect(redactStrings("line1\nline2\tend\u200b", [SECRET])).toBe("line1\nline2\tend\u200b");
  });

  it("keeps characters of two units in place around what it takes out (audit Opus R2-B1)", () => {
    const token = `at-${"aB3x".repeat(10)}`;
    const text = `😀\u{E0020}é👩‍💻 ${token.slice(0, 9)}\u{E0020}${token.slice(9)} 😀\u{E0020}`;
    expect(redactStrings(text, [])).toBe("😀\u{E0020}é👩‍💻 … 😀\u{E0020}");
    const known = `${SECRET.slice(0, 5)}\u{E0020}${SECRET.slice(5)}`;
    expect(redactStrings(`😀${known}😀`, [SECRET])).toBe("😀…😀");
  });

  it("leaves no rest of a secret split after a piece long enough to be found alone", () => {
    const split = `${SECRET.slice(0, 14)}\u200b${SECRET.slice(14)}`;
    expect(redactStrings(`a ${split} b`, [SECRET])).toBe("a … b");
  });

  it("finds a split token right after another one, each after a hidden character", () => {
    const [first, second] = [`AKIA${run("AB", 6)}WXYZ`, `AKIA${run("CD", 6)}STUV`];
    const split = `${second.slice(0, 6)}\u200b${second.slice(6)}`;
    const text = `login\u200b${first}\u200b${split}`;
    expect(redactStrings(text, [])).toBe("login\u200b…\u200b…");
  });

  it("keeps a word longer than a key with a fixed length, as the scan does", () => {
    const word = `AKIA${run("AB", 8)}C`;
    expect(redactStrings(word, [])).toBe(word);
  });

  it("joins no words into a secret where a hidden character was (claude's gists stay as they were)", () => {
    const text = `look\tformat-${"a1".repeat(20)}\u200b and start_${"aB3".repeat(20)}\n`;
    expect(redactStrings(text, [SECRET])).toBe(text);
  });

  it("reads hostile text in one pass, hidden characters included", () => {
    const size = 1 << 17;
    // The process's own time: a busy machine must not fail it.
    const before = process.cpuUsage();
    for (const unit of [
      "a\u200b",
      "a\u{E0020}",
      "at-\u200b",
      "rt_\u200b",
      "eyJ\u200b",
      "eyJaaaaaaaaaa.\u200b",
      "\n",
    ])
      redactStrings(unit.repeat(size / unit.length), [SECRET]);
    expect(process.cpuUsage(before).user / 1000).toBeLessThan(2000);
  }, 60_000);

  it("replaces a secret in an object's key (audit Gemini B1)", () => {
    expect(
      redactStrings({ [`k ${SECRET}`]: { [`fck_cap_${"a".repeat(43)}`]: 1 } }, [SECRET]),
    ).toEqual({ "k …": { "…": 1 } });
  });

  it("ignores a known secret too short to look for, as the scan does", () => {
    expect(redactStrings("a short b", ["short", ""])).toBe("a short b");
  });

  it("leaves text without secrets as it is (property)", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z /.]{0,80}$/), (text) => {
        expect(redactStrings({ gist80: text }, [SECRET])).toEqual({ gist80: text });
      }),
    );
  });
});

describe("a token right after a colour or an escaped line end (audit S8-1)", () => {
  // Put together here, so that no file has one: none of them is real.
  const run = "aB3dE6gH9k".repeat(20);
  const TOKENS = [
    ["aws-access-key", `AKIA${"A1B2C3D4".repeat(2)}`],
    ["github-token", `ghp_${run.slice(0, 36)}`],
    ["anthropic-key", `sk-ant-oat01-${run.slice(0, 40)}`],
    ["openai-key", `sk-proj-${run.slice(0, 48)}`],
    ["google-api-key", `AIza${run.slice(0, 35)}`],
    ["slack-token", `xoxb-${run.slice(0, 30)}`],
    ["codex-access-token", `at-${run.slice(0, 40)}`],
    ["codex-refresh-token", `rt_${run.slice(0, 60)}`],
    ["codex-refresh-token", `rt.${run.slice(0, 180)}`],
  ] as const;
  /** What a terminal is told, and what text says of a line's end: each ends in a letter. */
  const BEFORE = [
    ["a colour", "\u001b[31m"],
    ["the end of one", "\u001b[m"],
    ["a colour of many parts", "\u001b[1;38;2;10:20:30m"],
    ["a line cleared", "\u001b[2K"],
    ["a cursor hidden", "\u001b[?25l"],
    ["a cursor's form", "\u001b[4 q"],
    ["a colour as JSON writes it", "\\u001b[31m"],
    ["a colour whose escape was taken out", "[1;31m"],
    ["an escaped newline", "\\n"],
    ["an escaped carriage return", "\\r"],
    ["an escaped tab", "\\t"],
    ["one escaped twice", "\\\\n"],
  ] as const;

  describe.each(TOKENS)("%s", (rule, token) => {
    it.each(BEFORE)("is found after %s", (_name, before) => {
      const text = `x ${before}${token} y`;
      expect(scanSealed({ ...clean, files: [file("a", `\n${text}`)] })).toEqual([
        { kind: "secret", rule, path: "a", line: 2 },
      ]);
      expect(screenSubmission({ said: text }, [])).toHaveLength(1);
      expect(redactSecrets(text)).toBe(`x ${before}… y`);
      expect(redactStrings(text, [])).toBe(`x ${before}… y`);
    });

    it("is taken out whole where a colour goes through it", () => {
      const at = 9;
      const split = `${token.slice(0, at)}\u001b[0m\u001b[31m${token.slice(at)}`;
      expect(redactStrings(`x ${split} y`, [])).toBe("x … y");
      expect(redactStrings(`x \u001b[1m${split}\u001b[0m y`, [])).toBe("x \u001b[1m…\u001b[0m y");
    });

    it("is still part of a word after a letter that ends none of these", () => {
      for (const before of ["m", "x31m", "[x;1m", "[31K", "n", "/n", "\\x"]) {
        const text = `${before}${token}`;
        expect(redactStrings(text, []), before).toBe(text);
        expect(scanSealed({ ...clean, files: [file("a", text)] }), before).toEqual([]);
      }
    });
  });

  it("finds a known secret that a colour goes through", () => {
    const known = "correct-horse-battery";
    const text = `x ${known.slice(0, 8)}\u001b[31m${known.slice(8)} y`;
    expect(redactStrings(text, [known])).toBe("x … y");
  });

  it("leaves a name that only begins as a token does, behind a hidden character or a colour", () => {
    // No digit: a class name, and no login of codex.
    const name = `at-${"some-class-name".repeat(3)}`;
    for (const before of ["x\u200b", "x\u001b[31m", "x\\n"])
      expect(redactStrings(`${before}${name}`, [])).toBe(`${before}${name}`);
  });

  it("finds as before a token whose first letters read as the end of a colour", () => {
    const token = TOKENS[1][1];
    const split = `${token.slice(0, 2)}\u200b${token.slice(2)}`;
    expect(redactStrings(`\u001b[${split}`, [])).toBe("\u001b[…");
  });

  it("reads hostile text in one pass", () => {
    for (const unit of [
      "\u001b[",
      "\u001b[0",
      "\u001b[0m",
      "\u001b[ ",
      "[0;",
      "0;",
      "[0m",
      "\\n",
      "\u001b[0msk-",
    ]) {
      const text = unit.repeat(Math.ceil(400_000 / unit.length));
      // The process's own time, as above.
      const before = process.cpuUsage();
      redactStrings(text, []);
      scanSealed({ ...clean, files: [file("a", text)] });
      expect(process.cpuUsage(before).user / 1000, JSON.stringify(unit)).toBeLessThan(2000);
    }
  });
});
