import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * The cloud machine as folders on this one: the real scripts/cloud/vm/ and the real fcktory, behind
 * stand-ins for sudo, systemd, flock and the way there (scripts/cloud/fcktory-cloud.sh).
 */

const ROOT = join(import.meta.dirname, "../../..");
export const VERSION = "a".repeat(40);

interface Ended {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

export const cloudWorld = () => {
  // Short: a Mac's sockets do not take a long path.
  const dir = realpathSync(mkdtempSync("/tmp/fckc-"));
  const at = (...parts: ReadonlyArray<string>) => join(dir, ...parts);
  for (const made of [
    "bin",
    "run",
    "keep",
    "code/uses",
    "units",
    "m/home",
    "m/cloud",
    "mac",
    "t",
    "opt",
  ])
    mkdirSync(at(made), { recursive: true, mode: 0o700 });
  // On Linux the boxes are another user's, who has to get to their work trees in there.
  for (const passed of [dir, at("m"), at("m/home")]) chmodSync(passed, 0o711);
  writeFileSync(at("run/busy"), "");
  symlinkSync(ROOT, at("code", VERSION));
  symlinkSync(VERSION, at("code/current"));
  if (!existsSync("/usr/bin/flock"))
    symlinkSync(join(ROOT, "test/support/cloud/flock"), at("bin/flock"));
  const stand = (name: string, script: string) => {
    writeFileSync(at("bin", name), `#!/bin/bash\n${script}\n`);
    chmodSync(at("bin", name), 0o755);
  };
  const path = `${at("bin")}:${dirname(process.execPath)}:/usr/bin:/bin`;
  // What names a place of the machine names the one here.
  const here = `here() { case $1 in
    /opt/fck/node/bin/node) echo '${process.execPath}' ;;
    /usr/local/bin/fck-busy) echo '${join(ROOT, "scripts/cloud/vm/busy.sh")}' ;;
    PATH=*) echo 'PATH=${path}' ;;
    *) printf '%s\\n' "$1" ;;
  esac; }
  words=(); for word in "$@"; do words+=("$(here "$word")"); done`;
  // On Linux fcktory itself asks for the user of the boxes: that is no stand-in's to answer.
  stand(
    "sudo",
    `[ "$3" = fck-control ] || exec /usr/bin/sudo "$@"\n${here}\nexec "\${words[@]:4}"`,
  );
  stand(
    "systemctl",
    `[ ! -e ${at("systemctl-fails")} ] || exit 1
     if [ "$1" = stop ]; then
       echo "$2" >> ${at("stopped")}
       [ ! -e ${at("stop-fails")} ] || exit 1
       [ ! -e ${at("stop-blinds")} ] || touch ${at("systemctl-fails")}
       cd ${at("units")}; for unit in \${2%.service}; do kill -TERM -- "-$(cat "$unit")"; sleep 2; kill -KILL -- "-$(cat "$unit")"; rm -f "$unit"; done 2>/dev/null
       exit 0
     fi
     case "$*" in *--state=*) ;; *) cat ${at("failed-units")} 2>/dev/null ;; esac
     for word; do case $word in *.service) cd ${at("units")}; ls -d \${word%.service} 2>/dev/null ;; esac; done; exit 0`,
  );
  stand(
    "systemd-run",
    `${here}
    [ ! -e ${at("systemd-fails")} ] || exit 1
    vars=(); set -- "\${words[@]}"
    while :; do case $1 in
      --unit=*) unit=\${1#*=} ;;
      --setenv=*) vars+=("$(here "\${1#*=}")") ;;
      --property=StandardOutput=append:*) out=\${1#*append:} ;;
      --*) ;;
      *) break ;;
    esac; shift; done
    echo "$unit" >> ${at("started")}
    touch ${at("units")}/$unit
    set -m # a group of its own, as a service has
    (env FCK_IDLE_DIR=${at("run")} "\${vars[@]}" "$@" >> "$out" 2>&1; rm ${at("units")}/$unit) </dev/null >/dev/null 2>&1 &
    echo $! >> ${at("groups")}
    [ ! -e ${at("units")}/$unit ] || echo $! > ${at("units")}/$unit`,
  );
  // \`lose\` holds how many answers are lost once the machine has done what it was asked.
  stand(
    "tool",
    `echo "$*" >> ${at("asked")}
    case $1 in
      up) [ ! -e ${at("hold-up")} ] || { trap 'sleep 0.3; echo "まだ起動することがあります"; exit 130' INT TERM; touch ${at("up-held")}; while :; do sleep 0.1; done; }
        rm -f ${at("run/closed")}; cat ${at("up-says")} 2>/dev/null; [ ! -e ${at("no-up")} ] || { echo "no machine" >&2; exit 1; } ;;
      on)
        [ ! -e ${at("closes")} ] || { rm ${at("closes")}; touch ${at("run/closed")}; }
        read -r -a words <<< "\${2#sudo /opt/fck-cloud/accept.sh }"
        TZ=UTC PATH=${path} FCK_IDLE_DIR=${at("run")} FCK_KEEP_DIR=${at("keep")} FCK_CODE_DIR=${at("code")} \\
          FCK_PLANS_DIR=${at("m/cloud")} FCK_HOME_DIR=${at("m/home")} \\
          FCK_CANCEL_WAIT=$(cat ${at("patience")} 2>/dev/null || echo 45) \\
          /bin/bash ${join(ROOT, "scripts/cloud/vm/accept.sh")} "\${words[@]}" > ${at("said")}.$$ || exit
        lose=$(cat ${at("lose")} 2>/dev/null || echo 0)
        [ "\${words[0]}" != "$(cat ${at("lose-verb")} 2>/dev/null)" ] || exit 255
        [ "$lose" = 0 ] || { echo $((lose - 1)) > ${at("lose")}; echo "connection lost" >&2; exit 255; }
        # \`tree\` stands for the one that a run by an AI would have ended with.
        if [ "\${words[0]}" != bundle ] && [ -e ${at("tree")} ]; then
          sed "s/\\"treeSha\\":\\"[0-9a-f]*/\\"treeSha\\":\\"$(cat ${at("tree")})/" ${at("said")}.$$
        else
          cat ${at("said")}.$$
        fi ;;
      status) echo "fcktory-cloud: $(cat ${at("power")})"; echo " 02:16:08 up 8 min, load average: 0.00"; exit 255 ;;
      delete)
        echo $$ >> ${at("groups")}
        touch ${at("deleting")}
        # Not for ever: nobody lets go of it when the test itself was stopped.
        for ((i = 0; i < 900; i++)); do [ -e ${at("hold-delete")} ] || break; sleep 0.1; done
        [ ! -e ${at("hold-delete")} ] || exit 1
        [ ! -e ${at("delete-fails")} ] || { echo "no answer" >&2; exit 1; }
        touch ${at("deleted")} ;;
    esac`,
  );
  /** The process groups that were begun: each may outlive what began it. */
  const groups: Array<number> = [];
  const stop = (name: NodeJS.Signals): boolean =>
    [...groups, ...lines("groups").map(Number)].filter((group) => {
      try {
        process.kill(-group, name);
        return true;
      } catch {
        return false; // it is over
      }
    }).length > 0;
  const atExit = () => stop("SIGKILL");
  process.on("exit", atExit);
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-C", at("repo"), "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();
  mkdirSync(at("repo"));
  git("init", "-q", "-b", "main");
  writeFileSync(at("repo/a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "one");
  writeFileSync(at("repo/a.txt"), "two\n");
  mkdirSync(at("repo/sub"));
  writeFileSync(at("repo/sub/b.txt"), "sub\n");
  git("add", ".");
  git("commit", "-qm", "two");
  const request = (more: object = {}) => {
    writeFileSync(
      at("request.json"),
      JSON.stringify({ request: "検査だけ動かす", flow: "checks", ...more }),
    );
    return at("request.json");
  };
  /** The Mac's fcktory, as the owner runs it. */
  const cloud = (...args: ReadonlyArray<string>) => atTerminal(args).ended;
  /** The same as the foreground of a terminal: `signal` goes to all that runs in it. */
  const atTerminal = (args: ReadonlyArray<string>, { deaf = false } = {}) => {
    let pid = 0;
    const ended = new Promise<Ended>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [join(ROOT, "bin/fcktory.ts"), "do", "cloud", ...args],
        {
          detached: true,
          cwd: at("repo"),
          env: {
            PATH: path,
            // Not where the machine is, whose clock is UTC.
            TZ: "Asia/Tokyo",
            // A run says there which store it drives, and refuses while another world's goes on.
            ...(process.platform === "darwin" ? { TMPDIR: at("t") } : {}),
            FCKTORY_BUNS: at("opt"),
            HOME: at("mac"),
            FCKTORY_HOME: at("mac/home"),
            FCKTORY_CLOUD_TOOL: at("bin/tool"),
          },
        },
      );
      let [out, err] = ["", ""];
      // Nobody reads what it says.
      if (deaf) child.stdout.destroy();
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out, err }));
      pid = child.pid!;
      groups.push(pid);
    });
    return { ended, signal: (name: NodeJS.Signals) => process.kill(-pid, name) };
  };
  /** The settings the repository has on the Mac, with these tests. */
  const tests = async (list: ReadonlyArray<unknown>, more: object = {}) => {
    const { Effect } = await import("effect");
    const { resolveDoPaths } = await import("../../../src/do/home.ts");
    const { repoSettingsPath } = await Effect.runPromise(
      resolveDoPaths({ repoDir: at("repo"), env: { FCKTORY_HOME: at("mac/home") } }),
    );
    mkdirSync(dirname(repoSettingsPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      repoSettingsPath,
      JSON.stringify({ visibility: "private", tests: list, ...more }),
    );
  };
  const lines = (file: string) =>
    existsSync(at(file)) ? readFileSync(at(file), "utf8").trimEnd().split("\n") : [];
  return {
    at,
    git,
    request,
    cloud,
    atTerminal,
    tests,
    lines,
    set: (file: string, text = "") => writeFileSync(at(file), text),
    unset: (file: string) => rmSync(at(file), { force: true }),
    /** One word of accept.sh, without the Mac's fcktory. */
    accept: (...args: ReadonlyArray<string>) =>
      JSON.parse(
        execFileSync(at("bin/tool"), ["on", `sudo /opt/fck-cloud/accept.sh ${args.join(" ")}`], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            FCKTORY_BUNS: at("opt"),
            ...(process.platform === "darwin" ? { TMPDIR: at("t") } : {}),
          },
        }),
      ) as Record<string, unknown>,
    remove: async () => {
      for (let i = 0; i < 50 && stop("SIGTERM"); i += 1) await sleep(100);
      stop("SIGKILL");
      process.off("exit", atExit);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
};
