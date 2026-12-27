import { describe, expect, it } from "vitest";
import { credentialsIn } from "../../../src/tools/deps/credentials.ts";

/* Which settings of a base commit may not go into the box that fetches (deps-store.md §15). */

const npmrc = (text: string) => credentialsIn(".npmrc", text);
const bunfig = (text: string) => credentialsIn("bunfig.toml", text);

describe("credentialsIn", () => {
  it("finds each one written out in an .npmrc, by its line and name alone", () => {
    for (const [line, name] of [
      ["//registry.npmjs.org/:_authToken=abc", "_authToken"],
      ["  //r.example/x/:_password = YWJj ", "_password"],
      ["_auth=YWJj", "_auth"],
      ["_AUTHTOKEN=abc", "_AUTHTOKEN"],
      ['"//r.example/:_authToken" = "a b"', "_authToken"],
      ["_authToken='abc'", "_authToken"],
      ["; //r.example/:_authToken=abc", "_authToken"],
      ["_authToken=${NPM_TOKEN}abc", "_authToken"],
      ["_authToken=${NPM_TOKEN:-abc}", "_authToken"],
      ["_authToken=$NPM_TOKEN", "_authToken"],
      ["registry=https://me:abc@r.example/", "URL"],
      ["registry=https://me@r.example/", "URL"],
      ["registry=https://${ME}:abc@r.example/", "URL"],
      [String.raw`"//r.example/:_authT\u006fken"=abc`, "_authToken"],
    ] as const) {
      expect(npmrc(`registry=https://r.example/\n${line}\n`), line).toEqual([`line 2: ${name}`]);
    }
    expect(npmrc("_auth=a\r\nx=1\r_password=b")).toEqual(["line 1: _auth", "line 3: _password"]);
  });

  it("finds each one written out in a bunfig.toml, however the table is written", () => {
    for (const [line, name] of [
      ['token = "abc"', "token"],
      ["password='abc'", "password"],
      ['registry = { url = "https://r.example/", token = "abc" }', "token"],
      ['registry = {password="abc",url="https://r.example/"}', "password"],
      ['install.registry.token = "abc"', "token"],
      ['"token" = "abc"', "token"],
      [String.raw`"t\u006fken" = "abc"`, "token"],
      ['token = """abc"""', "token"],
      ['token = """', "token"],
      ['token = "a\\"b"', "token"],
      ['token = "$NPM_TOKEN-abc"', "token"],
      ['a = { token = "$A", b = 1 }, c = { token = "abc" }', "token"],
      ['registry = "https://me:abc@r.example/"', "URL"],
      ['registry = "https://r.example/?token=abc"', "token"],
      [String.raw`"\x74oken" = "abc"`, "token"],
      [String.raw`"\U00000074oken" = "abc"`, "token"],
      // No letter has that number: left as it is, and the line still read.
      [String.raw`a = "\U00110000", token = "abc"`, "token"],
      ["token = '''abc'''", "token"],
      ['token = "$1"', "token"],
      ["token = abc", "token"],
      [String.raw`"\u0074\u006F\U0000006b\x65n" = "abc"`, "token"],
      ['registry = "https://$USER:abc@r.example/"', "URL"],
    ] as const) {
      expect(bunfig(`[install]\n${line}\n`), line).toEqual([`line 2: ${name}`]);
    }
  });

  it("lets alone what only names a variable of the environment, and what is none", () => {
    for (const line of [
      "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
      '//registry.npmjs.org/:_authToken="${NPM_TOKEN}"',
      "_authToken=${NPM_TOKEN?} ; from CI",
      // Several on one line.
      "_authToken=${A}${B}",
      "_authToken=",
      "//r.example/:username=me",
      "registry=https://r.example/@scope/x",
      "registry=https://${USER}:${PASS}@r.example/",
      "my_token=abc",
      "cache=/home/me/token=x",
      "always-auth=true",
    ]) {
      expect(npmrc(line), line).toEqual([]);
    }
    for (const line of [
      'token = "$npm_token"',
      'token = "${NPM_TOKEN}" # from CI',
      '"@me" = { token = "$NPM_TOKEN", url = "https://r.example/" }',
      'token = ""',
      "token = ''",
      "token = '$NPM_TOKEN'",
      'token = "$A$_B2"',
      "a = { token = $A, b = 1 }",
      "a = {token = $A}",
      'a = { token = "$A", b = "x" }',
      // A path (#52, Sol 2 of the fourth audit).
      'dir = "./cache/password=fixture"',
      "[install]\nminimumReleaseAge = 86400\n[install.lockfile]\nsave = true",
    ]) {
      expect(bunfig(line), line).toEqual([]);
    }
  });

  it("finds a secret by its form, whatever it stands in", () => {
    expect(npmrc(`x=1\n# old: ghp_${"a".repeat(36)}`)).toEqual(["line 2: secret"]);
    expect(npmrc(`# npm_${"a".repeat(36)}`)).toEqual(["line 1: secret"]);
    // By its name where it has one, once.
    expect(npmrc(`_authToken=ghp_${"a".repeat(36)}`)).toEqual(["line 1: _authToken"]);
  });
});
