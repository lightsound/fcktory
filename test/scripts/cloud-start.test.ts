import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** When Google Cloud does not start a machine (docs/design/cloud-vm.md §3-9), on stand-ins. */

const ROOT = join(import.meta.dirname, "../..");
let dir: string;
const at = (name: string) => join(dir, name);
const set = (name: string, text = "") => writeFileSync(at(name), text);
const lines = (name: string) =>
  existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n") : [];
const stand = (name: string, script: string) => {
  set(`bin/${name}`, `#!/bin/bash\n${script}\n`);
  chmodSync(at(`bin/${name}`), 0o755);
};

// As gcloud said it on 2026-12-27.
const quota = (name: string, limit: string) =>
  `ERROR: (gcloud.compute.instances.start)  - Quota '${name}' exceeded.  Limit: ${limit} globally.
\tmetric name = compute.googleapis.com/${name.toLowerCase()}
\tlimit = ${limit}
Try your request in another zone, or view documentation on how to increase quotas: https://cloud.google.com/compute/quotas.`;
const CPUS = quota("CPUS_ALL_REGIONS", "32.0");
const STOCK = `ERROR: (gcloud.compute.instances.start) The zone 'projects/p/zones/us-west1-b' does not have enough resources available to fulfill the request.  '(resource type:compute)'.
code: ZONE_RESOURCE_POOL_EXHAUSTED`;
const LOGIN = `ERROR: (gcloud.compute.instances.list) There was a problem refreshing your current auth tokens: Reauthentication failed.
Please run:

  $ gcloud auth login`;

/*
 * `machines`: "<name> <status>" of every machine there is. `refusals`: how many more times nothing is
 * started, and `refusal` what is said then. `stops`: when Google stops it, `lasts` seconds after its
 * start. `closing`: what close.sh ends with when it does not turn it off.
 */
const env = (more: Record<string, string> = {}) => ({
  HOME: dir,
  PATH: `${at("bin")}:/usr/bin:/bin`,
  FCK_CLOUD_PROJECT: "p",
  FCK_CLOUD_WAIT: "10",
  ...more,
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-start-"));
  mkdirSync(at("bin"));
  set("machines", "fcktory-cloud TERMINATED\n");
  stand("sleep", `echo "$1" >> ${at("slept")}; exec /bin/sleep 0.02`);
  stand(
    "gcloud",
    `cd ${dir}
state() { grep -v "^$1 " machines > m; [ -z "$2" ] || echo "$1 $2" >> m; mv m machines; }
case "$*" in
  *"instances list"*)
    [ ! -e no-list ] || { cat no-list >&2; exit 1; }
    case "$*" in
      *--filter=name~*) sed -n 's/^fcktory-cloud \\(.*\\)/\\1\t42/p' machines ;;
      *) [ ! -e no-others ] || exit 1; tr ' ' '\\t' < machines ;;
    esac ;;
  *"instances describe"*) [ ! -e no-stops ] || exit 1; printf '%s\\t%s\\n' "$(cat stops)" "$(cat lasts)" ;;
  *"instances start"*)
    echo start >> asked
    [ ! -e stubborn ] || trap '' TERM
    [ ! -e slow ] || { /bin/sleep "$(cat slow)" & wait $!; /bin/sleep 0.1; touch late; }
    [ ! -e by-another ] || state fcktory-cloud RUNNING
    n=$(cat refusals 2>/dev/null || echo 0)
    [ "$n" = 0 ] || { echo $((n - 1)) > refusals; cat refusal >&2; exit 1; }
    state fcktory-cloud RUNNING ;;
esac`,
  );
  stand(
    "ssh",
    `cd ${dir}; grep -q '^fcktory-cloud RUNNING' machines || exit 255
case "$*" in
  *close.sh*) echo close >> asked; [ ! -e closing ] || { echo "so it says" >&2; exit "$(cat closing)"; }
    echo "fcktory-cloud TERMINATED" > machines ;;
  *python3*) echo login >> asked ;;
esac`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const refused = (text: string, times = 1_000_000) => {
  set("refusal", `${text}\n`);
  set("refusals", String(times));
};
const run = (script: string, args: ReadonlyArray<string>, more: Record<string, string> = {}) => {
  const ended = spawnSync("/bin/bash", [join(ROOT, script), ...args], {
    env: env(more),
    encoding: "utf8",
    timeout: 30_000,
  });
  return { code: ended.status, said: ended.stdout, err: ended.stderr, all: ended.output.join("") };
};
const cloud = (args: ReadonlyArray<string>, more: Record<string, string> = {}) =>
  run("scripts/cloud/fcktory-cloud.sh", args, more);
const starts = () => lines("asked").filter((what) => what === "start").length;

describe("the cloud machine, when another one has all the processors", () => {
  it("waits for it, says so in the owner's words, and starts by itself", () => {
    set(
      "machines",
      "fcktory-cloud TERMINATED\nfck-mutation RUNNING\nother STAGING\noff TERMINATED\n",
    );
    refused(CPUS, 3);
    const up = cloud(["up"]);
    expect(up).toMatchObject({ code: 0, err: "" });
    expect(starts()).toBe(4);
    expect(lines("slept").filter((s) => s === "60")).toHaveLength(3);
    expect(up.said).toContain("CPU の上限");
    expect(up.said).toContain("動いているほかの機械: 検査用の機械 fck-mutation・other）");
    expect(up.said).toContain("最長 60 分");
    expect(up.said).toContain("Ctrl-C");
    expect(up.said).not.toContain("Quota");
    // Once, not each minute.
    expect(up.said.match(/fck-mutation/g)).toHaveLength(1);
  });

  it("gives up in the end, and says who has them", () => {
    set("machines", "fcktory-cloud TERMINATED\nfck-mutation RUNNING\n");
    refused(CPUS);
    const up = cloud(["up"], { FCK_QUOTA_WAIT: "5" });
    expect(up.code).toBe(1);
    expect(starts()).toBeGreaterThan(1);
    expect(up.err).toContain("fck-mutation");
    expect(up.err).toContain("空きませんでした");
  });

  it.each([
    ["it cannot be told", true, "取得できませんでした"],
    ["nobody seems to have them", false, "なし"],
  ] as ReadonlyArray<[string, boolean, string]>)("waits also when %s", (_, untold, words) => {
    if (untold) set("no-others");
    refused(CPUS, 2);
    const up = cloud(["up"]);
    expect(up.code).toBe(0);
    expect(up.said).toContain(`動いているほかの機械: ${words}`);
  });

  // Audit 1: Sol B2.
  it("asks no more once the time is over, as when the Mac slept", () => {
    refused(CPUS, 1);
    stand("sleep", "exec /bin/sleep 1.1");
    const up = cloud(["up"], { FCK_QUOTA_WAIT: "1" });
    expect(up.code).toBe(1);
    expect(starts()).toBe(1);
    expect(up.err).toContain("空きませんでした");
  });

  it("goes on when somebody else started it meanwhile", () => {
    refused(CPUS);
    set("by-another");
    expect(cloud(["up"])).toMatchObject({ code: 0, all: "" });
    expect(starts()).toBe(1);
  });

  it.each([
    ["a login that ended", LOGIN, "gcloud のログインが切れています"],
    ["no machine to be had", STOCK, "空きの機械がありません"],
    ["another quota", quota("N4D_CPUS", "8.0"), "N4D_CPUS"],
    ["something unknown", " - Something else is wrong", "Something else"],
  ])("does not wait when there is also %s", (_, more, words) => {
    refused(`${CPUS}\n${more}`);
    const up = cloud(["up"]);
    expect(up.code).toBe(1);
    expect(starts()).toBe(1);
    expect(up.err).toContain(words);
  });

  // Audit 1: Sol B1.
  it.each([
    ["SIGINT", ""],
    ["SIGTERM", ""],
    // bash 5.2 drops an INT that comes while it waits for a $(...) whose output has ended: seen on
    // 2026-12-28, 6 times in 900. Here the machine's number is read by a cat that takes its time to end.
    ["SIGINT", ", also when it comes as a command of the wait ends"],
  ] as const)(
    "is asked for no more after %s, and says that it may start all the same%s",
    async (signal, gap) => {
      set("slow", "2");
      if (gap !== "") {
        stand(
          "cat",
          `/bin/cat "$@" || exit
case "$1" in *fcktory-cloud.id) [ ! -e ${at("asked")} ] || { exec >&-; trap '' INT; /bin/sleep 0.4; } ;; esac`,
        );
      }
      const child = spawn("/bin/bash", [join(ROOT, "scripts/cloud/fcktory-cloud.sh"), "up"], {
        env: env(),
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let said = "";
      child.stdout.on("data", (chunk) => (said += String(chunk)));
      const ended = new Promise((resolve) => child.on("close", resolve));
      await expect.poll(starts, { timeout: 10_000 }).toBe(1);
      if (gap !== "") await new Promise((resolve) => setTimeout(resolve, 150));
      process.kill(-child.pid!, signal);
      expect(await ended).toBe(signal === "SIGINT" ? 130 : 143);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(existsSync(at("late"))).toBe(false);
      expect(said).toContain("機械は起動することがあります");
      expect(said).toContain("約 10 分で自動で止まります");
      expect(lines("asked")).toEqual(["start"]);
    },
  );

  it.each([
    ["", "3"],
    ["stubborn", "9"],
  ])(
    "leaves nothing behind that starts it later when it does not answer in time (%s)",
    async (stubborn, seconds) => {
      set("slow", seconds);
      if (stubborn !== "") set(stubborn);
      const up = cloud(["up"], { FCK_CLOUD_START_WAIT: "1" });
      expect(up.code).toBe(1);
      expect(up.err).toContain("does not answer");
      expect(up.said).toContain("機械は起動することがあります");
      expect(up.said).toContain("約 10 分で自動で止まります");
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect(existsSync(at("late"))).toBe(false);
      expect(lines("asked")).toEqual(["start"]);
    },
    30_000,
  );

  it("can be left with Ctrl-C", async () => {
    set("machines", "fcktory-cloud TERMINATED\nfck-mutation RUNNING\n");
    refused(CPUS);
    stand("sleep", '[ "$1" != 60 ] || exec /bin/sleep 20; exec /bin/sleep 0.02');
    const child = spawn("/bin/bash", [join(ROOT, "scripts/cloud/login.sh")], {
      env: env(),
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const ended = new Promise((resolve) => child.on("close", resolve));
    let said = "";
    for await (const chunk of child.stdout) {
      said += String(chunk);
      if (said.includes("Ctrl-C")) break;
    }
    const began = Date.now();
    process.kill(-child.pid!, "SIGINT");
    await ended;
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(starts()).toBe(1);
  });
});

describe("the cloud machine, when it does not start for another reason", () => {
  it.each([
    ["another quota", quota("N4D_CPUS", "8.0"), ["N4D_CPUS", "上限 8"]],
    ["no machine to be had", STOCK, ["空きの機械がありません", "us-west1-b"]],
    ["a quota said in another way", "ERROR: - Quota 'DISKS' exceeded for p.", ["DISKS"]],
    ["what it does not know, as Google says it", "ERROR: something else", ["something else"]],
  ] as ReadonlyArray<[string, string, ReadonlyArray<string>]>)(
    "tells of %s, and does not wait",
    (_, text, words) => {
      // Somebody who has processors is not to blame for this.
      set("machines", "fcktory-cloud TERMINATED\nfck-mutation RUNNING\n");
      refused(text);
      const up = cloud(["up"]);
      expect(up.code).toBe(1);
      expect(starts()).toBe(1);
      for (const word of words) expect(up.err).toContain(word);
      expect(up.all).not.toContain("fck-mutation");
    },
  );

  it("lets nothing that Google says move the cursor", () => {
    refused("ERROR: one\u001b[2Jtwo\u009bthree\nfour");
    const { err } = cloud(["up"]);
    expect(err).toContain("one[2Jtwothree\nfour");
  });

  it.each([["no-list"], ["refusal"]])("says that gcloud is logged out (%s)", (where) => {
    if (where === "no-list") set("no-list", LOGIN);
    else refused(LOGIN);
    const up = cloud(["up"]);
    expect(up.code).toBe(1);
    expect(up.err).toContain("gcloud のログインが切れています");
    expect(starts()).toBeLessThan(2);
  });
});

describe("the login of the cloud machine", () => {
  it("is not tried on a machine that did not start, and says why once", () => {
    refused(STOCK);
    const login = run("scripts/cloud/login.sh", []);
    expect(login.code).not.toBe(0);
    expect(starts()).toBe(1);
    expect(login.all.match(/空きの機械がありません/g)).toHaveLength(1);
    expect(lines("asked")).not.toContain("login");
  });

  it("keeps the machine on as work does", () => {
    set("machines", "fcktory-cloud RUNNING\n");
    stand("ssh", `case "$*" in *python3*) echo "$*" >> ${at("logins")} ;; esac`);
    run("scripts/cloud/login.sh", ["--no-check"]);
    expect(lines("logins")).toHaveLength(2);
    for (const line of lines("logins")) expect(line).toMatch(/fck-control -H fck-busy .*python3/);
  });
});

describe("a machine that is stopped after twelve hours", () => {
  const HOUR = 3_600;
  /** As Google writes it: when the machine is stopped. */
  const left = (seconds: number, lasts = 12 * HOUR) => {
    set("stops", new Date(Date.now() + seconds * 1_000).toISOString().replace("Z", "548Z"));
    set("lasts", String(lasts));
  };
  const fresh = (more: Record<string, string> = {}) => cloud(["up", "--fresh"], more);
  beforeEach(() => set("machines", "fcktory-cloud RUNNING\n"));

  it("is started anew before work begins when less than a third is left", () => {
    left(4 * HOUR - 5);
    const up = fresh();
    expect(up).toMatchObject({ code: 0, err: "" });
    expect(lines("asked")).toEqual(["close", "start"]);
    expect(up.said).toContain("あと 3 時間 59 分");
    expect(up.said).toContain("起こし直");
  });

  it.each([
    ["more is left", 4 * HOUR + 60, 12 * HOUR, ["up", "--fresh"]],
    // Audit 1: Sol B3. What this Mac is told now is not what the machine was made with.
    ["it was made for less", 3 * HOUR, 6 * HOUR, ["up", "--fresh"]],
    ["nobody asks for it", HOUR, 12 * HOUR, ["up"]],
  ] as ReadonlyArray<[string, number, number, ReadonlyArray<string>]>)(
    "goes on as it is when %s",
    (_, seconds, lasts, args) => {
      left(seconds, lasts);
      expect(cloud(args, { FCK_CLOUD_HOURS: "24" })).toMatchObject({ code: 0, all: "" });
      expect(lines("asked")).toEqual([]);
    },
  );

  it("is not started twice when it was off", () => {
    set("machines", "fcktory-cloud TERMINATED\n");
    left(-HOUR);
    expect(fresh()).toMatchObject({ code: 0, all: "" });
    expect(lines("asked")).toEqual(["start"]);
  });

  it.each([
    ["Google does not say", () => set("no-stops")],
    ["there is none", () => [set("stops"), set("lasts")]],
    ["it is over already", () => left(-60)],
    ["it cannot be read", () => [left(HOUR), set("stops", "soon")]],
  ] as ReadonlyArray<[string, () => unknown]>)("goes on, and names no time, when %s", (_, make) => {
    make();
    const up = fresh();
    expect(up).toMatchObject({ code: 0, err: "" });
    expect(lines("asked")).toEqual([]);
    expect(up.said).toContain("止まる予定の時刻");
    expect(up.said).not.toMatch(/あと \d/);
  });

  it("reads a time of another zone", () => {
    const there = new Date(Date.now() + (2 * HOUR + 30 - 8 * HOUR) * 1_000);
    set("stops", there.toISOString().replace("Z", "-08:00"));
    set("lasts", String(12 * HOUR));
    expect(fresh().said).toContain("あと 2 時間 0 分");
  });

  it("goes on with other work, and says how long it still has", () => {
    left(HOUR + 40 * 60 + 30);
    set("closing", "3");
    const up = fresh();
    expect(up).toMatchObject({ code: 0, err: "" });
    expect(lines("asked")).toEqual(["close"]);
    expect(up.said).toContain("ほかの仕事の途中");
    expect(up.said).toContain("あと 1 時間 40 分");
  });

  // Audit 1: Sol B4.
  it.each([["1"], ["127"]])("does not take a stop that failed (%s) for other work", (code) => {
    left(HOUR);
    set("closing", code);
    const up = fresh();
    expect(up.code).toBe(1);
    expect(up.err).toContain("so it says");
    expect(up.err).toContain(`終了コード ${code}`);
    expect(up.all).not.toContain("ほかの仕事の途中");
  });
});
