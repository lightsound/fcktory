/**
 * The throwaway HOME of a `claude -p` box (audit 8c, docs/design/m2-sandbox.md §9).
 * The login is a long-lived token from `claude setup-token`, handed to the box
 * only as `CLAUDE_CODE_OAUTH_TOKEN` (the guardrail: fcktory never reads the
 * CLI's own credential files). The HOME holds no credentials and nothing is
 * written back from it; everything a run leaves there goes with it.
 */

/** The settings every box gets, owned by the control plane: no hooks, plugins or MCP servers. */
export const CLAUDE_SETTINGS = { env: { DISABLE_AUTOUPDATER: "1" } } as const;

/** The files of a fresh box HOME, relative to it; the caller writes each one 0600. */
export const homeSeed = (): ReadonlyArray<{ readonly path: string; readonly content: string }> => [
  { path: ".claude.json", content: JSON.stringify({ hasCompletedOnboarding: true }) },
  { path: ".claude/settings.json", content: JSON.stringify(CLAUDE_SETTINGS) },
];

/** `sk-ant-` and url-safe characters, nothing else (a browser code with `#` is not one). */
const TOKEN = /^sk-ant-[A-Za-z0-9_-]{20,500}$/;

/** The token in the control plane's token file, whitespace around it removed. */
export const parseOauthToken = (
  text: string,
):
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly problem: string } => {
  const token = text.trim();
  return TOKEN.test(token)
    ? { ok: true, token }
    : { ok: false, problem: "not a claude setup-token token" };
};
