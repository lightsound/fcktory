import { Flag } from "effect/cli";

/*
 * The flags that say where the machine's CLIs, logins and directories are: `fcktory run` and
 * `fcktory replay` take them, and src/run/machine.ts checks what they chose.
 */

export const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

export const DEFAULT_STATE_DIR = ".fcktory";

export const machineFlags = {
  stateDir: Flag.String("state-dir").pipe(
    Flag.withDescription("Where the database, trees.git, work trees, HOMEs and sockets live"),
    Flag.withDefault(DEFAULT_STATE_DIR),
  ),
  db: optional("db", "The SQLite file (default <state-dir>/factory.db)"),
  workDir: optional("work-dir", "The AI work trees (default <state-dir>/work)"),
  homeDir: optional(
    "home-dir",
    "The throwaway HOMEs (default <state-dir>/homes; Linux /var/lib/fck/box-homes)",
  ),
  brokerDir: optional(
    "broker-dir",
    "The submit sockets (default <state-dir>/broker; short on a Mac)",
  ),
  driver: Flag.Literals("driver", ["auto", "mac", "linux"]).pipe(
    Flag.withDescription("The sandbox driver"),
    Flag.withDefault("auto" as const),
  ),
  claude: optional("claude", "The claude binary as the box sees it"),
  codexDir: optional(
    "codex-dir",
    "codex's install on this machine, bin/codex in it (Linux /opt/fck/vendors/codex)",
  ),
  codexHome: optional(
    "codex-home",
    "The factory's own CODEX_HOME, logged in once (default <state-dir>/codex-home; Linux /var/lib/fck/homes/codex)",
  ),
  agyDir: optional("agy-dir", "The folder of agy 1.6.2 on this machine, agy in it (Mac only)"),
  agyHome: optional(
    "agy-home",
    "The factory's own HOME for agy, logged in once (default <state-dir>/agy-home)",
  ),
  tokenFile: optional(
    "token-file",
    "The claude setup-token file, read by the control plane only (default on a Mac ~/.fcktory-claude/oauth-token, else /var/lib/fck-control/claude-oauth-token)",
  ),
  reserve: Flag.Finite("reserve").pipe(
    Flag.withDescription("The share of each quota window kept back (0 to 1)"),
    Flag.withDefault(0.2),
  ),
  leaseMs: Flag.Int("lease-ms").pipe(
    Flag.withDescription("How long this controller's drive lease lasts unrenewed"),
    Flag.withDefault(30_000),
  ),
};
