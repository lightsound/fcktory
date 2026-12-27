import { describe, expect, it } from "vitest";
import { bindingAt, MAX_CANDIDATES } from "../../src/ir/cast.ts";
import type { RoleBinding } from "../../src/ir/types.ts";

/*
 * Which binding an execution ran on (docs/design/m4-quota-switch.md §3): the cast says what
 * the candidates are, the log only which of them, and a record that does not fit names none.
 */

const claude: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "sub-a",
  model: "opus",
  authProfile: "subscription",
};
const codex: RoleBinding = {
  vendor: "openai",
  cli: "codex",
  accountId: "key-o",
  model: "gpt",
  authProfile: "api_key",
};
const root: RoleBinding = { ...claude, fallback: codex };
const second = { index: 1, vendor: "openai", model: "gpt" };

describe("bindingAt", () => {
  it("is the role's own binding for a log that names none, and for the first", () => {
    expect(bindingAt(root, undefined)).toBe(root);
    expect(bindingAt(root, { index: 0, vendor: "anthropic", model: "opus" })).toBe(root);
  });

  it("is the fallback itself, with its own account and login, for the second", () => {
    expect(bindingAt(root, second)).toBe(codex);
  });

  it.each([
    ["past the last", { ...second, index: 2 }],
    ["another vendor", { ...second, vendor: "google" }],
    ["another model", { ...second, model: "gpt-2" }],
    ["the first's words on the second", { index: 1, vendor: "anthropic", model: "opus" }],
    ["negative", { ...second, index: -1 }],
    ["negative, in the first's words", { index: -1, vendor: "anthropic", model: "opus" }],
    ["fractional", { ...second, index: 0.5 }],
    ["NaN", { ...second, index: Number.NaN }],
    ["infinite", { ...second, index: Number.POSITIVE_INFINITY }],
    ["huge", { ...second, index: Number.MAX_SAFE_INTEGER }],
    ["text", { ...second, index: "1" }],
    ["no index", { vendor: "openai", model: "gpt" }],
    ["null", null],
    ["not an object", 1],
  ])("is none for a record that does not fit: %s", (_, recorded) => {
    expect(bindingAt(root, recorded)).toBeUndefined();
  });

  it("is none for a role bound to nothing", () => {
    expect(bindingAt(undefined, undefined)).toBeUndefined();
    expect(bindingAt(null, undefined)).toBeUndefined();
    expect(bindingAt("claude", undefined)).toBeUndefined();
    const cut = { ...claude, fallback: null };
    expect(bindingAt(cut, second)).toBeUndefined();
    expect(bindingAt(cut, { ...second, index: 3 })).toBeUndefined();
  });

  it("stops in a ring of fallbacks and in a deep chain", () => {
    const ring: { fallback?: unknown } & RoleBinding = { ...claude };
    ring.fallback = ring as RoleBinding;
    const at = (index: number) => ({ index, vendor: "anthropic", model: "opus" });
    expect(bindingAt(ring, at(1))).toBe(ring);
    expect(bindingAt(ring, at(MAX_CANDIDATES))).toBeUndefined();
    let deep: RoleBinding = claude;
    for (let i = 0; i < 50_000; i += 1) deep = { ...claude, fallback: deep };
    expect(bindingAt(deep, at(MAX_CANDIDATES - 1))).toMatchObject(claude);
    expect(bindingAt(deep, at(MAX_CANDIDATES))).toBeUndefined();
  });
});
