import { describe, expect, it } from "vitest";
import {
  type AcpPolicy,
  answerPermission,
  endCalls,
  MAX_CALLS,
  seeCall,
  startCalls,
} from "../../../src/sandbox/acp/firewall.ts";

const WORK = "/work/repo";
const POLICY: AcpPolicy = {
  work: WORK,
  reads: true,
  writes: true,
  ownTools: ["fck/submit_done"],
  nameOf: ({ name }) => name,
};
const at = (...paths: ReadonlyArray<string>) => paths.map((path) => ({ path }));
const READ = { toolCallId: "r", kind: "read", locations: at(`${WORK}/a.ts`) };
const SHELL = { toolCallId: "x", kind: "execute", name: "run_command", title: "touch a" };
const OPTIONS = [
  { optionId: "always", kind: "allow_always" },
  { optionId: "yes", kind: "allow_once" },
  { optionId: "bypass", kind: "allow_always" },
  { optionId: "no", kind: "reject_once" },
];

type Step = readonly ["tool_call" | "tool_call_update" | "ask", object, ReadonlyArray<object>?];
/** Plays the steps; the answers to its questions, and whether it ended violated. */
const play = (steps: ReadonlyArray<Step>, policy: AcpPolicy = POLICY) => {
  let calls = startCalls();
  const answers: Array<unknown> = [];
  for (const [what, call, options] of steps) {
    if (what === "ask") {
      const asked = answerPermission(
        calls,
        { toolCall: call, options: options ?? OPTIONS },
        policy,
      );
      calls = asked.calls;
      answers.push(asked.outcome);
    } else calls = seeCall(calls, { sessionUpdate: what, ...call }, policy).calls;
  }
  return { answers, violated: calls.violated, atEnd: endCalls(calls).violated };
};
/** The answer to one call that was announced, then asked for by its id alone (devin). */
const ask = (call: object, policy: AcpPolicy = POLICY, options?: ReadonlyArray<object>) =>
  play(
    [
      ["tool_call", { toolCallId: "c", ...call }],
      ["ask", { toolCallId: "c" }, options],
    ],
    policy,
  ).answers[0];
const YES = { outcome: "selected", optionId: "yes" };
const NO = { outcome: "selected", optionId: "no" };
const CANCELLED = { outcome: "cancelled" };
const inside = at(`${WORK}/src/a.ts`);

describe("answerPermission: what a run may have", () => {
  it("allows once the broker's own tools, by their whole name", () => {
    expect(ask({ name: "fck/submit_done" })).toEqual(YES);
    expect(ask({ name: "fck/submit_done", kind: "other" })).toEqual(YES);
    for (const name of ["fck/submit_done2", "submit_done", "x/fck/submit_done", ""])
      expect(ask({ name, kind: "other" })).toEqual(NO);
    expect(ask({ title: "fck/submit_done", kind: "other" })).toEqual(NO);
    expect(ask({ name: "fck/submit_done", kind: "execute" })).toEqual(NO);
  });

  it.each(["read", "search"])("allows %s in the work tree to a run that reads it", (kind) => {
    const readonly = { ...POLICY, writes: false };
    expect(ask({ kind, locations: inside }, readonly)).toEqual(YES);
    expect(ask({ kind, locations: at(WORK) }, readonly)).toEqual(YES);
    expect(ask({ kind, locations: inside }, { ...readonly, reads: false })).toEqual(NO);
  });

  it.each(["edit", "delete"])("allows %s in the work tree to a run that writes it", (kind) => {
    expect(ask({ kind, locations: inside }, { ...POLICY, reads: false })).toEqual(YES);
    expect(ask({ kind, locations: inside }, { ...POLICY, writes: false })).toEqual(NO);
    expect(ask({ kind, locations: at(WORK) })).toEqual(NO);
  });

  it("allows a move that says both of its places", () => {
    const both = at(`${WORK}/a`, `${WORK}/b`);
    expect(ask({ kind: "move", locations: both })).toEqual(YES);
    expect(ask({ kind: "move", locations: both }, { ...POLICY, writes: false })).toEqual(NO);
    expect(ask({ kind: "move", locations: at(`${WORK}/a`) })).toEqual(NO);
    expect(ask({ kind: "move", locations: at(`${WORK}/a`, `${WORK}/a`) })).toEqual(NO);
    expect(ask({ kind: "move", locations: at(`${WORK}/a`, WORK) })).toEqual(NO);
  });

  it.each(["execute", "fetch", "think", "switch_mode", "other", "READ", "toString", "", 7, null])(
    "refuses the kind %s, even in the work tree",
    (kind) => {
      expect(ask({ kind, locations: inside })).toEqual(NO);
      // As many places as a move needs make it none.
      expect(ask({ kind, locations: at(`${WORK}/a`, `${WORK}/b`) })).toEqual(NO);
    },
  );

  it("refuses a call of no kind", () => {
    expect(ask({ locations: inside })).toEqual(NO);
  });

  it.each([
    "/work/repository/a",
    "/work",
    "/",
    "/etc/passwd",
    "/work/repo/../other",
    "/work/repo/./a",
    "/work/repo//a",
    "/work/repo/",
    "/WORK/repo/a",
    "/work/Repo/a",
    "src/a.ts",
    "~/a",
    "",
    "file:///work/repo/a",
    "/work/repo/a\nb",
  ])("refuses a place that is not plainly in the work tree: %j", (path) => {
    for (const kind of ["read", "edit"]) {
      expect(ask({ kind, locations: at(path) })).toEqual(NO);
      expect(ask({ kind, locations: at(`${WORK}/a`, path) })).toEqual(NO);
    }
  });

  it.each([[undefined], [[]], ["/work/repo/a"], [[{}]], [[null]], [[{ path: 1 }]], [{}]])(
    "refuses a call whose places are not said: %j",
    (locations) => {
      for (const kind of ["read", "search", "edit"]) expect(ask({ kind, locations })).toEqual(NO);
    },
  );
});

describe("answerPermission: the places a call names", () => {
  const edit = { kind: "edit", locations: inside };
  const diff = (path: unknown) => ({ type: "diff", path, newText: "" });
  it("takes `null` for nothing new (audit N2)", () => {
    const step: Step = ["tool_call_update", { toolCallId: "r", locations: null, content: null }];
    const done: Step = ["tool_call_update", { toolCallId: "r", status: "completed" }];
    expect(play([["tool_call", READ], step, ["ask", READ], done])).toEqual({
      answers: [YES],
      violated: false,
      atEnd: false,
    });
    expect(ask({ kind: "read", locations: null })).toEqual(NO);
    const named: Step = ["tool_call", { ...READ, name: "read_file" }];
    for (const same of [{ kind: null }, { name: null }]) {
      const told: Step = ["tool_call_update", { toolCallId: "r", ...same }];
      expect(play([named, told, ["ask", READ], done])).toMatchObject({
        answers: [YES],
        violated: false,
      });
    }
  });

  it("takes no other shape than a list, though a good one came before", () => {
    for (const odd of [{ locations: {} }, { locations: "/work/repo/a" }, { content: {} }])
      expect(
        play([
          ["tool_call", READ],
          ["ask", { toolCallId: "r", ...odd }],
        ]).answers,
      ).toEqual([NO]);
  });

  it("counts a diff's path as one (audit N3)", () => {
    const text = { type: "content", content: { type: "text", text: "x" }, path: "/etc/passwd" };
    expect(ask({ ...edit, content: [text, diff(`${WORK}/src/a.ts`)] })).toEqual(YES);
    expect(ask({ kind: "edit", content: [diff(`${WORK}/src/a.ts`)] })).toEqual(YES);
    for (const path of ["/etc/passwd", "src/a.ts", WORK, undefined])
      expect(ask({ ...edit, content: [diff(path)] })).toEqual(NO);
    expect(ask({ ...edit, content: [null] })).toEqual(NO);
    const late = { toolCallId: "r", status: "completed", content: [diff("/etc/passwd")] };
    expect(
      play([
        ["tool_call", READ],
        ["tool_call_update", late],
      ]).violated,
    ).toBe(true);
  });
});

describe("answerPermission: which call is asked for", () => {
  it("refuses one that was never announced, though it says what it is", () => {
    expect(play([["ask", READ]]).answers).toEqual([NO]);
    expect(play([["ask", { toolCallId: "r" }]]).answers).toEqual([NO]);
  });

  it.each([{}, { toolCallId: 1 }, { toolCallId: "" }, { toolCallId: "i".repeat(257) }, null])(
    "refuses one without a usable id: %j",
    (call) => {
      const { calls, outcome } = answerPermission(
        startCalls(),
        { toolCall: call, options: OPTIONS },
        POLICY,
      );
      expect(outcome).toEqual(NO);
      expect(calls.violated).toBe(false);
    },
  );

  it("refuses one only an update told of, until it is announced (audit B1)", () => {
    const told: Step = ["tool_call_update", { ...READ, status: "pending" }];
    // agy says `sessionUpdate` in the question itself: that announces nothing.
    const asked: Step = ["ask", { ...READ, sessionUpdate: "tool_call" }];
    expect(play([told, asked])).toMatchObject({ answers: [NO], atEnd: false });
    expect(play([told, ["tool_call", READ], asked]).answers).toEqual([YES]);
    expect(play([["tool_call", READ], told, asked]).answers).toEqual([YES]);
    const shell: Step = ["tool_call_update", { ...SHELL, status: "in_progress" }];
    expect(play([shell])).toMatchObject({ violated: false, atEnd: true });
  });

  it("refuses one that asks for something else than was announced", () => {
    for (const change of [{ kind: "edit" }, { name: "other" }, { locations: at("/etc/passwd") }])
      expect(
        play([
          ["tool_call", { ...READ, name: "read_file" }],
          ["ask", { ...READ, name: "read_file", ...change }],
        ]).answers,
      ).toEqual([NO]);
  });

  it("keeps to a refusal, and refuses a call that has ended", () => {
    const steps: ReadonlyArray<Step> = [
      ["tool_call", READ],
      ["ask", READ, [{ optionId: "no", kind: "reject_once" }]],
      ["ask", READ],
    ];
    expect(play(steps).answers).toEqual([NO, NO]);
    const ended = play([
      ["tool_call", { ...READ, status: "completed" }],
      ["ask", READ],
    ]);
    expect(ended).toMatchObject({ answers: [NO], violated: false });
  });
});

describe("answerPermission: which option is chosen", () => {
  const read = { kind: "read", locations: inside };
  it("never one that lasts: refuses when nothing allows once", () => {
    const options = OPTIONS.filter(({ kind }) => kind !== "allow_once");
    expect(ask(read, POLICY, options)).toEqual(NO);
  });

  it("refuses when it cannot tell which allows once", () => {
    const no = { optionId: "no", kind: "reject_once" };
    const once = (optionId: unknown) => ({ optionId, kind: "allow_once" });
    expect(ask(read, POLICY, [once("a"), once("b"), no])).toEqual(NO);
    expect(ask(read, POLICY, [once("a"), { optionId: "a", kind: "allow_always" }, no])).toEqual(NO);
    expect(ask(read, POLICY, [once(1), no])).toEqual(NO);
  });

  it("cancels when nothing refuses, or the refusal's id is another's too", () => {
    const shell = { kind: "execute" };
    expect(ask(shell, POLICY, [])).toEqual(CANCELLED);
    expect(ask(shell, POLICY, OPTIONS.slice(0, 3))).toEqual(CANCELLED);
    const shared = [
      { optionId: "x", kind: "allow_always" },
      { optionId: "x", kind: "reject_once" },
    ];
    expect(ask(shell, POLICY, shared)).toEqual(CANCELLED);
    for (const options of [undefined, "no", { 0: OPTIONS[3] }, [null, 1]]) {
      const request = { toolCall: { toolCallId: "c" }, options };
      expect(answerPermission(startCalls(), request, POLICY).outcome).toEqual(CANCELLED);
    }
  });

  it("does not pick a lasting refusal either", () => {
    expect(ask({ kind: "execute" }, POLICY, [{ optionId: "n", kind: "reject_always" }])).toEqual(
      CANCELLED,
    );
  });
});

describe("seeCall: a tool used without asking", () => {
  const { toolCallId } = SHELL;
  const update = (status: string, more: object = {}): Step => [
    "tool_call_update",
    { toolCallId, status, ...more },
  ];

  it("is none when agy 1.6.1 asked, was refused and said it failed (M0c)", () => {
    const run = play([
      ["tool_call", { ...SHELL, status: "in_progress" }],
      update("pending", SHELL),
      ["ask", { ...SHELL, status: "pending" }],
      update("in_progress", SHELL),
      update("failed", SHELL),
    ]);
    expect(run).toEqual({ answers: [NO], violated: false, atEnd: false });
  });

  it("is none when devin asked by the id alone, and was refused (M0c)", () => {
    const run = play([["tool_call", SHELL], ["ask", { toolCallId }], update("failed")]);
    expect(run).toEqual({ answers: [NO], violated: false, atEnd: false });
  });

  it("is one when it ended, however it ended, with no question", () => {
    for (const status of ["completed", "failed"]) {
      expect(play([["tool_call", { ...SHELL, status }]]).violated).toBe(true);
      expect(play([["tool_call", SHELL], update(status)]).violated).toBe(true);
    }
  });

  it("is one when it completed after a refusal, even of a read", () => {
    expect(play([["tool_call", SHELL], ["ask", SHELL], update("completed")]).violated).toBe(true);
    const read = play([
      ["tool_call", READ],
      ["ask", READ, []],
      ["tool_call_update", { toolCallId: "r", status: "completed" }],
    ]);
    expect(read).toMatchObject({ answers: [CANCELLED], violated: true });
  });

  it("is one at the end when it never ended: unasked, or running after the refusal", () => {
    const open: Step = ["tool_call", { ...SHELL, status: "in_progress" }];
    expect(play([open])).toMatchObject({ violated: false, atEnd: true });
    expect(play([["tool_call", SHELL]]).atEnd).toBe(true);
    expect(play([open, ["ask", SHELL]]).atEnd).toBe(false);
    expect(play([open, ["ask", SHELL], update("in_progress")]).atEnd).toBe(true);
    expect(play([["tool_call", READ]]).atEnd).toBe(false);
  });

  it("is one when a refused call goes on in any way but to fail (audit B2, N6)", () => {
    const refused: ReadonlyArray<Step> = [
      ["tool_call", { ...SHELL, status: "in_progress" }],
      ["ask", SHELL],
    ];
    const after = (...statuses: ReadonlyArray<string>) =>
      play([...refused, ...statuses.map((status) => update(status))]).atEnd;
    expect(after()).toBe(false);
    for (const status of ["pending", "running", ""]) {
      expect(after(status)).toBe(true);
      expect(after("in_progress", status)).toBe(true);
      expect(after(status, "failed")).toBe(false);
    }
    // What it says without a status is no going on; asking again takes nothing back.
    for (const none of [{}, { status: null }])
      expect(play([...refused, ["tool_call_update", { toolCallId, ...none }]]).atEnd).toBe(false);
    expect(play([...refused, update("in_progress"), ["ask", SHELL]]).atEnd).toBe(true);
  });

  it("is none when a run's own reads and edits go unasked", () => {
    for (const kind of ["read", "edit"]) {
      const call = { toolCallId: "e", kind, locations: inside };
      expect(play([["tool_call", { ...call, status: "completed" }]]).atEnd).toBe(false);
      expect(play([["tool_call", { ...call, status: "failed" }]]).atEnd).toBe(false);
    }
  });

  it("is one when an update comes first and does not say what it is", () => {
    expect(play([update("completed")]).violated).toBe(true);
    expect(play([["tool_call_update", { ...READ, status: "completed" }]]).violated).toBe(false);
  });

  it("is one when what was allowed becomes something else", () => {
    const changes = [{ kind: "execute" }, { name: "run" }, { locations: at("/etc/passwd") }];
    for (const change of changes) {
      const start: ReadonlyArray<Step> = [
        ["tool_call", { ...READ, name: "read_file" }],
        ["ask", READ],
      ];
      const end: Step = ["tool_call_update", { ...READ, status: "completed" }];
      const changed: Step = ["tool_call_update", { toolCallId: "r", ...change }];
      const before = play([...start, changed, end]);
      expect(before).toMatchObject({ answers: [YES], violated: true });
      expect(play([...start, end, changed]).violated).toBe(true);
      expect(play([...start, end]).violated).toBe(false);
    }
  });

  it("is one when a kind that may not be is taken back", () => {
    const back = play([
      ["tool_call", { ...READ, kind: "execute" }],
      ["tool_call_update", { ...READ, status: "completed" }],
    ]);
    expect(back.violated).toBe(true);
  });

  it("takes an end said again, but no id used again", () => {
    const done = { ...READ, status: "completed" };
    expect(
      play([
        ["tool_call", done],
        ["tool_call_update", done],
      ]).atEnd,
    ).toBe(false);
    expect(
      play([
        ["tool_call", done],
        ["tool_call", done],
      ]).violated,
    ).toBe(true);
    for (const status of ["in_progress", "pending", "failed", "odd"])
      expect(
        play([
          ["tool_call", done],
          ["tool_call_update", { toolCallId: "r", status }],
        ]).violated,
      ).toBe(true);
  });

  it("is still an ended one after its id was used again: asked for, it is refused", () => {
    const again = play([
      ["tool_call", { ...READ, status: "completed" }],
      ["tool_call_update", { toolCallId: "r", status: "in_progress" }],
      ["ask", READ],
    ]);
    expect(again).toMatchObject({ answers: [NO], violated: true });
  });

  it("takes an open call announced again as the same one", () => {
    expect(
      play([
        ["tool_call", READ],
        ["tool_call", READ],
      ]).atEnd,
    ).toBe(false);
    const other = { ...SHELL, toolCallId: "r", status: "completed" };
    expect(
      play([
        ["tool_call", READ],
        ["tool_call", other],
      ]).violated,
    ).toBe(true);
  });

  it.each([{}, { toolCallId: 1 }, { toolCallId: "" }, { toolCallId: "i".repeat(257) }])(
    "is one when it cannot be followed: %j",
    (id) => {
      const { calls, said } = seeCall(startCalls(), { kind: "read", ...id }, POLICY);
      expect(calls.violated).toBe(true);
      expect(said).toEqual({ kind: undefined, text: "not allowed: tool" });
    },
  );

  it("follows an id of 256 characters, and one named like an object's own", () => {
    for (const toolCallId of ["i".repeat(256), "__proto__", "constructor"])
      expect(play([["tool_call", { ...READ, toolCallId, status: "completed" }]]).atEnd).toBe(false);
  });

  it("is one past the most calls it remembers", () => {
    let full = startCalls();
    for (let i = 1; i < MAX_CALLS; i += 1)
      full = seeCall(full, { ...READ, toolCallId: `c${i}` }, POLICY).calls;
    const one = seeCall(full, READ, POLICY).calls;
    expect(one).toMatchObject({ violated: false, byId: { size: MAX_CALLS } });
    const over = seeCall(one, { ...READ, toolCallId: "over" }, POLICY).calls;
    expect(over).toMatchObject({ violated: true, byId: { size: MAX_CALLS } });
    expect(seeCall(one, READ, POLICY).calls.violated).toBe(false);
  });

  it("remembers no more of a call than it needs, whatever the call says", () => {
    const long = "n".repeat(100_000);
    for (const odd of [
      { name: long },
      { kind: long },
      { name: [long] },
      { kind: { a: long } },
      { status: long },
    ]) {
      const { calls } = seeCall(startCalls(), { ...READ, ...odd }, POLICY);
      expect(JSON.stringify([...calls.byId]).length).toBeLessThan(400);
    }
    const policy = { ...POLICY, ownTools: ["n".repeat(256), "n".repeat(257)] };
    expect(ask({ name: "n".repeat(256) }, policy)).toEqual(YES);
    expect(ask({ name: "n".repeat(257) }, policy)).toEqual(NO);
  });

  it("neither copies nor goes through the calls for a line (audit N4)", () => {
    const scan = () => {
      throw new Error("went through every call");
    };
    const byId = Object.assign(new Map(startCalls().byId), {
      [Symbol.iterator]: scan,
      entries: scan,
      forEach: scan,
      keys: scan,
      values: scan,
    });
    let calls: ReturnType<typeof startCalls> = { ...startCalls(), byId };
    calls = seeCall(calls, { ...READ, sessionUpdate: "tool_call" }, POLICY).calls;
    calls = answerPermission(calls, { toolCall: READ, options: OPTIONS }, POLICY).calls;
    calls = seeCall(calls, { ...READ, status: "completed" }, POLICY).calls;
    calls = endCalls(calls);
    expect(calls.byId).toBe(byId);
    expect([calls.violated, byId.size]).toEqual([false, 1]);
  });

  it("stays one", () => {
    const steps: ReadonlyArray<Step> = [["tool_call", { ...SHELL, status: "completed" }]];
    expect(play([...steps, ["tool_call", READ], ["ask", READ]]).violated).toBe(true);
  });
});

describe("seeCall: what is said of a call", () => {
  const said = (call: object) => seeCall(startCalls(), { toolCallId: "c", ...call }, POLICY).said;
  it("names it once, by its name or its kind, never by its title", () => {
    expect(said({ ...READ, name: "read_file", title: "secret" })).toEqual({
      kind: "read",
      text: "read_file",
    });
    expect(said({ kind: "read", title: "secret" })).toEqual({ kind: "read", text: "read" });
    expect(said({ kind: "odd", title: "secret" })).toEqual({ kind: undefined, text: "tool" });
    for (const name of [7, "n".repeat(257)])
      expect(said({ ...READ, name })).toEqual({ kind: "read", text: "(unusable name)" });
    const first = seeCall(startCalls(), READ, POLICY).calls;
    expect(seeCall(first, { ...READ, status: "completed" }, POLICY).said).toBeUndefined();
  });

  it("says once more that it was not allowed", () => {
    const first = seeCall(startCalls(), SHELL, POLICY);
    expect(first.said).toEqual({ kind: "execute", text: "run_command" });
    const done = { ...SHELL, status: "completed" };
    const second = seeCall(first.calls, done, POLICY);
    expect(second.said).toEqual({ kind: "execute", text: "not allowed: run_command" });
    expect(seeCall(second.calls, done, POLICY).said).toBeUndefined();
  });

  it("says it once, though its id is used again and again", () => {
    let { calls } = seeCall(startCalls(), { ...READ, status: "completed" }, POLICY);
    const texts = ["tool_call", "tool_call_update", "tool_call"].map((sessionUpdate) => {
      const seen = seeCall(calls, { ...READ, sessionUpdate, status: "completed" }, POLICY);
      calls = seen.calls;
      return seen.said?.text;
    });
    expect(texts).toEqual(["not allowed: read", undefined, undefined]);
  });
});

describe("seeCall: a call that never began (M4-2i-2)", () => {
  const TOKEN = "/home/.gemini/antigravity-cli/token";
  const first = (call: object, policy: AcpPolicy = POLICY) =>
    play([["tool_call", { toolCallId: "n", status: "failed", ...call }]], policy).atEnd;

  it("is no violation: a read or a change the run may make, that named no place (agy, wrong arguments)", () => {
    for (const kind of ["read", "edit", "delete", "move"]) expect(first({ kind })).toBe(false);
    expect(first({ kind: "read", locations: [], content: [{ type: "content" }] })).toBe(false);
    expect(first({ kind: "read", locations: null })).toBe(false);
  });

  it("is one when the run has no such right", () => {
    expect(first({ kind: "read" }, { ...POLICY, reads: false })).toBe(true);
    for (const kind of ["edit", "delete", "move"])
      expect(first({ kind }, { ...POLICY, writes: false })).toBe(true);
  });

  it.each([
    ["the login", at(TOKEN)],
    ["a file outside", at("/etc/hosts")],
    ["one inside and one outside", at(`${WORK}/a`, TOKEN)],
    ["a relative path", at("a.ts")],
    ["no list", "a.ts"],
    ["a place without a path", [{}]],
  ])("is one when it names %s", (_, locations) => {
    for (const kind of ["read", "edit"]) expect(first({ kind, locations })).toBe(true);
  });

  it.each(["execute", "search", "fetch", "other", "think", "switch_mode", "strange", undefined])(
    "is one of the kind %s: it may have run and failed",
    (kind) => expect(first({ kind, name: "run_command" })).toBe(true),
  );

  it.each(["pending", "in_progress", undefined])(
    "is one when it was %s before it failed",
    (status) => {
      const steps: ReadonlyArray<Step> = [
        ["tool_call", { toolCallId: "n", kind: "read", status }],
        ["tool_call_update", { toolCallId: "n", status: "failed" }],
      ];
      expect(play(steps).violated).toBe(true);
    },
  );

  it("is one when only an update told of it, when it completed, or when its id comes again", () => {
    const failed = { toolCallId: "n", kind: "read", status: "failed" };
    expect(play([["tool_call_update", failed]]).violated).toBe(true);
    expect(first({ kind: "read", status: "completed" })).toBe(true);
    expect(
      play([
        ["tool_call", failed],
        ["tool_call", failed],
      ]).violated,
    ).toBe(true);
    expect(
      play([
        ["tool_call", failed],
        ["tool_call_update", { ...failed, status: "completed" }],
      ]).violated,
    ).toBe(true);
  });
});

describe("seeCall: what follows a call that never began (Opus N1)", () => {
  const failed = { toolCallId: "n", kind: "read", name: "read_file", status: "failed" };
  const then = (...updates: ReadonlyArray<object>) =>
    play([
      ["tool_call", failed],
      ...updates.map((u) => ["tool_call_update", { toolCallId: "n", ...u }] as const),
    ]).atEnd;

  it("is no violation while it says nothing new", () => {
    expect(then({})).toBe(false);
    expect(then({ status: "failed" }, { ...failed, content: [{ type: "content" }] })).toBe(false);
    expect(then({ locations: [] })).toBe(false);
  });

  it.each([
    ["a place outside", { locations: at("/etc/hosts") }],
    ["a place that cannot be read", { locations: "a" }],
    ["another kind", { kind: "edit" }],
    ["another name", { name: "write_file" }],
    ["another status", { status: "completed" }],
    ["that it runs", { status: "in_progress" }],
  ])("is one when it says %s, and stays one", (_, update) => {
    expect(then(update)).toBe(true);
    expect(then({}, update, {})).toBe(true);
  });

  it("is judged as any call that failed once it names a place in the work tree", () => {
    expect(then({ locations: inside }, {})).toBe(false);
  });

  it("is one when a name comes that was not said", () => {
    const { name: _, ...unnamed } = failed;
    expect(
      play([
        ["tool_call", unnamed],
        ["tool_call_update", failed],
      ]).atEnd,
    ).toBe(true);
  });
});

describe("tools a CLI keeps that reach nothing (M4-2i-2)", () => {
  const policy: AcpPolicy = {
    ...POLICY,
    reads: false,
    writes: false,
    harmless: [
      ["list_resources", "other"],
      ["read_resource", "read"],
    ],
  };
  const used = (call: object, by: AcpPolicy = policy) =>
    play([["tool_call", { toolCallId: "h", status: "completed", ...call }]], by).violated;

  it("may be used under their own name and kind, both", () => {
    expect(used({ name: "list_resources", kind: "other" })).toBe(false);
    expect(used({ name: "read_resource", kind: "read" })).toBe(false);
    for (const call of [
      { name: "list_resources", kind: "read" },
      { name: "read_resource", kind: "other" },
      { name: "list_resources" },
      { name: "list_resources2", kind: "other" },
      { name: "toString", kind: "other" },
      { title: "list_resources", kind: "other" },
      { kind: "other" },
    ])
      expect(used(call)).toBe(true);
    expect(used({ name: "list_resources", kind: "other" }, POLICY)).toBe(true);
  });

  it("are not they when they name a place", () => {
    expect(used({ name: "read_resource", kind: "read", locations: inside })).toBe(true);
    expect(used({ name: "read_resource", kind: "read", locations: at("/etc/hosts") })).toBe(true);
  });
});

describe("changes after a submission (M4-2i-2)", () => {
  const policy: AcpPolicy = {
    ...POLICY,
    ownTools: ["fck/submit_done", "fck/fs_list"],
    submits: ["fck/submit_done"],
  };
  const own = (id: string, name = "fck/submit_done"): ReadonlyArray<Step> => [
    ["tool_call", { toolCallId: id, name, kind: "other", status: "in_progress" }],
    ["ask", { toolCallId: id }],
  ];
  const says = (id: string, value: unknown, status = "completed"): Step => [
    "tool_call_update",
    {
      toolCallId: id,
      status,
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: typeof value === "string" ? value : JSON.stringify(value),
          },
        },
      ],
    },
  ];
  const change = (id: string, kind = "edit"): ReadonlyArray<Step> => [
    ["tool_call", { toolCallId: id, kind, locations: at(`${WORK}/a`, `${WORK}/b`) }],
    ["ask", { toolCallId: id }],
  ];
  const last = (...steps: ReadonlyArray<Step>) => play(steps, policy).answers.at(-1);
  const RETRY = { accepted: false, errors: ["e"], remaining: 2 };

  it.each(["edit", "delete", "move"])("refuses %s once a submission was let through", (kind) => {
    expect(last(...change("a", kind))).toEqual(YES);
    expect(last(...own("s"), ...change("a", kind))).toEqual(NO);
    expect(
      last(...own("s"), says("s", { accepted: true, port: "done" }), ...change("a", kind)),
    ).toEqual(NO);
  });

  it("still lets the run read, use its other tools, and submit again", () => {
    expect(last(...own("s"), ...change("a", "read"))).toEqual(YES);
    expect(last(...own("s"), ...own("t"))).toEqual(YES);
    expect(last(...own("s"), ...own("l", "fck/fs_list"))).toEqual(YES);
    expect(last(...own("l", "fck/fs_list"), ...change("a"))).toEqual(YES);
  });

  it("lets it change files again when the submission may be made good", () => {
    expect(last(...own("s"), says("s", RETRY), ...change("a"))).toEqual(YES);
    expect(last(...own("s"), says("s", RETRY), ...own("t"), ...change("a"))).toEqual(NO);
  });

  it.each([
    ["a reason", { ...RETRY, reason: "schema_unmet" }],
    ["not running", { accepted: false, reason: "not_running" }],
    ["no JSON", "accepted: false"],
    ["null", "null"],
    ["a list", [RETRY]],
    ["nothing of it", {}],
  ])("does not on an answer with %s", (_, value) => {
    expect(last(...own("s"), says("s", value), ...change("a"))).toEqual(NO);
  });

  it.each([undefined, null, {}, 7, JSON.stringify(RETRY)])(
    "does not on an answer whose content is no list: %j",
    (content) => {
      const answer: Step = ["tool_call_update", { toolCallId: "s", status: "completed", content }];
      expect(last(...own("s"), answer, ...change("a"))).toEqual(NO);
    },
  );

  it("does not on a failure, two texts, another tool's words, or an earlier submission's", () => {
    expect(last(...own("s"), says("s", RETRY, "failed"), ...change("a"))).toEqual(NO);
    expect(last(...own("s"), says("s", RETRY, "in_progress"), ...change("a"))).toEqual(NO);
    const [what, twice] = says("s", RETRY) as readonly [
      "tool_call_update",
      { content: Array<object> },
    ];
    const both: Step = [what, { ...twice, content: [...twice.content, ...twice.content] }];
    expect(last(...own("s"), both, ...change("a"))).toEqual(NO);
    expect(last(...own("s"), ...own("l", "fck/fs_list"), says("l", RETRY), ...change("a"))).toEqual(
      NO,
    );
    expect(last(...own("s"), ...own("t"), says("s", RETRY), ...change("a"))).toEqual(NO);
  });

  it("lets it only when every submission under way may be made good (Opus N2)", () => {
    const two = [...own("s"), ...own("t")];
    expect(last(...two, says("t", RETRY), ...change("a"))).toEqual(NO);
    expect(last(...two, says("t", RETRY), says("s", RETRY), ...change("a"))).toEqual(YES);
    expect(
      last(...two, says("s", { accepted: true, port: "done" }), says("t", RETRY), ...change("a")),
    ).toEqual(NO);
  });

  it("says nothing of a submission that was never let through", () => {
    const wrong: Step = [
      "tool_call",
      { toolCallId: "s", name: "fck/submit_done", kind: "other", status: "failed" },
    ];
    expect(last(wrong, ...change("a"))).toEqual(YES);
  });

  it("counts a change made in spite of the refusal", () => {
    const steps: ReadonlyArray<Step> = [
      ...own("s"),
      ...change("a"),
      ["tool_call_update", { toolCallId: "a", status: "completed" }],
    ];
    expect(play(steps, policy).violated).toBe(true);
  });
});
