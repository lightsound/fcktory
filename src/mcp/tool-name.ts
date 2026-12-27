/*
 * The tools an AI submits by, one for each port of its step. A port comes from the run's
 * manuscript, and its name goes into a CLI's flags, its config and the prompt as it is.
 */

export const SUBMIT_PREFIX = "submit_";

/** What every CLI takes for an MCP tool's name, and nothing that could be read as more. */
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

/** The tool that submits to `port`. */
const submitTool = (port: string): string => `${SUBMIT_PREFIX}${port}`;

/** The submit tools of a step with these `ports`. */
export const submitTools = (ports: Readonly<Record<string, unknown>>): ReadonlyArray<string> =>
  Object.keys(ports).map(submitTool);

/** Whether a tool can be named after `port`. */
export const isToolPort = (port: string): boolean => TOOL_NAME.test(submitTool(port));

/** Why a box is not to be given these MCP tools, if it is not. */
export const mcpToolsProblem = (tools: ReadonlyArray<string>): string | undefined =>
  tools.length > 0 &&
  new Set(tools).size === tools.length &&
  tools.every((tool) => TOOL_NAME.test(tool))
    ? undefined
    : "mcpTools must be distinct, non-empty tool names";
