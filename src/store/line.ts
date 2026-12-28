/**
 * `text` as the log may keep it for a terminal to show (run.failed's detail): one line, with
 * nothing in it that is not seen, 500 characters at the most.
 */
export const lineOf = (text: string): string =>
  text.slice(0, 500).replaceAll(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "\uFFFD");
