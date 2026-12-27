import { describe, expect, it } from "vitest";
import {
  isPartialName,
  isRecordName,
  parseRecord,
  runningBoxes,
  staleGroups,
} from "../../../src/sandbox/mac/records.ts";

describe("parseRecord", () => {
  it("reads a box record and refuses anything else", () => {
    expect(parseRecord('{"id":"a","pid":12,"started":"Sun Dec 20 08:00:00 2026"}')).toEqual({
      id: "a",
      pid: 12,
      started: "Sun Dec 20 08:00:00 2026",
    });
    for (const bad of [
      "",
      "{",
      "[]",
      '{"id":"a","pid":"12","started":"x"}',
      '{"id":"a","pid":0,"started":"x"}',
      '{"id":"a","pid":1.5,"started":"x"}',
      '{"id":1,"pid":3,"started":"x"}',
      '{"id":"a","pid":3,"started":""}',
    ]) {
      expect(parseRecord(bad)).toBeUndefined();
    }
  });
});

describe("staleGroups", () => {
  const records = [
    { id: "alive", pid: 10, started: "T1" },
    { id: "reused", pid: 11, started: "T2" },
    { id: "gone", pid: 12, started: "T3" },
  ];
  it("kills only groups whose leader is the very process recorded", () => {
    const startOf = (pid: number) => ({ 10: "T1", 11: "other" })[pid as 10 | 11];
    expect(staleGroups(records, startOf)).toEqual([10]);
  });
});

describe("parseRecord bounds", () => {
  it("refuses pid 1 (kill(-1) means every process), accepts pid 2, and treats a non-object as nothing", () => {
    expect(parseRecord('{"id":"a","pid":1,"started":"x"}')).toBeUndefined();
    expect(parseRecord('{"id":"a","pid":2,"started":"x"}')).toEqual({
      id: "a",
      pid: 2,
      started: "x",
    });
    expect(parseRecord("12")).toBeUndefined();
    expect(parseRecord("null")).toBeUndefined();
  });
});

describe("parseRecord: owner and temporary directory", () => {
  it("reads the controller generation and the box's temporary directory", () => {
    expect(
      parseRecord('{"id":"a","pid":12,"started":"x","owner":"0a1b2c3d4e5f6071","tmp":"/t/fck-x"}'),
    ).toEqual({
      id: "a",
      pid: 12,
      started: "x",
      owner: "0a1b2c3d4e5f6071",
      tmp: "/t/fck-x",
    });
    expect(parseRecord('{"id":"a","pid":12,"started":"x","owner":5}')).toBeUndefined();
    expect(parseRecord('{"id":"a","pid":12,"started":"x","tmp":5}')).toBeUndefined();
  });
});

describe("runningBoxes", () => {
  it("names the boxes whose process group is still the one recorded", () => {
    const records = [
      { id: "whole", pid: 10, started: "T1" },
      { id: "leaderless", pid: 11, started: "T2" },
      { id: "reused", pid: 12, started: "T3" },
      { id: "gone", pid: 13, started: "T4" },
    ];
    const startOf = (pid: number) => ({ 10: "T1", 12: "other", 13: "T4" })[pid as 10 | 12 | 13];
    expect(runningBoxes(records, startOf, (pid) => pid !== 13)).toEqual(["whole", "leaderless"]);
  });
});

describe("isRecordName and isPartialName", () => {
  const generation = "0a1b2c3d4e5f6071";
  const longest = `a${"-9".repeat(15)}z`;
  const names = [`${generation}-a.json`, `${generation}-0.json`, `${generation}-${longest}.json`];

  it("know the two names the driver writes, up to the longest box id", () => {
    expect(longest).toHaveLength(32);
    for (const name of names) {
      expect([name, isRecordName(name)]).toEqual([name, true]);
      expect([name, isPartialName(`.${name}.0123456789ab`)]).toEqual([name, true]);
      // Never one for the other.
      expect([name, isPartialName(name)]).toEqual([name, false]);
      expect([name, isRecordName(`.${name}.0123456789ab`)]).toEqual([name, false]);
    }
  });

  it("refuse a record's name that is off by anything, also inside a partial's", () => {
    for (const name of [
      "",
      `${generation.slice(1)}-a.json`,
      `${generation}0-a.json`,
      `${generation.toUpperCase()}-a.json`,
      `g${generation.slice(1)}-a.json`,
      `${generation}a.json`,
      `${generation}-.json`,
      `${generation}--a.json`,
      `${generation}-A.json`,
      `${generation}-a_b.json`,
      `${generation}-a.b.json`,
      `${generation}-${longest}z.json`,
      `${generation}-a`,
      `${generation}-ajson`,
      `${generation}-a.JSON`,
      `x${generation}-a.json`,
      ` ${generation}-a.json`,
      `${generation}-a.json `,
      `${generation}-a.json\n`,
      `${generation}-a.json.backup`,
      `stale-${generation}.json`,
      ".zshrc",
      "key.pem",
      "package-lock.json",
      ".claude.json",
      ".claude.json.backup",
    ]) {
      expect([name, isRecordName(name)]).toEqual([name, false]);
      expect([name, isPartialName(name)]).toEqual([name, false]);
      expect([name, isPartialName(`.${name}.0123456789ab`)]).toEqual([name, false]);
    }
  });

  it("refuse a partial's name that is off by anything around the record's", () => {
    const name = `${generation}-a.json`;
    for (const partial of [
      `${name}.0123456789ab`,
      `..${name}.0123456789ab`,
      `x.${name}.0123456789ab`,
      `.${name}`,
      `.${name}.`,
      `.${name}.0123456789a`,
      `.${name}.0123456789abc`,
      `.${name}.0123456789AB`,
      `.${name}.0123456789ag`,
      `.${name}0123456789ab`,
      `.${name}.0123456789ab `,
      `.${name}.0123456789ab\n`,
      `.${name}.0123456789ab.backup`,
    ]) {
      expect([partial, isPartialName(partial)]).toEqual([partial, false]);
    }
  });
});
