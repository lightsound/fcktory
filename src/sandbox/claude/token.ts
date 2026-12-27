import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { SandboxError } from "../types.ts";
import { parseOauthToken } from "./home.ts";

/** Where the control plane keeps the `claude setup-token` token (fck-control, 0600). */
export const CLAUDE_TOKEN_FILE = "/var/lib/fck-control/claude-oauth-token";

/** Where it is unless said; on a Mac, where scripts/mac/claude-token.sh puts it. */
export const defaultTokenFile = (platform: "linux" | "mac", home: string): string =>
  platform === "mac" ? join(home, ".fcktory-claude", "oauth-token") : CLAUDE_TOKEN_FILE;

/**
 * The long-lived token, read by the control plane only (never from a path a box
 * can see): a small regular file of its own, mode 0600 (or stricter), not
 * through a symlink, in the token's form.
 */
export const readClaudeToken = (
  path: string = CLAUDE_TOKEN_FILE,
): Effect.Effect<string, SandboxError> =>
  Effect.try({
    try: () => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 4096) throw new Error("not a small regular file");
        // Audit 3a-2 H1: this process's own file, which no group or other may read.
        if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
          throw new Error("not this user's file of mode 0600");
        }
        const parsed = parseOauthToken(readFileSync(fd, "utf8"));
        if (!parsed.ok) throw new Error(parsed.problem);
        return parsed.token;
      } finally {
        closeSync(fd);
      }
    },
    catch: (cause) =>
      new SandboxError({
        kind: "LaunchFailed",
        // The cause never holds the token: parse and stat errors only name what is wrong.
        message: `claude token ${path}: ${cause instanceof Error ? cause.message : "unreadable"}`,
      }),
  });
