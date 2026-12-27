/** JSON with all that is unseen, and each backtick, written as an escape: the same JSON still. */
export const visible = (json: string): string =>
  json.replace(/[\p{Cc}\p{Cf}\u2028\u2029`]/gu, (found) =>
    Array.from(
      { length: found.length },
      (_, i) => `\\u${found.charCodeAt(i).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
