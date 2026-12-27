import * as C from "./core.ts";
import { gistSubject, HARBOR, roadId, type Stop, type World } from "./station.ts";

type RunEvent = C.RunRecord["events"][number];

export type FoeKind = "slime" | "oni";

/**
 * Who blocks the way at a node: machine checks breed bugs, and a reviewer who may send the work
 * back is the red ogre. Steps that only confirm something, or were passed without an AI, are calm.
 */
export const foeOf = (
  stop: Pick<Stop, "kind" | "station" | "judges" | "quiet">,
): FoeKind | undefined => {
  if (stop.kind === "tool") return "slime";
  const ogre = stop.kind === "ai" && stop.station === "council_room" && stop.judges && !stop.quiet;
  return ogre ? "oni" : undefined;
};

/** What happens at one node when it ends or opens. */
export interface Scene {
  readonly kind: "win" | "lose" | "say";
  readonly stop: string;
  readonly text: string;
}

/** One adventurer changing places along a road, or thrown back along a return road. */
export interface Move {
  readonly from: string;
  readonly to: string;
  readonly road: string;
  readonly back: boolean;
}

/** Scenes that play side by side, then the moves they lead to, also side by side. */
export interface Beat {
  readonly scenes: ReadonlyArray<Scene>;
  readonly moves: ReadonlyArray<Move>;
}

const LEFT = {
  limit: { shout: "上限到達！", line: "やり直し上限に到達！ 確認ルートへ進む" },
  standstill: { shout: "同じ問題が続く…", line: "同じ問題が続いている… 確認ルートへ進む" },
  open: { shout: "確認ルートへ！", line: "確認ルートへ進む" },
} as const;

const sceneOf = (m: C.RunModel, world: World, ev: RunEvent): Scene | undefined => {
  const stop = world.stops.find((s) => s.id === ev.nodeId);
  if (stop === undefined) return undefined;
  const scene = (kind: Scene["kind"], text: string): Scene => ({ kind, stop: stop.id, text });
  if (ev.type === "gate.opened") {
    if (!stop.lastCall) return scene("say", "承認クエスト発生！");
    return scene("say", C.lastWayOut(m, ev.seq) === "limit" ? "上限到達の報告！" : "判断の依頼！");
  }
  if (ev.type === "node.failed") {
    if (ev.data.failure === "cancelled") return scene("say", "取りやめ");
    if (ev.data.quota !== undefined) return scene("say", "枠切れ…");
    const x = m.execs.findLast((y) => y.nodeId === ev.nodeId && y.queued <= ev.seq);
    if (x !== undefined && C.willRetry(m, x)) {
      return scene("say", foeOf(stop) === "oni" ? "仕切り直し！" : "再挑戦！");
    }
    return scene("say", "失敗…");
  }
  if (ev.type !== "node.completed" || stop.quiet) return undefined;
  if (ev.data.port === "discard") return scene("say", "破棄…");
  const foe = foeOf(stop);
  if (C.isNegativePort(ev.data.port)) {
    return scene("lose", foe === "slime" ? "BUG!" : foe === "oni" ? "差し戻し！" : "やり直し！");
  }
  if (foe !== undefined) return scene("win", foe === "slime" ? "撃破！" : "突破！");
  return scene("say", `${C.portLabel(ev.data.port)}！`);
};

/** Turns the events of one step into beats, in the order they happened. */
export const beatsOf = (
  m: C.RunModel,
  world: World,
  events: ReadonlyArray<RunEvent>,
): ReadonlyArray<Beat> => {
  const beats: Array<{ scenes: Array<Scene>; moves: Array<Move> }> = [];
  const current = (fresh: boolean) => {
    if (beats.length === 0 || fresh) beats.push({ scenes: [], moves: [] });
    return beats.at(-1)!;
  };
  const go = (from: string, to: string, back: boolean) => {
    const beat = current(beats.at(-1)?.moves.some((x) => x.to === from) === true);
    const road = roadId(from, to);
    if (!beat.moves.some((x) => x.road === road)) beat.moves.push({ from, to, road, back });
  };
  for (const ev of events) {
    if (ev.type === "edge.traversed") {
      const edge = m.g.edges.find((e) => e.id === ev.data.edgeId);
      if (edge === undefined) continue;
      const [from, to] = [edge.fromNodeId, edge.toNodeId];
      // Branches that give up together say so once and leave side by side.
      const way = C.wayOutBy(m, ev);
      if (way !== undefined && beats.at(-1)?.moves.some((x) => x.to === to) !== true) {
        const last = beats.at(-1);
        const taken = last?.moves.length !== 0 || last.scenes.some((s) => s.stop === from);
        current(taken).scenes.push({ kind: "say", stop: from, text: LEFT[way].shout });
      }
      go(from, to, edge.isBackEdge === true);
    } else if (ev.type === "run.completed" && world.harborId === HARBOR) {
      for (const road of world.roads) {
        if (road.to === HARBOR && road.count > 0) go(road.from, HARBOR, false);
      }
    } else {
      const scene = sceneOf(m, world, ev);
      if (scene === undefined) continue;
      const last = beats.at(-1);
      current(last !== undefined && last.moves.length > 0).scenes.push(scene);
    }
  }
  return beats;
};

type LogTone = "plain" | "work" | "fight" | "win" | "lose" | "gate" | "rest" | "goal";

export interface LogEntry {
  /** Stays the same while the line is being updated. */
  readonly id: string;
  /** Record to jump to. */
  readonly seq: number;
  readonly time: string;
  readonly stage: string;
  readonly tone: LogTone;
  readonly text: string;
  readonly detail: string;
  readonly nodeId: string | null;
}

const firstSentence = (text: unknown): string => {
  if (typeof text !== "string") return "";
  const line = text.trim().split("\n")[0]!;
  const end = line.indexOf("。");
  return end > 0 ? line.slice(0, end) : line;
};

const filesText = (files: ReadonlyArray<string>): string => {
  const shown = files.slice(0, 2).join("・");
  return files.length > 2 ? `${shown} ほか${files.length - 2}件` : shown;
};

/** What one execution has done so far, while its line in the log is still open. */
interface Quest {
  readonly stop: Stop;
  readonly who: string;
  readonly files: Array<string>;
  readonly start: number;
  summary: string;
  claim: string;
  /** Why a judge decided as it did. */
  reason: string;
  /** False for an AI step that was passed through without calling any AI. */
  bound: boolean;
}

const isFilename = (text: string) => /\.\w{1,5}$/.test(text);

/** The adventure so far as short lines: starts, work, fights, retreats, approvals and the end. */
export const adventureLog = (m: C.RunModel, world: World): ReadonlyArray<LogEntry> => {
  const stopOf = (id: string | undefined) => world.stops.find((s) => s.id === id);
  const lines = new Map<string, LogEntry>();
  const quests = new Map<string, Quest>();
  const tries: Record<string, number> = {};
  const cast = C.castOf(m.rec);

  const put = (
    id: string,
    ev: RunEvent,
    stop: Stop | undefined,
    tone: LogTone,
    text: string,
    more: { readonly detail?: string; readonly nodeId?: string } = {},
  ) => {
    // An updated line moves to the time of its latest news.
    lines.delete(id);
    lines.set(id, {
      id,
      seq: ev.seq,
      time: C.hm(ev.ts),
      stage: stop?.name ?? "",
      tone,
      text,
      detail: more.detail ?? "",
      nodeId: more.nodeId ?? null,
    });
  };

  const onNode = (ev: RunEvent, q: Quest, id: string): void => {
    const { stop, who } = q;
    const nodeId = stop.id;
    const foe = foeOf(stop);
    const confirms = stop.station === "council_room" && !stop.judges;
    const say = (tone: LogTone, text: string, detail = "") =>
      put(id, ev, stop, tone, text, { detail, nodeId });

    if (ev.type === "node.started") {
      const vendor = (ev.data.binding as { readonly vendor?: string } | undefined)?.vendor;
      if (vendor !== undefined) {
        quests.set(nodeId, { ...q, who: C.vendorName(vendor), bound: true });
      }
      const name = vendor === undefined ? who : C.vendorName(vendor);
      if (stop.kind === "gate" || stop.kind === "ship") return;
      if (foe === "slime") say("fight", "勇者がバグスライムに挑む！");
      else if (foe === "oni") say("fight", `勇者が ${name}（指摘の赤鬼）の審査に挑む！`);
      else if (confirms) say("work", `${name} が内容を静かに確かめている`);
      else say("work", `${name} が仕事に取りかかった`);
    } else if (ev.type === "actor.spawned") {
      q.bound = true;
    } else if (ev.type === "actor.activity") {
      const subject = ev.data.toolKind === "edit" ? gistSubject(ev.data.gist80) : null;
      if (subject === null || !isFilename(subject)) return;
      if (!q.files.includes(subject)) q.files.push(subject);
      say("work", `${who} が ${filesText(q.files)} を鍛造中`);
    } else if (ev.type === "exec.sealing") {
      const output = ev.data.output as
        | {
            readonly summary?: unknown;
            readonly reason?: unknown;
            readonly findings?: ReadonlyArray<{ claim?: unknown }>;
          }
        | null
        | undefined;
      q.summary = firstSentence(output?.summary);
      q.reason = firstSentence(output?.reason);
      q.claim = firstSentence(output?.findings?.[0]?.claim);
    } else if (ev.type === "gate.opened") {
      say(
        "gate",
        !stop.lastCall
          ? "OWNER王に拝謁。承認を待っている"
          : C.lastWayOut(m, ev.seq) === "limit"
            ? "OWNER王に報告。上限到達の判断を待っている"
            : "OWNER王に報告。判断を待っている",
      );
    } else if (ev.type === "node.failed") {
      const quota = ev.data.quota as { readonly vendor?: string } | undefined;
      const x = m.execs.find((y) => y.queued === q.start);
      if (ev.data.failure === "cancelled") {
        say("plain", `${stop.kind === "ai" ? who : stop.name} の仕事は取りやめになった`);
      } else if (x !== undefined && C.willRetry(m, x)) {
        say(
          "rest",
          foe === "oni"
            ? `${who}（指摘の赤鬼）が返答せず消えた… 呼び戻して仕切り直し！（自動リトライ）`
            : "応答なし… もう1回やり直す！（自動リトライ）",
        );
      } else if (quota === undefined) {
        say(
          "lose",
          foe === "oni" ? `${who}（指摘の赤鬼）の審査が途中で止まった…` : `${who} が力尽きた…`,
        );
      } else {
        const name = C.vendorName(quota.vendor);
        say("rest", `${name} の枠が切れた。焚き火で回復を待つ`);
      }
    } else if (ev.type === "node.completed" && !q.bound) {
      lines.delete(id);
    } else if (ev.type === "node.completed") {
      const bad = C.isNegativePort(ev.data.port);
      const port = C.portLabel(ev.data.port);
      if (stop.kind === "gate") {
        if (ev.data.port === "discard") say("lose", `OWNER王「今回は見送りじゃ」（${port}）`);
        else if (bad) say("lose", `OWNER王「やり直し！」（${port}）`);
        else say("win", `OWNER王「よくやった！」（${port}）`);
      } else if (stop.kind === "ship") {
        say(bad ? "lose" : "win", bad ? `出荷できなかった（${port}）` : "成果を船に積み込んだ！");
      } else if (foe === "slime") {
        const end = bad ? `にやられた！（${port}）` : `を撃破！（${port}）`;
        say(bad ? "lose" : "win", `勇者がバグスライム${end}`);
      } else if (foe === "oni") {
        const end = bad ? `に弾かれた！（${port}）` : `の審査を突破！（${port}）`;
        say(bad ? "lose" : "win", `${who}（指摘の赤鬼）${end}`, bad ? q.claim : "");
      } else if (ev.data.port === "skip" || ev.data.port === "ask") {
        const verdict = ev.data.port === "skip" ? "承認不要" : "人の承認が必要";
        say("work", `${who} の判断：${verdict}`, q.reason);
      } else if (confirms) {
        say("work", `${who} が内容を確かめ終えた（${port}）`);
      } else if (bad) {
        say("lose", `${who} の仕事がうまくいかなかった（${port}）`);
      } else {
        const what =
          q.files.length > 0 ? ` ${filesText(q.files)} を鍛え上げた！` : "仕事をやり遂げた！";
        say("work", `${who} が${what}`, q.summary);
      }
    }
  };

  for (const ev of m.rec.events.slice(0, m.seq)) {
    if (ev.type === "run.created") {
      put("start", ev, undefined, "plain", "冒険のはじまり！", { detail: m.rec.name });
    } else if (ev.type === "run.completed" && C.failedChecks(m).length > 0) {
      const text = `検査はすべて終わった。通らなかった検査：${C.failedChecks(m).join("・")}`;
      put("end", ev, undefined, "lose", text);
    } else if (ev.type === "run.completed" && !C.isCleared(m)) {
      const last = stopOf(m.execs.at(-1)?.nodeId);
      put("end", ev, last, "lose", "冒険は打ち切り。結果は破棄された");
    } else if (ev.type === "run.completed") {
      const what = world.shipped
        ? "成果をのせて PR 船が出航した"
        : C.isChecksOnly(m.g)
          ? "検査がすべて通った"
          : C.hasChange(m)
            ? "成果を載せた船が出航した"
            : "仕事が終わり、船が出航した";
      put("end", ev, stopOf(world.harborId), "goal", `冒険クリア！ ${what}`);
    } else if (ev.type === "run.failed") {
      put("end", ev, undefined, "lose", "力尽きた…冒険はここで終わり");
    } else if (ev.type === "run.cancelled") {
      put("end", ev, undefined, "plain", "冒険は中止された");
    } else if (ev.type === "edge.traversed") {
      const edge = m.g.edges.find((e) => e.id === ev.data.edgeId);
      const from = stopOf(edge?.fromNodeId);
      const to = stopOf(edge?.toNodeId);
      if (edge === undefined || from === undefined || to === undefined) continue;
      const way = C.wayOutBy(m, ev);
      if (way !== undefined) {
        put(`limit:${ev.ts}:${to.id}`, ev, from, "lose", LEFT[way].line, { nodeId: from.id });
      }
      if (edge.isBackEdge !== true) continue;
      tries[to.id] = (tries[to.id] ?? 0) + 1;
      const text = `「${to.name}」へ吹き飛ばされた！ 鍛え直して再挑戦（${tries[to.id]}回目の差し戻し）`;
      put(`back:${ev.seq}`, ev, from, "lose", text, { nodeId: edge.toNodeId });
    } else if (ev.nodeId !== undefined) {
      const { nodeId } = ev;
      const node = m.g.nodes[nodeId];
      const stop = stopOf(nodeId);
      if (node === undefined || stop === undefined) continue;
      if (ev.type === "node.queued") {
        const role = node.role === undefined ? undefined : cast[node.role];
        quests.set(nodeId, {
          stop,
          who: C.vendorName(role?.vendor) || "AI",
          files: [],
          start: ev.seq,
          summary: "",
          claim: "",
          reason: "",
          bound: node.kind !== "ai",
        });
        continue;
      }
      const quest = quests.get(nodeId);
      if (quest !== undefined) onNode(ev, quest, `${nodeId}:${quest.start}`);
    }
  }
  return [...lines.values()];
};
