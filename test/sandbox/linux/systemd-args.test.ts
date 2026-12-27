import { describe, expect, it } from "vitest";
import {
  asWorker,
  buildSystemdRunArgs,
  buildWatcherArgs,
  encodeBwrapOptions,
  interpretUnit,
  parseBoxUnits,
  parseShow,
  signalTargets,
  boxOfUnit,
  unitName,
  watcherUnitName,
} from "../../../src/sandbox/linux/systemd-args.ts";

const LIMITS = {
  memoryMaxBytes: 2_147_483_648,
  tasksMax: 256,
  cpuQuotaPercent: 200,
  runtimeMaxSec: 900,
};

describe("unitName", () => {
  it("names the control process's generation and the box id", () => {
    expect(unitName("0a1b2c3d4e5f6071", "impl-1")).toBe("fck-box-0a1b2c3d4e5f6071-impl-1.service");
  });
});

describe("buildSystemdRunArgs", () => {
  const args = buildSystemdRunArgs({
    generation: "0a1b2c3d4e5f6071",
    id: "impl-1",
    limits: LIMITS,
    filterPath: "/run/fck/box-impl-1/filter.bpf",
    optionsPath: "/run/fck/box-impl-1/options",
    command: ["/usr/bin/env", "a b"],
  });

  it("runs a unit of the worker's user manager, attached to our stdio, described by its name only", () => {
    expect(args.slice(0, 7)).toEqual([
      "systemd-run",
      "--user",
      "--quiet",
      "--pipe",
      "--wait",
      "--unit=fck-box-0a1b2c3d4e5f6071-impl-1.service",
      "--description=fck-box-0a1b2c3d4e5f6071-impl-1.service",
    ]);
    expect(args.some((arg) => arg.startsWith("--uid") || arg === "--system")).toBe(false);
  });

  it("does not collect, so a failed unit keeps its Result for interpretUnit", () => {
    expect(args).not.toContain("--collect");
  });

  it("sets every limit and reclaims the whole cgroup", () => {
    const properties = args.flatMap((arg, i) => (args[i - 1] === "-p" ? [arg] : []));
    expect(properties).toEqual([
      "MemoryMax=2147483648",
      "MemorySwapMax=0",
      "TasksMax=256",
      "CPUQuota=200%",
      "RuntimeMaxSec=900",
      "KillMode=control-group",
      "OOMPolicy=kill",
      "SendSIGKILL=yes",
      "TimeoutStopSec=2",
      "RestrictAddressFamilies=~AF_VSOCK",
    ]);
    expect(properties.some((p) => p.startsWith("NoNewPrivileges"))).toBe(false);
  });

  it("opens the seccomp filter as fd 3 and bwrap's options file as fd 4, through sh positional parameters", () => {
    const end = args.indexOf("--");
    expect(args.slice(end)).toEqual([
      "--",
      "/bin/sh",
      "-c",
      'exec 4<"$$1"; shift; exec /usr/bin/bwrap --seccomp 3 --args 4 "$$@" 3<"$$0"',
      "/run/fck/box-impl-1/filter.bpf",
      "/run/fck/box-impl-1/options",
      "--",
      "/usr/bin/env",
      "a b",
    ]);
  });
});

describe("encodeBwrapOptions (audit 3a-2 B1)", () => {
  it("ends every option with NUL, values with spaces, dollars and newlines kept whole", () => {
    expect(encodeBwrapOptions(["--setenv", "K", "a b$c\nd", "--clearenv"])).toBe(
      "--setenv\u0000K\u0000a b$c\nd\u0000--clearenv\u0000",
    );
    expect(encodeBwrapOptions([])).toBe("");
  });
});

describe("buildWatcherArgs (audit 3a-2 B3)", () => {
  const args = buildWatcherArgs("0a1b2c3d4e5f6071", "impl-1", "9f8e7d6c");

  it("runs a unit of its own beside the box, collected when it ends, with its stdin our pipe", () => {
    expect(watcherUnitName("0a1b2c3d4e5f6071", "impl-1", "9f8e7d6c")).toBe(
      "fck-watch-0a1b2c3d4e5f6071-impl-1-9f8e7d6c.service",
    );
    expect(args.slice(0, 10)).toEqual([
      "systemd-run",
      "--user",
      "--quiet",
      "--pipe",
      "--collect",
      "--unit=fck-watch-0a1b2c3d4e5f6071-impl-1-9f8e7d6c.service",
      "--description=fck-watch-0a1b2c3d4e5f6071-impl-1-9f8e7d6c.service",
      "-p",
      "TasksMax=8",
      "--",
    ]);
    expect(args).not.toContain("--wait");
  });

  it("ends on a byte and kills the box's unit on EOF, again for a while", () => {
    expect(args.slice(10)).toEqual([
      "/bin/sh",
      "-c",
      '[ -n "$$(head -c 1)" ] && exit 0; i=0; while [ $$i -lt 10 ]; do systemctl --user kill --signal=SIGKILL "$$0" 2>/dev/null; sleep 1; i=$$((i+1)); done',
      "fck-box-0a1b2c3d4e5f6071-impl-1.service",
    ]);
  });
});

describe("asWorker", () => {
  it("runs a command as the worker through sudo, on the worker's user bus", () => {
    expect(asWorker("fck-worker", 997, ["systemctl", "--user", "show", "x"])).toEqual([
      "sudo",
      "-n",
      "-u",
      "fck-worker",
      "--",
      "/usr/bin/env",
      "XDG_RUNTIME_DIR=/run/user/997",
      "systemctl",
      "--user",
      "show",
      "x",
    ]);
  });
});

describe("interpretUnit", () => {
  it.each([
    [
      { Result: "success", ExecMainCode: "1", ExecMainStatus: "0" },
      0,
      { code: 0, signal: null, reason: "exited" },
    ],
    [
      { Result: "exit-code", ExecMainCode: "1", ExecMainStatus: "7" },
      7,
      { code: 7, signal: null, reason: "exited" },
    ],
    [
      { Result: "oom-kill", ExecMainCode: "2", ExecMainStatus: "9" },
      1,
      { code: null, signal: "SIGKILL", reason: "oom" },
    ],
    [
      { Result: "timeout", ExecMainCode: "2", ExecMainStatus: "15" },
      1,
      { code: null, signal: "SIGTERM", reason: "timeout" },
    ],
    [
      { Result: "signal", ExecMainCode: "2", ExecMainStatus: "15" },
      1,
      { code: null, signal: "SIGTERM", reason: "exited" },
    ],
    [
      { Result: "core-dump", ExecMainCode: "3", ExecMainStatus: "11" },
      1,
      { code: null, signal: "SIGSEGV", reason: "exited" },
    ],
  ] as const)("reads %j", (props, runExit, expected) => {
    expect(interpretUnit(props, runExit)).toEqual(expected);
  });

  it("falls back to systemd-run's exit code once the unit is gone", () => {
    expect(
      interpretUnit(
        { LoadState: "not-found", Result: "success", ExecMainCode: "0", ExecMainStatus: "0" },
        3,
      ),
    ).toEqual({
      code: 3,
      signal: null,
      reason: "exited",
    });
    expect(interpretUnit({}, 0)).toEqual({ code: 0, signal: null, reason: "exited" });
  });

  it("reports an unknown signal number by number", () => {
    expect(interpretUnit({ Result: "signal", ExecMainCode: "2", ExecMainStatus: "77" }, 1)).toEqual(
      {
        code: null,
        signal: "77",
        reason: "exited",
      },
    );
  });
});

describe("parseShow", () => {
  it("reads key=value lines, keeping '=' inside values", () => {
    expect(parseShow("LoadState=loaded\nResult=exit-code\nX=a=b\n\nnoise\n")).toEqual({
      LoadState: "loaded",
      Result: "exit-code",
      X: "a=b",
    });
  });
});

describe("parseBoxUnits", () => {
  it("keeps only fck-box units, whatever their state", () => {
    const listing = [
      "fck-box-impl-1.service loaded active running /bin/sh -c …",
      "  fck-box-old.service   loaded failed failed  …",
      "other.service loaded active running …",
      "fck-box-Bad.service loaded active running",
      "fck-box-x.scope loaded active running",
      "",
    ].join("\n");
    expect(parseBoxUnits(listing)).toEqual(["fck-box-impl-1.service", "fck-box-old.service"]);
  });
});

describe("interpretUnit details", () => {
  it.each([
    ["1", "SIGHUP"],
    ["2", "SIGINT"],
    ["3", "SIGQUIT"],
    ["4", "SIGILL"],
    ["6", "SIGABRT"],
    ["7", "SIGBUS"],
    ["8", "SIGFPE"],
    ["9", "SIGKILL"],
    ["10", "SIGUSR1"],
    ["11", "SIGSEGV"],
    ["12", "SIGUSR2"],
    ["13", "SIGPIPE"],
    ["14", "SIGALRM"],
    ["15", "SIGTERM"],
    ["24", "SIGXCPU"],
    ["25", "SIGXFSZ"],
    ["31", "SIGSYS"],
  ])("names Linux signal %s as %s", (number, name) => {
    expect(interpretUnit({ ExecMainCode: "2", ExecMainStatus: number }, 1).signal).toBe(name);
  });

  it("ignores the unit's status once it is not found, and when it never ran", () => {
    expect(
      interpretUnit({ LoadState: "not-found", ExecMainCode: "1", ExecMainStatus: "5" }, 3).code,
    ).toBe(3);
    expect(
      interpretUnit({ LoadState: "loaded", ExecMainCode: "0", ExecMainStatus: "0" }, 3).code,
    ).toBe(3);
  });

  it("reports an empty signal when systemd gives no status", () => {
    expect(interpretUnit({ ExecMainCode: "2" }, 1).signal).toBe("");
  });
});

describe("parseBoxUnits with generations (audit 3a-2 B2)", () => {
  it("keeps a box of any id a spec allows, up to 32 characters, and agrees with boxOfUnit", () => {
    const long = "e".repeat(32);
    const names = [
      `fck-box-a25167a73735aff9-${long}.service`,
      "fck-box-a25167a73735aff9-exec-12345678901234.service",
      `fck-box-a25167a73735aff9-${long}x.service`,
      "fck-box-a25167a73735aff9-Upper.service",
    ];
    const listing = names.map((name) => `${name} loaded active running x`).join("\n");
    expect(parseBoxUnits(listing)).toEqual(names.slice(0, 2));
    expect(names.map((name) => boxOfUnit(name) !== undefined)).toEqual([true, true, false, false]);
  });
});

describe("parseBoxUnits anchors", () => {
  it("refuses names with anything before or after", () => {
    expect(
      parseBoxUnits(
        "xfck-box-a.service loaded\nfck-box-a.servicex loaded\nfck-box-b.service\tloaded",
      ),
    ).toEqual(["fck-box-b.service"]);
  });
});

describe("signalTargets", () => {
  it("leaves out bwrap, whose death systemd counts as a clean stop", () => {
    expect(
      signalTargets("100\n101\n102\n", (pid) => ({ 100: "bwrap", 101: "bwrap", 102: "node" })[pid]),
    ).toEqual([102]);
  });

  it("skips processes already gone and lines that are not pids", () => {
    expect(signalTargets("7\n\nx\n8\n0\n", (pid) => (pid === 7 ? undefined : "sh"))).toEqual([8]);
  });
});

describe("signalTargets anchors", () => {
  it("takes only whole lines of digits", () => {
    expect(signalTargets("x12\n12x\n13\n", () => "node")).toEqual([13]);
  });
});

describe("boxOfUnit", () => {
  it.each([
    ["fck-box-0a1b2c3d4e5f6071-impl-1.service", { generation: "0a1b2c3d4e5f6071", id: "impl-1" }],
    ["fck-box-ffffffffffffffff-a.service", { generation: "ffffffffffffffff", id: "a" }],
    ["fck-box-impl-1.service", { generation: undefined, id: "impl-1" }],
    ["fck-box-0a1b2c3d-impl.service", { generation: undefined, id: "0a1b2c3d-impl" }],
    // Audit 3a-2 B2: ids are what a spec allows (lower case, at most 32), as parseBoxUnits reads them.
    ["fck-box-0A1B2C3D4E5F6071-impl.service", undefined],
    ["fck-box-0a1b2c3d4e5f6071-.service", { generation: undefined, id: "0a1b2c3d4e5f6071-" }],
    ["xfck-box-0a1b2c3d4e5f6071-a.service", undefined],
    ["fck-box-0a1b2c3d4e5f6071-a.servicex", undefined],
    ["other.service", undefined],
  ])("reads %j as %j", (unit, box) => {
    expect(boxOfUnit(unit)).toEqual(box);
  });
});

describe("buildSystemdRunArgs and systemd's $ expansion", () => {
  it("doubles every $ after --, so ${VAR} and $$ reach the box as written", () => {
    const args = buildSystemdRunArgs({
      generation: "0a1b2c3d4e5f6071",
      id: "impl-1",
      limits: LIMITS,
      filterPath: "/run/fck/x$y/filter.bpf",
      optionsPath: "/run/fck/x$y/options",
      command: ["/bin/sh", "-c", "echo ${HOME} $$ $1", "$PATH"],
    });
    expect(args.slice(-5)).toEqual(["--", "/bin/sh", "-c", "echo $${HOME} $$$$ $$1", "$$PATH"]);
    expect(args).toContain("/run/fck/x$$y/filter.bpf");
    expect(args).toContain("/run/fck/x$$y/options");
  });
});
