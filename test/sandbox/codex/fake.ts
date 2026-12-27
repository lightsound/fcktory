import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What `codex login status` and `--version` answer; each call is noted in `<dir>/calls`. */
export interface FakeAnswers {
  readonly version?: string;
  readonly status?: string;
  readonly statusCode?: number;
  /** `login status` never ends (its pid goes to `<dir>/pid`). */
  readonly hang?: boolean;
}

/**
 * A stand-in for the codex install at `dir`: `bin/codex` answers the control plane's two
 * questions and hands `exec` to `script` (a Node script), if one is given.
 */
export const fakeInstall = (
  dir: string,
  answers: FakeAnswers = {},
  exec?: { readonly node: string; readonly script: string; readonly box: string },
) => {
  mkdirSync(join(dir, "bin"), { recursive: true });
  if (exec !== undefined) writeFileSync(join(dir, "bin", "fake.cjs"), exec.script);
  const status = answers.status ?? "Logged in using ChatGPT";
  writeFileSync(
    join(dir, "bin", "codex"),
    `#!/bin/sh
case "$1" in
  --version) ls -A "$CODEX_HOME" > '${dir}/version-saw'; echo '${answers.version ?? "codex-cli 0.179.0"}'; echo version >> '${dir}/calls';;
  login)
    echo "$2 $(ls -A "$CODEX_HOME" | tr '\\n' ' ')" >> '${dir}/calls'
    ${answers.hang === true ? `echo $$ > '${dir}/pid'; exec /bin/sleep 600` : ""}
    echo '${status}' >&2; exit ${answers.statusCode ?? 0};;
  exec) ${exec === undefined ? "exit 9" : `exec '${exec.node}' '${exec.box}/bin/fake.cjs' "$@"`};;
esac
`,
  );
  chmodSync(join(dir, "bin", "codex"), 0o755);
};
