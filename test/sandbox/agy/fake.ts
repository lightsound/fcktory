import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What agy answers of itself; each question is noted in `<dir>/calls`, with the HOME it saw. */
export interface AgyAnswers {
  readonly version?: string;
  readonly statusCode?: number;
}

/**
 * A stand-in for the agy install at `dir`: it answers the control plane's two questions and
 * hands `acp` to `script` (a Node script), if one is given.
 */
export const fakeAgy = (
  dir: string,
  answers: AgyAnswers = {},
  acp?: { readonly node: string; readonly script: string },
) => {
  mkdirSync(dir, { recursive: true });
  if (acp !== undefined) writeFileSync(join(dir, "fake.cjs"), acp.script);
  writeFileSync(
    join(dir, "agy"),
    `#!/bin/sh
case "$1" in
  --version) echo '${answers.version ?? "1.6.2"}'; echo "version $(cd "$HOME" && find . -type f | sort | tr '\\n' ' ')" >> '${dir}/calls';;
  login) echo "$2 \${GEMINI_API_KEY-none}" >> '${dir}/calls'; exit ${answers.statusCode ?? 0};;
  acp) ${acp === undefined ? "exit 9" : `exec '${acp.node}' '${dir}/fake.cjs' "$@"`};;
esac
`,
  );
  chmodSync(join(dir, "agy"), 0o755);
};
