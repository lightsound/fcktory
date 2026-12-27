/*
 * How a name a manuscript or an AI chose (a node, a role, a map's key) is written on a line of
 * the factory's own: a heading, a status line, a refusal.
 */

import type { SEVERITIES } from "../ir/findings.ts";

export const PLAIN = /^[\w./@:-]+$/;

/**
 * Characters that move a cursor, end a line or hide, and the letters that are drawn as a blank;
 * nobody is shown one.
 */
export const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\u115F\u1160\u2800\u3164\uFFA0]/u;
const ALL_HIDDEN = new RegExp(HIDDEN, "gu");

/** By code unit, as JSON writes one beyond the first plane. */
const escaped = (found: string): string =>
  Array.from(
    { length: found.length },
    (_, i) => `\\u${found.charCodeAt(i).toString(16).padStart(4, "0")}`,
  ).join("");

/** JSON with all that is hidden written as an escape: the same JSON still. */
export const unhidden = (json: string): string => json.replace(ALL_HIDDEN, escaped);

/** A sentence of the factory's with words of others in it, on one line and with nothing hidden. */
export const oneLine = (text: string): string => unhidden(text.replace(/\s*\n\s*/g, " "));

/** `value` as JSON.stringify writes it, with what it leaves hidden (C1, format) escaped too. */
export const shownJson = (
  value: unknown,
  indent?: number,
  replacer?: (key: string, value: unknown) => unknown,
): string => JSON.stringify(value, replacer, indent).split("\n").map(unhidden).join("\n");

const NAME_LIMIT = 200;

/**
 * A name as `inline` has it, but cut when it is long: for a list, where one must not crowd out
 * the next.
 */
export const named = (name: string): string => {
  const cut = name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT)}…` : name;
  if (PLAIN.test(cut)) return cut;
  return unhidden(JSON.stringify(cut)).replace(/[<>`[\]]/g, escaped);
};

const PLAINLY: Readonly<Record<string, string>> = {
  '"': "”",
  "`": "'",
  "<": "＜",
  ">": "＞",
  "[": "［",
  "]": "］",
};

/**
 * What an AI wrote, to be read by a person: on one line and between quotes it cannot close. What
 * would hide is written as an escape, and what is Markdown as a letter that looks like it.
 */
export const sentence = (text: string, limit: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  const cut = line.length > limit;
  const safe = `${line.slice(0, limit)}${cut ? "…" : ""}`
    .replace(/["`<>[\]]/g, (found) => PLAINLY[found]!)
    .replace(ALL_HIDDEN, escaped);
  return `"${safe}"${cut ? "（長いので途中まで）" : ""}`;
};

/**
 * A name on a line of the factory's: a plain one as it is; any other is quoted, so that no
 * word of it reads as the factory's, with nothing in it that hides or is Markdown.
 */
export const inline = (name: string): string => (PLAIN.test(name) ? name : named(name));

/** How grave a review says a finding is. */
export const WEIGHT: Readonly<Record<(typeof SEVERITIES)[number], string>> = {
  blocker: "止めるべき",
  major: "重い",
  minor: "軽い",
  note: "参考",
};
