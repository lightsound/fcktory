import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { answerPermission, seeCall, startCalls } from "../../../src/sandbox/acp/firewall.ts";
import {
  AGY_ALLOW_HOSTS,
  AGY_HOME,
  agentFile,
  agyEnv,
  agyPolicy,
  isAgyVersion,
  isMedia,
  lookAtMedia,
  mcpFile,
  mediaIn,
} from "../../../src/sandbox/agy/policy.ts";

const RUN = { submits: ["submit_done"], files: "/work", filesWritable: true };

/** Whether agy may do it, when it asks first. */
const may = (run: Parameters<typeof agyPolicy>[0], call: object) => {
  const policy = agyPolicy(run);
  const { calls } = seeCall(
    startCalls(),
    { sessionUpdate: "tool_call", toolCallId: "c", status: "pending", ...call },
    policy,
  );
  const options = [
    { optionId: "y", kind: "allow_once" },
    { optionId: "n", kind: "reject_once" },
  ];
  const { outcome } = answerPermission(calls, { toolCall: { toolCallId: "c" }, options }, policy);
  return outcome.outcome === "selected" && outcome.optionId === "y";
};
const own = (tool: string) => ({ name: `mcp_fck_${tool}`, kind: "other" });
const at = (kind: string, path: string) => ({ name: "x", kind, locations: [{ path }] });

describe("agyPolicy", () => {
  it("lets a run that writes read, change and submit", () => {
    for (const call of [
      own("submit_done"),
      own("fs_list"),
      own("fs_delete"),
      at("read", "/work/a"),
      at("edit", "/work/a"),
      { name: "list_resources", kind: "other" },
      { name: "read_resource", kind: "read" },
      { name: "manage_task", kind: "other" },
    ])
      expect(may(RUN, call), JSON.stringify(call)).toBe(true);
  });

  it("lets none run a command, search the web, or leave the work tree", () => {
    for (const call of [
      { name: "run_command", kind: "execute" },
      { name: "call_mcp_tool", kind: "execute" },
      { name: "invoke_subagent", kind: "other" },
      { name: "search_web", kind: "search" },
      { name: "mcp_other_submit_done", kind: "other" },
      own("submit_failed"),
      at("read", "/home/.gemini/config/mcp_config.json"),
      at("edit", "/home/.gemini/config/hooks.json"),
    ])
      expect(may(RUN, call), JSON.stringify(call)).toBe(false);
  });

  it("lets one that may run commands do so by the broker alone, and it submits nothing", () => {
    const run = { ...RUN, runsCommands: true };
    expect(may(run, own("run_command"))).toBe(true);
    expect(may({ ...RUN, runsCommands: false }, own("run_command"))).toBe(false);
    expect(may(RUN, own("run_command"))).toBe(false);
    expect(may(run, { name: "run_command", kind: "execute" })).toBe(false);
    expect(agyPolicy(run).submits).toEqual(["mcp_fck_submit_done"]);
  });

  describe("the images of its own tool", () => {
    const HOME = "/home/agy";
    const STEP = `${HOME}/.gemini/antigravity-cli/brain/0123abcd-0123-0123-0123-0123456789ab/.system_generated/steps/12`;
    const SHOWN = `${STEP}/media_0.png`;
    const with_ = (...seen: ReadonlyArray<string>) => ({
      ...RUN,
      runsCommands: true,
      images: { home: HOME, seen: new Set(seen) },
    });

    it("may be read once they were looked at, and nothing else done to them", () => {
      expect(may(with_(SHOWN), at("read", SHOWN))).toBe(true);
      expect(may(with_(SHOWN), own("view_image"))).toBe(true);
      expect(may(with_(), at("read", SHOWN))).toBe(false);
      expect(may({ ...RUN, runsCommands: true }, at("read", SHOWN))).toBe(false);
      expect(may({ ...RUN, runsCommands: true }, own("view_image"))).toBe(false);
      for (const kind of ["edit", "delete", "search", "execute", "move", "other"])
        expect(may(with_(SHOWN), at(kind, SHOWN)), kind).toBe(false);
      const both = { ...at("read", SHOWN), locations: [{ path: SHOWN }, { path: `${HOME}/x` }] };
      expect(may(with_(SHOWN), both)).toBe(false);
    });

    const OTHERS = [
      `${HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified`,
      `${STEP}/media_0.txt`,
      `${STEP}/media_0.png.txt`,
      `${STEP}/../12/media_0.png`,
      `${STEP}/x/media_0.png`,
      `${STEP}/media_.png`,
      SHOWN.replace("/steps/12/", "/steps/x/"),
      SHOWN.replace("0123abcd", "0123ABCD"),
      SHOWN.replace("0123abcd-", ""),
      SHOWN.replace(HOME, "/home/other"),
      SHOWN.replace(HOME, `${HOME}/.gemini`),
    ];

    it("are no other files, whatever was looked at", () => {
      for (const path of OTHERS) expect(may(with_(path), at("read", path)), path).toBe(false);
    });

    it("have a number of any length, and either name of a JPEG", () => {
      for (const name of ["media_12.png", "media_0.jpg", "media_0.jpeg"]) {
        const path = `${STEP}/${name}`;
        expect(may(with_(path), at("read", path)), name).toBe(true);
        expect(mediaIn(HOME, JSON.stringify({ path }))).toEqual([path]);
      }
    });

    it("are found in a message by their whole path, a few of them", () => {
      const line = (...paths: ReadonlyArray<string>) =>
        JSON.stringify({ locations: paths.map((path) => ({ path })) });
      expect(mediaIn(HOME, line(SHOWN, SHOWN, "/work/a"))).toEqual([SHOWN]);
      expect(mediaIn(HOME, line(...OTHERS))).toEqual([]);
      const many = Array.from({ length: 9 }, (_, i) => `${STEP}/media_${i}.jpeg`);
      expect(mediaIn(HOME, line(...many))).toEqual(many.slice(0, 4));
    });

    it("are PNG or JPEG files of at most 3 MB", () => {
      const png = " 89 50 4e 47 0d 0a 1a 0a\n";
      const cases: ReadonlyArray<readonly [string, boolean]> = [
        [`      12\n${png}`, true],
        [`${3 << 20}\n${png}`, true],
        [`${(3 << 20) + 1}\n${png}`, false],
        ["12\n ff d8 ff e0 00 10 4a 46\n", true],
        ["12\n 7b 22 61 63 63 65 73 73\n", false],
        [`-5\n${png}`, false],
        [`0x10\n${png}`, false],
        [png, false],
        ["", false],
        ["12\n", false],
      ];
      for (const [said, is] of cases) expect(isMedia(said), said).toBe(is);
    });

    it("are plain files in that very folder, that no link leads to", () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), "fck-media-")));
      try {
        const path = SHOWN.replace(HOME, home);
        const step = dirname(path);
        const outside = join(home, "outside");
        const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(9)]);
        mkdirSync(step, { recursive: true });
        mkdirSync(outside);
        writeFileSync(join(outside, "media_0.png"), png);
        const look = () => {
          const [program, ...args] = lookAtMedia(home, path);
          return isMedia(spawnSync(program!, args, { encoding: "utf8" }).stdout);
        };
        expect(look()).toBe(false);
        writeFileSync(path, png);
        expect(look()).toBe(true);
        writeFileSync(path, "a login");
        expect(look()).toBe(false);
        rmSync(path);
        symlinkSync(join(outside, "media_0.png"), path);
        expect(look()).toBe(false);
        rmSync(step, { recursive: true });
        symlinkSync(outside, step);
        expect(look()).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  // agy 1.6.2 ends a call to a server of session/new after 3 minutes, and drops one whose
  // `tools` are of any other shape without a word (measured 2026-12-27).
  it("has the broker in agy's own config with a time as long as a command, each tool eager", () => {
    const server = { command: "/n", args: ["a", "b"], env: { X: "1" } };
    expect(JSON.parse(mcpFile({ ...server, tools: ["submit_done", "run_command"] }))).toEqual({
      mcpServers: {
        fck: {
          ...server,
          timeoutSeconds: 1200,
          tools: { submit_done: { eager: true }, run_command: { eager: true } },
        },
      },
    });
  });

  it("lets a run that only reads change nothing", () => {
    const run = { ...RUN, filesWritable: false };
    expect(may(run, at("read", "/work/a"))).toBe(true);
    expect(may(run, own("fs_read"))).toBe(true);
    for (const call of [at("edit", "/work/a"), own("fs_write"), own("fs_edit"), own("fs_delete")])
      expect(may(run, call), JSON.stringify(call)).toBe(false);
  });

  it("lets a run given no files submit alone", () => {
    const run = { submits: ["submit_done"], filesWritable: true };
    expect(may(run, own("submit_done"))).toBe(true);
    for (const call of [
      at("read", "/work/a"),
      at("edit", "/work/a"),
      at("read", "/"),
      own("fs_read"),
    ])
      expect(may(run, call), JSON.stringify(call)).toBe(false);
    expect(agyPolicy(run)).toMatchObject({
      work: "",
      reads: false,
      writes: false,
      ownTools: ["mcp_fck_submit_done"],
    });
  });

  it("knows which tools submit: nothing changes after one", () => {
    expect(agyPolicy(RUN).submits).toEqual(["mcp_fck_submit_done"]);
  });
});

describe("agentFile", () => {
  const tools = (run: Parameters<typeof agentFile>[0]) => agentFile(run).match(/^tools: .*$/gm);
  it("gives the main agent agy's own file tools, those of the run's workspace alone", () => {
    expect(agentFile(RUN)).toMatch(/^---\nname: fcktory\n/);
    expect(agentFile(RUN)).toContain("\nmainAgent: true\nsubagent: false\n");
    expect(tools(RUN)).toEqual(["tools: [read_file, write_file, edit_file]"]);
    expect(tools({ files: "/work", filesWritable: false })).toEqual(["tools: [read_file]"]);
    expect(tools({ filesWritable: true })).toEqual(["tools: []"]);
  });
});

describe("agy's environment, version, HOME and hosts", () => {
  it("holds no key and nothing of the factory's own environment", () => {
    expect(agyEnv("/h")).toEqual({
      HOME: "/h",
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      SSL_CERT_FILE: "/h/ca.pem",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    });
  });

  it("takes the measured version alone", () => {
    expect(isAgyVersion("1.6.2\n")).toBe(true);
    for (const said of ["1.6.20\n", "11.6.2\n", "1.6.2", "1.6.2\nx\n", ""])
      expect(isAgyVersion(said)).toBe(false);
  });

  it("keeps the login and its session file, and reaches Google's agent API and its login alone", () => {
    expect(AGY_HOME).toEqual({
      mark: ".fcktory-agy-home",
      login: ".gemini/antigravity-cli/antigravity-oauth-token-unified",
      besides: [".gemini/antigravity-cli/antigravity-oauth-token-unified-session"],
    });
    expect(AGY_ALLOW_HOSTS).toEqual([
      "daily-cloudcode-pa.googleapis.com",
      "aicode.googleapis.com",
      "oauth2.googleapis.com",
    ]);
  });
});
