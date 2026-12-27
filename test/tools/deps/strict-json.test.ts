import { describe, expect, it } from "vitest";
import { readStrictJson } from "../../../src/tools/deps/strict-json.ts";

/*
 * The one reading of package.json and bun.lock (deps-store.md §12-8): anything two parsers
 * could read differently is refused, so what was judged is what Bun reads.
 */

const value = (text: string, trailingCommas = false) => {
  const read = readStrictJson(text, { trailingCommas });
  return "why" in read ? read.why : read.value;
};

describe("readStrictJson", () => {
  it("reads every kind of value as JSON.parse does", () => {
    const text = ' {"a": [1, -2.5e3, true, false, null, "\\u0041\\n"], "b": {}, "c": []}\n';
    expect(value(text)).toEqual(JSON.parse(text));
    expect(value('"x"')).toBe("x");
    const spaced = '{ "a" : [ 1 , "b" , true ] , "c" : null }';
    expect(value(spaced)).toEqual(JSON.parse(spaced));
  });

  it("reads each form of a number and a string, and no more of either", () => {
    for (const text of ["0", "-0", "10", "-120.050", "1.25", "1e5", "1E+10", "2.5e-12", "0.5"]) {
      expect(value(text), text).toBe(JSON.parse(text));
    }
    for (const text of ['""', '" !#[]~\u00e9\uffff"', String.raw`"\"\\\/\b\f\n\r\t\uAf09"`]) {
      expect(value(text), text).toBe(JSON.parse(text));
    }
    for (const text of [
      "-",
      "1.",
      ".5",
      "1e",
      "1e+",
      "--1",
      "-01",
      "0x1",
      "1_0",
      '"\t"',
      '"\u001f"',
    ]) {
      expect(value(text), text).toMatch(/^not JSON at character/);
    }
    for (const text of [String.raw`"\u12"`, String.raw`"\u12g4"`, String.raw`"\"`, "truex"]) {
      expect(value(text), text).toMatch(/^not JSON at character/);
    }
  });

  it("says where a name or its colon is missing", () => {
    expect(value("{1: 1}")).toBe("not JSON at character 1");
    expect(value('{"a" 1}')).toBe("not JSON at character 5");
    expect(value("{[]: 1}")).toBe("not JSON at character 1");
    expect(value("[nope]")).toBe("not JSON at character 1");
  });

  it("takes a comma before a closing bracket only where asked", () => {
    expect(value('{"a": [1,], }', true)).toEqual({ a: [1] });
    expect(value('{"a": 1,}')).toMatch(/^not JSON at character/);
    expect(value("[1,]")).toMatch(/^not JSON at character/);
    for (const text of ["[,]", "{,}", "[1,,]", '{"a":1,,}']) {
      expect(value(text, true)).toMatch(/^not JSON at character/);
    }
  });

  it("refuses a name given twice, however it is spelled", () => {
    expect(value('{"a": 1, "b": 2, "a": 3}')).toBe('the name "a" is given twice');
    expect(value('{"a": 1, "\\u0061": 3}')).toBe('the name "a" is given twice');
    expect(value('{"x": {"a": 1}, "y": {"a": 1}}')).toEqual({ x: { a: 1 }, y: { a: 1 } });
  });

  it("keeps __proto__ a name like any other", () => {
    const read = value('{"__proto__": {"evil": 1}}') as object;
    expect(Object.keys(read)).toEqual(["__proto__"]);
    expect((read as { evil?: unknown }).evil).toBeUndefined();
  });

  it("refuses comments, a rest after the value, bad strings and numbers, and too deep a nest", () => {
    for (const text of [
      "",
      "// c\n{}",
      "{} x",
      "{} {}",
      '{"a" 1}',
      "{a: 1}",
      "'a'",
      '"a\nb"',
      '"\\x"',
      '"open',
      "01",
      "+1",
      "nul",
      "[1 2]",
      "\ufeff{}",
      "[1",
      '{"a":1',
    ]) {
      expect(value(text, true), text).toMatch(/^not JSON at character \d+$/);
    }
    expect(value(`${"[".repeat(64)}${"]".repeat(64)}`)).toBeInstanceOf(Array);
    const tables = (deep: number) => `${'{"a":'.repeat(deep)}1${"}".repeat(deep)}`;
    expect(value(tables(63))).toEqual(JSON.parse(tables(63)));
    expect(value(tables(64))).toBe("nested more than 64 deep");
    expect(value(`${"[".repeat(65)}${"]".repeat(65)}`)).toBe("nested more than 64 deep");
  });
});
