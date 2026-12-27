import { describe, expect, it } from "vitest";
import { readAcpLine, startAcp } from "../../../src/sandbox/acp/stream.ts";
import { AGY_ALLOW_HOSTS, agentFile, agyPolicy } from "../../../src/sandbox/agy/policy.ts";

const CAPABILITY = `fck_cap_${"c".repeat(43)}`;

describe("Part B: agy policy, agentFile, and ACP stream webSearch", () => {
  it("adds search_web to agentFile and harmless only when webSearch: true, including empty workspace", () => {
    expect(agentFile({ files: "/work", filesWritable: false })).toContain("tools: [read_file]");
    expect(agentFile({ files: "/work", filesWritable: false, webSearch: true })).toContain(
      "tools: [read_file, search_web]",
    );
    expect(agentFile({ files: undefined, webSearch: true })).toContain("tools: [search_web]");
    expect(agentFile({ files: undefined })).toContain("tools: []");

    const off = agyPolicy({ submits: ["submit_done"], files: "/work", filesWritable: false });
    const on = agyPolicy({
      submits: ["submit_done"],
      files: "/work",
      filesWritable: false,
      webSearch: true,
    });
    const onNoFiles = agyPolicy({ submits: ["submit_done"], webSearch: true });
    expect(off.harmless).not.toContainEqual(["search_web", "search"]);
    expect(on.harmless).toContainEqual(["search_web", "search"]);
    expect(onNoFiles.harmless).toContainEqual(["search_web", "search"]);
    expect(AGY_ALLOW_HOSTS).toEqual([
      "daily-cloudcode-pa.googleapis.com",
      "aicode.googleapis.com",
      "oauth2.googleapis.com",
    ]);
  });

  it("allows real agy search_web tool_call with webSearch: true, observes redacted query, and blocks read_url_content and wrong kinds", () => {
    const realSearchCall = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "ws-1",
          status: "completed",
          name: "search_web",
          args: { domain: "nodejs.org", query: `node 26 ${CAPABILITY} release` },
          kind: "search",
        },
      },
    };
    const runWith = (webSearch: boolean, files?: string) => ({
      policy: agyPolicy({ submits: ["submit_done"], files, webSearch }),
      promptId: 9,
      modes: ["default"],
      knownSecrets: [CAPABILITY],
    });

    // Off: violated
    const off = readAcpLine(startAcp(), JSON.stringify(realSearchCall), runWith(false, "/work"));
    expect(off.state.calls.violated).toBe(true);

    // On (even without files): allowed and observes query with redaction
    const on = readAcpLine(startAcp(), JSON.stringify(realSearchCall), runWith(true, undefined));
    expect(on.state.calls.violated).toBe(false);
    expect(on.observations).toEqual([
      { _tag: "activity", toolKind: "search", gist80: "search_web: node 26 … release" },
    ]);
    expect(JSON.stringify(on.observations)).not.toContain("fck_cap_");

    // Words are kept of a search alone, and a call without any is still one
    const { update } = realSearchCall.params;
    const gistsOf = (change: object) =>
      readAcpLine(
        startAcp(),
        JSON.stringify({
          ...realSearchCall,
          params: { sessionId: "s", update: { ...update, ...change } },
        }),
        runWith(true, "/work"),
      ).observations;
    expect(gistsOf({ args: undefined })).toEqual([
      { _tag: "activity", toolKind: "search", gist80: "search_web" },
    ]);
    expect(gistsOf({ name: "list_resources", kind: "other" })).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "list_resources" },
    ]);

    // Blocked even when webSearch: true: read_url_content and search_web with wrong kind
    for (const bad of [
      { name: "read_url_content", kind: "fetch" },
      { name: "read_url_content", kind: "search" },
      { name: "search_web", kind: "fetch" },
      { name: "search_web", kind: "execute" },
      { name: "search_web", kind: "other" },
      { name: "search_web", kind: "read" },
      { name: "search_web" },
    ]) {
      const line = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bad-1",
            status: "completed",
            ...bad,
          },
        },
      });
      const res = readAcpLine(startAcp(), line, runWith(true, "/work"));
      expect(res.state.calls.violated, JSON.stringify(bad)).toBe(true);
    }
  });
});
