import { describe, expect, it } from "vitest";
import { commandTools, imageOf, MAX_IMAGE, VIEW_IMAGE } from "../../src/mcp/browser.ts";

/* The tool that shows an AI an image: what it asks for, and what is an image. */

describe("view_image", () => {
  it("asks for a path, and nothing else", () => {
    const tool = commandTools(true).find(({ name }) => name === VIEW_IMAGE);
    expect(tool?.inputSchema).toEqual({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    });
  });

  it("shows no more than 3 MB, whatever it begins with", () => {
    const png = (size: number) =>
      Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(size - 8)]);
    expect(imageOf(png(MAX_IMAGE))?.mimeType).toBe("image/png");
    expect(imageOf(png(MAX_IMAGE + 1))).toBeUndefined();
  });
});
