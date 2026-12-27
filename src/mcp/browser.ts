import { RUN_COMMAND_TOOL } from "./run-command.ts";

/*
 * The tools of an AI that may also look at an app in a browser (docs/design/do-command.md, stage 6
 * ③): run_command, told of the browser in its box, and one that shows an image a command made.
 */

export const VIEW_IMAGE = "view_image";

const VIEW_IMAGE_TOOL = {
  name: VIEW_IMAGE,
  description:
    "Shows you a PNG or JPEG file that a command made (a screenshot), at most 3 MB. path is absolute, or relative to the top of the work tree.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
} as const;

const BROWSING_COMMAND_TOOL = {
  ...RUN_COMMAND_TOOL,
  description: `Runs one shell command line (/bin/sh -c) at the top of the work tree and gives back its exit code and its output, the end of it where it is long. Every call is a new shell, but all calls of this step share one sandbox, without network, login or git repository. What a call leaves in the background lives until the step ends. Start an app so: \`npm run dev > "$HOME/app.log" 2>&1 &\`. It must listen on localhost, on one of the ports in $FCK_PORTS (the first is also $PORT; tell the app where it does not read PORT). Until it is up its page is refused, so wait for it: \`curl -s --retry 60 --retry-delay 1 --retry-connrefused -o /dev/null "http://localhost:$PORT/"\` (still refused: see its log). Then see it work in the headless browser: \`playwright-cli open "http://localhost:$PORT/"\`, then \`playwright-cli snapshot\` (the page as text, with a ref for each element), \`playwright-cli click e3\`, \`playwright-cli fill e5 "text"\`, \`playwright-cli console\` (its messages and errors), \`playwright-cli screenshot --filename="$HOME/shot.png"\` (then ${VIEW_IMAGE}). Nothing beyond that app can be reached: what needs another server does not work here. Keep logs and screenshots in $HOME, not in the work tree. Where the factory could install the repository's packages they are in node_modules, as this step began: a change to package.json does not change them. A command is stopped after timeoutSeconds (default 120, at most 600).`,
} as const;

/** The tools of an AI that may run commands, and may look at an app in a browser or not. */
export const commandTools = (browses: boolean) =>
  browses ? [BROWSING_COMMAND_TOOL, VIEW_IMAGE_TOOL] : [RUN_COMMAND_TOOL];
export const commandToolNames = (browses: boolean): ReadonlyArray<string> =>
  commandTools(browses).map(({ name }) => name);

export interface Image {
  readonly mimeType: "image/png" | "image/jpeg";
  readonly data: Buffer;
}

export const MAX_IMAGE = 3 << 20;

/** What a box says is an image, if it is one: by its first bytes, never by its name. */
export const imageOf = (data: Buffer): Image | undefined =>
  data.length > MAX_IMAGE
    ? undefined
    : data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      ? { mimeType: "image/png", data }
      : data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))
        ? { mimeType: "image/jpeg", data }
        : undefined;
