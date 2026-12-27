import { createHash } from "node:crypto";
import { inline, oneLine, shownJson, unhidden } from "../../surface/name.ts";
import { textUpTo } from "./durable.ts";
import { MAX_DIFF_BYTES, MAX_QUESTION_BYTES, type Port, type Question } from "./protocol.ts";

/*
 * How the Mac shows a question of a run on the cloud machine. AIs there wrote much of it: nothing of it
 * hides or moves the cursor, each line of it is marked as theirs, and what the owner is told to run is
 * put together here.
 */

/**
 * A name for a question: of its Gate, the tree and all that an approval is held to, so that an answer
 * goes to what was on the owner's screen, whatever was shown since.
 */
export const questionNumber = ({ gate, treeSha, ports, touched, more }: Question): string =>
  createHash("sha256")
    .update(JSON.stringify([gate, treeSha, ports, touched, more]))
    .digest("hex")
    .slice(0, 16);

/** What may be answered: nobody approves protected places that were not all shown to them. */
export const portsOf = ({ ports, more }: Pick<Question, "ports" | "more">): ReadonlyArray<Port> =>
  more ? ports.filter((port) => port !== "approve") : ports;

const cutTo = (text: string, bytes: number) => {
  const all = Buffer.from(text);
  return { text: textUpTo(all, bytes), cut: all.length > bytes };
};

const plainLines = (text: string): ReadonlyArray<string> =>
  text.split("\n").map((line) => line.split("\t").map(unhidden).join("\t"));

/** The change as it is kept on the Mac, for people alone: what hides in it is written out. */
export const shownDiff = ({ diff }: Question) => {
  if (diff === undefined) return undefined;
  const mine = cutTo(diff.text, MAX_DIFF_BYTES);
  const [lines, cut] = [plainLines(mine.text).join("\n"), diff.cut || mine.cut];
  return {
    text: cut ? `${lines.trimEnd()}\n（差分が大きいため、ここで切りました）\n` : lines,
    cut,
  };
};

const WORD: Readonly<Record<Port, string>> = {
  approve: "承認する",
  pushback: "差し戻す",
  discard: "破棄する",
};

const answerCommand = (planId: string, number: string, port: Port, treeSha: string): string =>
  `fcktory do cloud answer ${planId} --question ${number} --port ${port} --tree ${treeSha.slice(0, 12)}${port === "pushback" ? ' --comment "直してほしい内容"' : ""}`;

export const questionView = (
  planId: string,
  question: Question,
  diff: { readonly path: string; readonly cut: boolean } | undefined,
  /** The answer that was sent to this very question. */
  sent: Port | undefined,
) => {
  const { treeSha, touched, more } = question;
  const ports = portsOf(question);
  const number = questionNumber(question);
  const body = cutTo(question.text, MAX_QUESTION_BYTES);
  const commands =
    sent === undefined
      ? Object.fromEntries(
          ports.map((port) => [port, answerCommand(planId, number, port, treeSha)]),
        )
      : {};
  const goOn = `fcktory do cloud start ${planId}`;
  const text = [
    `人の確認が必要です（プラン: ${planId}）。「│」の行は、クラウドの機械から来た文です。AI が書いたものも入っています`,
    "",
    ...plainLines(body.text).map((line) => `│ ${line}`.trimEnd()),
    ...(body.cut ? ["（長すぎるため、ここで切りました）"] : []),
    ...(touched.length === 0
      ? []
      : [
          "",
          "【触ってはいけない場所（protectedPaths）への変更】承認すると、この変更もブランチに入ります",
          // Whole: an approval is for these alone.
          ...touched.map((path) => `- ${shownJson(path)}`),
          ...(more ? ["- ほかにもあります。多すぎて全部は出せないので、承認はできません"] : []),
        ]),
    ...(diff === undefined
      ? []
      : [
          "",
          `【差分ファイル】この Mac の ${oneLine(diff.path)}${diff.cut ? "（大きいため、途中で切りました）" : ""}`,
        ]),
    "",
    ...(sent === undefined
      ? ["【答え方】", ...ports.map((port) => `${WORD[port]}: ${commands[port]}`)]
      : [`この質問への答え（${WORD[sent]}）は送ってあります。続きを動かす: ${goOn}`]),
  ].join("\n");
  return {
    text,
    json: {
      question: number,
      allowedPorts: sent === undefined ? ports : [],
      treeSha,
      treePrefix: treeSha.slice(0, 12),
      protectedPaths: touched,
      ...(diff === undefined ? {} : { diffPath: diff.path, diffTruncated: diff.cut }),
      answerCommands: commands,
      ...(sent === undefined ? {} : { answered: inline(sent), nextCommand: goOn }),
      text,
    },
  };
};
