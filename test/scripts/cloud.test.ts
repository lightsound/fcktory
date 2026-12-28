import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { homeLockFile } from "../../src/run/live.ts";

/** The scripts of the cloud machine (docs/design/cloud-vm.md), on commands that stand in. */

const ROOT = join(import.meta.dirname, "../..");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-cloud-"));
  mkdirSync(join(dir, "bin"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const stand = (name: string, script: string) => {
  const file = join(dir, "bin", name);
  writeFileSync(file, `#!/bin/bash\n${script}\n`);
  chmodSync(file, 0o755);
};
const env = (more: Record<string, string> = {}) => ({
  HOME: dir,
  PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
  ...more,
});

describe("the idle watch", () => {
  const VM = join(ROOT, "scripts/cloud/vm");
  const vm = (
    script: string,
    args: ReadonlyArray<string> = [],
    more: Record<string, string> = {},
  ) =>
    spawnSync("/bin/bash", [join(VM, script), ...args], {
      env: env({ FCK_IDLE_DIR: dir, FCK_IDLE_MINUTES: "3", ...more }),
      encoding: "utf8",
      timeout: 20_000,
    });
  const minute = (more: Record<string, string> = {}) => vm("idle.sh", [], more);
  const off = () => existsSync(join(dir, "off"));
  /** Work that holds the machine on until `end` is called. */
  const working = async () => {
    const child = spawn("/bin/bash", [join(VM, "busy.sh"), "/bin/sh", "-c", "echo on; cat"], {
      env: env({ FCK_IDLE_DIR: dir }),
    });
    await once(child.stdout, "data");
    return async () => {
      child.stdin.end();
      await once(child, "close");
    };
  };
  beforeEach(() => {
    symlinkSync(join(ROOT, "test/support/cloud/flock"), join(dir, "bin/flock"));
    writeFileSync(join(dir, "busy"), "");
    stand("ss", '[ -z "${SS_FAILS:-}" ] || exit 1; printf "%s" "${PEER:-}"');
    stand("systemctl", `case "$*" in *poweroff*) touch ${join(dir, "off")} ;; esac`);
  });

  it("turns the machine off after so many idle minutes in a row, not before", () => {
    minute();
    minute();
    expect(off()).toBe(false);
    minute();
    expect(off()).toBe(true);
  });

  it.each([
    ["somebody is connected", { PEER: "ESTAB 0 0 10.77.0.2:22 35.235.240.1:4000" }],
    ["the connections cannot be listed", { SS_FAILS: "1" }],
  ] as ReadonlyArray<[string, Record<string, string>]>)(
    "counts from the start when %s",
    (_, busy) => {
      minute();
      minute();
      minute(busy);
      minute();
      minute();
      expect(off()).toBe(false);
      minute();
      expect(off()).toBe(true);
    },
  );

  it("counts from the start when work is going on", async () => {
    minute();
    minute();
    const end = await working();
    minute();
    await end();
    minute();
    minute();
    expect(off()).toBe(false);
    minute();
    expect(off()).toBe(true);
  });

  // Audit 1: Sol 1, Neon B6. Work that comes between the look and the power.
  const lateWork = (code: string) =>
    stand(
      "systemctl",
      `/bin/bash ${join(VM, "busy.sh")} touch ${join(dir, "accepted")} & wait $!; echo $? > ${join(dir, "late")}; ${code}`,
    );
  const late = () => ({
    accepted: existsSync(join(dir, "accepted")),
    code: readFileSync(join(dir, "late"), "utf8").trim(),
  });

  it("takes no more work once it turns the machine off", () => {
    lateWork(`touch ${join(dir, "off")}`);
    minute();
    minute();
    minute();
    expect(late()).toEqual({ accepted: false, code: "75" });
    // Nor after the watch itself has ended, while the machine goes down.
    expect(vm("busy.sh", ["true"]).status).toBe(75);
  });

  it("takes work again when the machine could not be turned off", () => {
    lateWork("exit 1");
    minute();
    minute();
    minute();
    expect(vm("busy.sh", ["true"]).status).toBe(0);
  });

  // Audit 2: Sol B1. `closed` without a shutdown under way.
  it.each([
    ["was asked for and did not come", "exit 0", ["idle.sh", "idle.sh", "idle.sh"]],
    ["was asked for by hand and did not come", "exit 0", ["close.sh"]],
    ["never was asked for: who closed it died", "kill -9 $PPID", ["close.sh"]],
  ])("takes work again when the power %s", (_, poweroff, scripts) => {
    const systemctl = (state: string, jobs = "") =>
      stand(
        "systemctl",
        `case "$*" in *poweroff*) ${poweroff} ;;
is-system-running) echo ${state} ;; list-jobs*) echo "${jobs}" ;; esac`,
      );
    systemctl("stopping");
    for (const script of scripts) vm(script);
    // Still on its way down, whatever else: nothing is taken.
    minute();
    expect(vm("busy.sh", ["true"]).status).toBe(75);
    systemctl("running", "12 poweroff.target start waiting");
    minute();
    expect(vm("busy.sh", ["true"]).status).toBe(75);
    // It cannot be told: nothing is taken either.
    stand("systemctl", "exit 1");
    minute();
    expect(vm("busy.sh", ["true"]).status).toBe(75);
    systemctl("running");
    minute({ PEER: "ESTAB 0 0 10.77.0.2:22 35.235.240.1:4000" });
    expect(vm("busy.sh", ["true"]).status).toBe(0);
  });

  it("is told to close: not while work is going on, unless it is told so twice", async () => {
    const end = await working();
    // Its own: what else can go wrong is not work.
    expect(vm("close.sh").status).toBe(3);
    expect(off()).toBe(false);
    expect(vm("busy.sh", ["true"]).status).toBe(0);
    expect(vm("close.sh", ["--running"]).status).toBe(0);
    expect(off()).toBe(true);
    expect(vm("busy.sh", ["true"]).status).toBe(75);
    await end();
  });
});

describe("what goes to the machine", () => {
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
      env: env({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }),
    }).trim();
  const receive = (sha: string, bundle: string) =>
    spawnSync("/bin/bash", [join(ROOT, "scripts/cloud/vm/receive.sh"), sha], {
      env: env({ FCK_CODE_DIR: join(dir, "code") }),
      input: readFileSync(bundle),
      encoding: "utf8",
      timeout: 30_000,
    });
  let repo: string;
  const version = (n: number) => {
    writeFileSync(join(repo, "n"), String(n));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", String(n));
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const bundle = join(dir, `${n}.bundle`);
    git(repo, "bundle", "create", "-q", bundle, "HEAD", "origin/main");
    return { sha: git(repo, "rev-parse", "HEAD"), bundle };
  };
  beforeEach(() => {
    symlinkSync(join(ROOT, "test/support/cloud/flock"), join(dir, "bin/flock"));
    stand("pnpm", '[ -z "${PNPM_FAILS:-}" ]');
    repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
  });

  // Audit 1: Sol 2.
  it("keeps the newest three versions and those that a plan names", () => {
    const sent = [1, 2, 3, 4, 5].map((n) => {
      const v = version(n);
      const run = receive(v.sha, v.bundle);
      expect(run.stderr).toBe("");
      if (n === 1) {
        mkdirSync(join(dir, "code/uses"), { recursive: true });
        writeFileSync(join(dir, "code/uses/plan-a"), `${v.sha}\n`);
      }
      const t = new Date(2026, 0, n);
      utimesSync(join(dir, "code", v.sha), t, t);
      return v.sha;
    });
    expect(sent.map((sha) => existsSync(join(dir, "code", sha)))).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
    expect(readlinkSync(join(dir, "code/current"))).toBe(sent[4]);
  });

  const pin = (plan: string, sha: string) =>
    spawnSync("/bin/bash", [join(ROOT, "scripts/cloud/vm/pin.sh"), plan, sha], {
      env: env({ FCK_CODE_DIR: join(dir, "code") }),
      encoding: "utf8",
      timeout: 30_000,
    });

  // Audit 2: Sol B2. A plan that pins a version while another one is being received.
  it("never removes a version that was pinned, whenever that was", async () => {
    const old = [1, 2, 3].map((n) => {
      const v = version(n);
      receive(v.sha, v.bundle);
      const t = new Date(2026, 0, n);
      utimesSync(join(dir, "code", v.sha), t, t);
      return v.sha;
    });
    // Between the look at what is in use and the removal.
    stand(
      "grep",
      `if [ ! -e ${dir}/tried ] && [[ "$*" == *-qxF* ]]; then touch ${dir}/tried
FCK_CODE_DIR=${dir}/code /bin/bash ${join(ROOT, "scripts/cloud/vm/pin.sh")} plan-a ${old[0]} >/dev/null 2>&1 8>&- &
echo $! > ${dir}/pinning; sleep 1; fi
exec /usr/bin/grep "$@"`,
    );
    const four = version(4);
    expect(receive(four.sha, four.bundle).status).toBe(0);
    await expect
      .poll(
        () =>
          existsSync(join(dir, "tried")) &&
          spawnSync("kill", ["-0", readFileSync(join(dir, "pinning"), "utf8").trim()]).status,
      )
      .toBe(1);
    // Either it was pinned and is there, or the plan was told that it is gone.
    expect(existsSync(join(dir, "code/uses/plan-a"))).toBe(existsSync(join(dir, "code", old[0]!)));
  });

  it("pins only a version that is there, once for a plan", () => {
    const one = version(1);
    receive(one.sha, one.bundle);
    const two = version(2);
    expect(pin("plan-a", two.sha).status).not.toBe(0);
    expect(existsSync(join(dir, "code/uses/plan-a"))).toBe(false);
    expect(pin("../x", one.sha).status).not.toBe(0);
    expect(pin("plan-a", "current")).toMatchObject({ status: 0, stdout: `${one.sha}\n` });
    receive(two.sha, two.bundle);
    // Asked again, a plan goes on with the version it has.
    expect(pin("plan-a", "current").stdout).toBe(`${one.sha}\n`);
    expect(pin("plan-b", "current").stdout).toBe(`${two.sha}\n`);
  });

  it("removes nothing when what is in use cannot be read", () => {
    const sent = [1, 2, 3, 4].map((n) => {
      if (n === 4) mkdirSync(join(dir, "code/uses/not-a-file"), { recursive: true });
      const v = version(n);
      receive(v.sha, v.bundle);
      return v.sha;
    });
    expect(sent.map((sha) => existsSync(join(dir, "code", sha)))).toEqual([true, true, true, true]);
  });

  it("leaves the version in use and no scraps when one cannot be made ready", () => {
    const one = version(1);
    receive(one.sha, one.bundle);
    stand("pnpm", "exit 1");
    const two = version(2);
    expect(receive(two.sha, two.bundle).status).not.toBe(0);
    expect(readlinkSync(join(dir, "code/current"))).toBe(one.sha);
    expect(readdirSync(join(dir, "code")).toSorted()).toEqual(
      [".lock", "current", one.sha].toSorted(),
    );
  });

  // Audit 1: Sol 7.
  it("prepares the machine from what is committed, not from the work tree", () => {
    for (const at of ["scripts/lima", "scripts/cloud/vm"])
      mkdirSync(join(repo, at), { recursive: true });
    copyFileSync(
      join(ROOT, "scripts/cloud/fcktory-cloud.sh"),
      join(repo, "scripts/cloud/fcktory-cloud.sh"),
    );
    writeFileSync(join(repo, "scripts/lima/a.sh"), "committed");
    writeFileSync(join(repo, "scripts/cloud/vm/b.sh"), "committed");
    version(1);
    writeFileSync(join(repo, "scripts/lima/a.sh"), "changed");
    writeFileSync(join(repo, "scripts/lima/.env"), "SECRET");
    stand("gcloud", 'case "$*" in *describe*) echo 42 ;; *) printf "RUNNING\t42\n" ;; esac');
    stand("ssh", `case "$*" in *"tar "*) cat > ${join(dir, "sent.tar")} ;; esac`);
    execFileSync("/bin/bash", [join(repo, "scripts/cloud/fcktory-cloud.sh"), "setup"], {
      env: env({ FCK_CLOUD_PROJECT: "p" }),
    });
    const tar = (...args: ReadonlyArray<string>) =>
      execFileSync("tar", [...args, "-f", join(dir, "sent.tar")], { encoding: "utf8" });
    expect(tar("-t")).not.toContain(".env");
    expect(
      execFileSync("tar", ["-xOf", join(dir, "sent.tar"), "scripts/lima/a.sh"], {
        encoding: "utf8",
      }),
    ).toBe("committed");
  });

  it("makes an image only of a machine where nobody logged in and no code went", () => {
    const blank = () =>
      spawnSync("/bin/bash", [join(ROOT, "scripts/cloud/vm/blank.sh")], {
        env: env({ FCK_ROOT: join(dir, "root") }),
        encoding: "utf8",
      });
    for (const at of [
      "var/lib/fck-control",
      "var/lib/fck/homes/codex",
      "srv/fck/work",
      "home/fck-admin",
    ])
      mkdirSync(join(dir, "root", at), { recursive: true });
    expect(blank()).toMatchObject({ status: 0, stderr: "" });
    for (const at of [
      "var/lib/fck-control/claude-oauth-token",
      "var/lib/fck/homes/codex/auth.json",
      "srv/fck/fcktory",
      "home/fck-admin/.claude.json",
    ]) {
      const file = join(dir, "root", at);
      writeFileSync(file, "VALUE");
      const { status, stderr } = blank();
      expect(status).toBe(1);
      expect(stderr).toContain(at);
      expect(stderr).not.toContain("VALUE");
      rmSync(file);
    }
  });
});

describe("claude's login on the machine", () => {
  const TOKEN = `sk-ant-oat01-${"aB3_-".repeat(19)}`;
  const login = (code: string) => {
    const run = spawnSync(
      "python3",
      [
        "-I",
        join(ROOT, "scripts/lima/claude-login.py"),
        join(dir, "bin/claude"),
        join(dir, "token"),
      ],
      { env: env(), input: `${code}\n`, encoding: "utf8", timeout: 30_000 },
    );
    return { said: run.stdout, all: run.stdout + run.stderr };
  };
  beforeEach(() => {
    stand(
      "claude",
      `printf '\\033[2JOpen:\\r\\n\\033[36mhttps://claude.com/cai/oauth/authorize?code=true&state=s1\\033[39m\\r\\nPaste code > '
read -r code
[ "$code" != wait#s1 ] || { echo "OAuth error: That code wasn't accepted."; exec sleep 60; }
[ "$code" = good#s1 ] || { echo "Invalid code $code sk-ant-oat01-short"; exit 1; }
printf '\\r\\nYour token:\\r\\n\\033[33m${TOKEN}\\033[39m\\r\\nStore it.\\r\\n'`,
    );
  });

  it("keeps the token for its owner alone, and says no more than its length", () => {
    const { said, all } = login("good#s1");
    expect(said).toBe(
      `URL https://claude.com/cai/oauth/authorize?code=true&state=s1\nSAVED ${TOKEN.length}\n`,
    );
    expect(all).not.toContain("sk-ant-");
    expect(readFileSync(join(dir, "token"), "utf8")).toBe(TOKEN);
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["claude ends", "bad#s1"],
    ["claude waits for another try", "wait#s1"],
    ["it is only a part of one", "wait"],
  ])("leaves the token that was there when the code is refused and %s", (_, code) => {
    writeFileSync(join(dir, "token"), "old");
    const { said, all } = login(code);
    expect(said).toContain("\nFAILED ");
    expect(all).not.toContain(code);
    expect(all).not.toContain("sk-ant-oat");
    expect(readFileSync(join(dir, "token"), "utf8")).toBe("old");
  });
});

// Audit 1: Sol 8 (codex's HOME). The lock is the one of src/sandbox/ai/home.ts `holdHome`.
describe("codex's login on the machine", () => {
  const home = () => join(dir, "home");
  const lock = () => join(dir, "locks", basename(homeLockFile("linux", home())));
  const login = async (again = "once") => {
    const args = [join(dir, "bin/codex"), home(), join(dir, "locks"), again];
    // Its stdin stays open for as long as it runs, as it does over SSH.
    const child = spawn("python3", ["-I", join(ROOT, "scripts/lima/codex-login.py"), ...args], {
      env: env(),
    });
    let said = "";
    child.stdout.on("data", (chunk) => (said += String(chunk)));
    await once(child, "close");
    return said;
  };
  beforeEach(() => {
    mkdirSync(home());
    mkdirSync(join(dir, "locks"));
    stand("timeout", 'shift; exec "$@"');
    stand("systemctl", `cat ${join(dir, "units")}`);
    stand(
      "codex",
      `if [ "$2" = status ]; then [ -e "$HOME/auth.json" ] && echo "Logged in using ChatGPT"; exit; fi
printf 'Open \\033[94mhttps://auth.openai.com/codex/device\\033[0m\\nand enter \\033[94mAB12-CD34E\\033[0m\\n'
[ ! -e "$HOME/refuse" ] || { echo "Error: SECRET"; exit 1; }
echo VALUE > "$HOME/auth.json"`,
    );
  });
  const TOLD = "URL https://auth.openai.com/codex/device\nCODE AB12-CD34E\n";

  it("logs in once, in a HOME marked as the factory's", async () => {
    expect(await login()).toBe(`${TOLD}SAVED\n`);
    expect(existsSync(join(home(), ".fcktory-codex-home"))).toBe(true);
    expect(existsSync(lock())).toBe(true);
    expect(await login()).toBe("ALREADY\n");
    expect(await login("again")).toBe(`${TOLD}SAVED\n`);
  });

  it("says that it failed, and not what codex said", async () => {
    writeFileSync(join(home(), "refuse"), "");
    expect(await login()).toBe(`${TOLD}FAILED it was not approved\n`);
  });

  // Audit 2: Sol, Neon. The old login is still there, and good, when a new one is not approved.
  it("does not take the old login for a new one", async () => {
    await login();
    writeFileSync(join(home(), "refuse"), "");
    expect(await login("again")).toBe(`${TOLD}FAILED it was not approved\n`);
  });

  it("does not even ask whether it is logged in while a run has the HOME", async () => {
    await login();
    const run = new DatabaseSync(lock());
    run.exec("BEGIN EXCLUSIVE");
    expect(await login()).toBe("FAILED codex is working\n");
    run.close();
  });

  it("leaves the HOME alone while a run has it", async () => {
    const run = new DatabaseSync(lock());
    run.exec("BEGIN EXCLUSIVE");
    expect(await login()).toBe("FAILED codex is working\n");
    run.close();
    expect(readdirSync(home())).toEqual([]);
  });

  it.each([
    ["its last box is alive", "fck-box-0123456789abcdef-plan-1.service loaded active running x\n"],
    ["the boxes cannot be listed", undefined],
  ])("leaves the HOME alone while %s", async (_, units) => {
    writeFileSync(`${lock()}.box`, "plan-1");
    if (units !== undefined) writeFileSync(join(dir, "units"), units);
    expect(await login()).toBe("FAILED codex is working\n");
    expect(readdirSync(home())).toEqual([]);
    writeFileSync(
      join(dir, "units"),
      "fck-box-0123456789abcdef-plan-2.service loaded active running x\n",
    );
    expect(await login()).toBe(`${TOLD}SAVED\n`);
  });
});

describe("up and down", () => {
  const run = (
    args: ReadonlyArray<string>,
    states: ReadonlyArray<string>,
    more: Record<string, string> = {},
  ) => {
    writeFileSync(join(dir, "states"), `${states.join("\n")}\n`);
    stand(
      "gcloud",
      `[ -z "\${NO_LIST:-}" ] || exit 1
case "$*" in
  *"instances list"*) s=$(head -1 ${dir}/states); [ -z "$s" ] || printf '%s\\t42\\n' "$s"
    [ "$(wc -l < ${dir}/states)" -le 1 ] || { tail -n +2 ${dir}/states > ${dir}/s; mv ${dir}/s ${dir}/states; } ;;
  *"instances describe"*) echo 42 ;;
  *) echo "$3" >> ${dir}/asked ;;
esac`,
    );
    stand(
      "ssh",
      // A machine that is off answers only once it was asked to start.
      `[ -z "\${STARTS:-}" ] || [ -e ${dir}/asked ] || exit 255
case "$*" in *close.sh*|*busy*) echo close >> ${dir}/asked; exit "\${WORK:-0}" ;;
*closed*) exit "\${CLOSED:-0}" ;; esac`,
    );
    stand("sleep", "exec /bin/sleep 0.05");
    const ended = spawnSync("/bin/bash", [join(ROOT, "scripts/cloud/fcktory-cloud.sh"), ...args], {
      env: env({ FCK_CLOUD_PROJECT: "p", FCK_CLOUD_WAIT: "15", ...more }),
      encoding: "utf8",
      timeout: 25_000,
    });
    const asked = join(dir, "asked");
    return {
      code: ended.status,
      asked: existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : [],
    };
  };

  it.each([
    ["is stopped", ["TERMINATED", "RUNNING"], ["start"]],
    ["is suspended", ["SUSPENDED", "RUNNING"], ["resume"]],
    ["runs already", ["RUNNING"], []],
    ["is still stopping", ["STOPPING", "STOPPING", "TERMINATED", "RUNNING"], ["start"]],
  ] as ReadonlyArray<[string, ReadonlyArray<string>, ReadonlyArray<string>]>)(
    "starts one that %s as it has to be",
    (_, states, asked) => {
      const starts = asked.length > 0 ? { STARTS: "1" } : undefined;
      expect(run(["up"], states, starts)).toEqual({ code: 0, asked });
    },
  );

  // Audit 2: Sol B1.
  it("is not up while the machine takes no work", () => {
    expect(run(["up"], ["RUNNING"], { CLOSED: "1", FCK_CLOUD_WAIT: "2" }).code).toBe(1);
  });

  it("does not make a machine that is not there", () => {
    expect(run(["up"], [""])).toEqual({ code: 1, asked: [] });
  });

  // Audit 1: Neon B6.
  it.each([
    ["runs", ["RUNNING", "STOPPING", "TERMINATED"], ["close"]],
    ["is on its way up", ["PROVISIONING", "STAGING", "RUNNING", "TERMINATED"], ["close"]],
    ["is on its way down", ["STOPPING", "TERMINATED"], []],
    ["is off", ["TERMINATED"], []],
  ] as ReadonlyArray<[string, ReadonlyArray<string>, ReadonlyArray<string>]>)(
    "stops one that %s, and ends when it is off",
    (_, states, asked) => {
      expect(run(["down"], states)).toEqual({ code: 0, asked });
    },
  );

  it("stops none with work going on", () => {
    expect(run(["down"], ["RUNNING"], { WORK: "3" })).toEqual({ code: 3, asked: ["close"] });
  });

  it("says so when the machine could not turn itself off", () => {
    expect(run(["down"], ["RUNNING"], { WORK: "1" })).toEqual({ code: 1, asked: ["close"] });
  });

  it("does not say that it stopped one that stays on", () => {
    expect(run(["down"], ["RUNNING"], { FCK_CLOUD_WAIT: "2" })).toEqual({
      code: 1,
      asked: ["close"],
    });
  });

  it("does not take a list that cannot be had for a machine that is not there", () => {
    expect(run(["down"], ["RUNNING"], { NO_LIST: "1" })).toEqual({ code: 1, asked: [] });
  });

  it.each([["on", "a command", "and more"], ["delete"]])(
    "refuses %s when it is not clear what is meant",
    (...args) => {
      expect(run(args, ["TERMINATED"])).toEqual({ code: 1, asked: [] });
    },
  );
});
