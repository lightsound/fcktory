import type { RoleBinding } from "./types.ts";

/*
 * The candidates of a role: its binding, then the fallback of each in turn
 * (docs/design/m4-quota-switch.md §3). The recorded cast alone says what they are; an event
 * only points at one. Pure.
 */

/** Past these a chain is not followed: a ring, or one deeper than four vendors ever need. */
export const MAX_CANDIDATES = 16;

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/**
 * The binding an execution ran on: the role's `root` when its node.started names none (a log
 * from before M4-3a), else the candidate `recorded` points at. None when it points at no
 * candidate, or names another vendor or model than that one has: who asks refuses then.
 */
export const bindingAt = (root: unknown, recorded: unknown): RoleBinding | undefined => {
  let at = root;
  if (recorded !== undefined) {
    if (!isObject(recorded)) return undefined;
    const { index, vendor, model } = recorded;
    if (!Number.isInteger(index)) return undefined;
    const steps = index as number;
    if (steps < 0 || steps >= MAX_CANDIDATES) return undefined;
    for (let i = 0; i < steps && isObject(at); i += 1) at = at.fallback;
    if (!isObject(at) || at.vendor !== vendor || at.model !== model) return undefined;
  }
  return isObject(at) ? (at as unknown as RoleBinding) : undefined;
};
