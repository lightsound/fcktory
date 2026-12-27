import { describe, expect, it } from "vitest";
import { Result, Schema } from "effect";
import * as Wire from "../../src/schema/event.ts";
import { schemaCases } from "./cases.ts";

describe("wire schemas", () => {
  it.each(schemaCases.map((c) => [`${c.codec}: ${c.name}`, c] as const))("%s", (_, c) => {
    const decoded = Schema.decodeUnknownResult(Wire[c.codec] as Schema.Codec<unknown>)(c.value);
    expect(Result.isSuccess(decoded)).toBe(c.valid);
    if (Result.isSuccess(decoded)) expect(decoded.success).toEqual(c.value);
  });

  it("formats deterministic 26-char Crockford Base32 ULIDs from (ts, gseq) and rejects out-of-range inputs", () => {
    expect(Wire.formatUlid(0, 1)).toBe("00000000000000000000000001");
    expect(Wire.formatUlid(1234, 35)).toBe("000000016J0000000000000013");
    expect(Wire.formatUlid(1_766_000_000_000, 1025)).toBe("01KCPWTZ000000000000000101");
    expect(Wire.formatUlid(0xffff_ffff_ffff, 1)).toBe("7ZZZZZZZZZ0000000000000001");
    expect(() => Wire.formatUlid(-1, 1)).toThrow("48-bit");
    expect(() => Wire.formatUlid(0xffff_ffff_ffff + 1, 1)).toThrow("48-bit");
    expect(() => Wire.formatUlid(1.5, 1)).toThrow("48-bit");
    expect(() => Wire.formatUlid(0, 0)).toThrow("gseq");
    expect(() => Wire.formatUlid(0, -1)).toThrow("gseq");
    expect(() => Wire.formatUlid(0, Number.MAX_SAFE_INTEGER + 1)).toThrow("gseq");
  });

  it("encodes an ephemeral event without seq or id", () => {
    const encoded = Schema.encodeSync(Wire.EphemeralEvent)({
      runId: "r",
      type: "message.delta",
      ts: 1,
      scope: [],
      data: "tok",
    });
    expect(Object.keys(encoded)).not.toContain("seq");
    expect(Object.keys(encoded)).not.toContain("id");
  });
});
