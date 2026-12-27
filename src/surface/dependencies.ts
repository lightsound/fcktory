import type { DependencyNews } from "../tools/deps/plan.ts";
import type { DatedChange, DatedChanges, Place } from "../tools/deps/resolved.ts";
import { inline, oneLine } from "./name.ts";

/*
 * What an owner reads of the dependencies of a run (docs/design/deps-store.md §15): what was asked
 * for first, each with its versions and the day they were published, and the rest as a count. The
 * names and ranges are an AI's words: shown as every other is, with nothing hidden in them.
 */

const DIRECT_LIMIT = 20;
const REST_LIMIT = 5;
const REASON_LIMIT = 10;

const LABEL = {
  added: "足した",
  changed: "版が変わった",
  removed: "消した",
  kept: "宣言だけが変わった",
  moved: "使う版が変わった",
} as const;

/** The reasons a change is sent back with most, as its owner reads them; another as it is. */
const REASONS: ReadonlyArray<readonly [RegExp, (...parts: ReadonlyArray<string>) => string]> = [
  [
    /^(\S+) is not in the public npm registry$/,
    (name) => `${name} は npm の公開レジストリにありません`,
  ],
  [/^no published version matches (.+)$/, (wanted) => `${wanted} に合う公開済みの版がありません`],
  [
    /^every version that matches (.+) was published less than ([\d.]+) hours ago, .*$/,
    (wanted, hours) =>
      `${wanted} に合う版は、どれも公開から ${hours} 時間たっていないので入れません`,
  ],
  [
    /^the factory wrote no bun\.lock for the change of (.+)$/,
    (names) => `${names} の変更に合う bun.lock がありません`,
  ],
  [
    /^(.+) is not supported yet$/,
    (tool) => `${tool} にはまだ対応していません（入れられるのは Bun だけです）`,
  ],
  [
    /^there are dependencies but no lockfile$/,
    () => "依存があるのに lockfile（bun.lock）がコミットされていません",
  ],
  [
    /^this repository has no dependencies, and none can be added to it here$/,
    () => "このリポには依存がまだ無く、最初の 1 件はここでは足せません",
  ],
  [
    /^(\S+) holds a credential in plain text \((.+)\)$/,
    (file, places) =>
      `${file} に認証情報がそのまま書かれているので、依存を入れません（${places}）。使うのは公開の npm だけなので要りません。消すか、\${NPM_TOKEN} のように環境変数を指す形にして、コミットしてください`,
  ],
  [
    /^bunfig\.toml sets "peer" in a form that is not read here: .*$/,
    () =>
      "bunfig.toml の peer の設定が、確かに読める書き方ではないので、依存を入れません。[install] の下の 1 行に peer = false（または true）とだけ書き、ほかの設定も 1 つずつ 1 行に書いて、コミットしてください",
  ],
  [/^more than one lockfile: (.+)$/, (names) => `lockfile が 2 つ以上あります（${names}）`],
];

/** Safe to print, whatever was in it. */
export const reasonInJapanese = (why: string): string => {
  const said = oneLine(why);
  for (const [pattern, words] of REASONS) {
    const parts = pattern.exec(said);
    if (parts !== null) return words(...parts.slice(1));
  }
  return said;
};

const versions = (given: ReadonlyArray<string> | undefined): string =>
  (given ?? []).map(inline).join(", ");

const published = ({ to = [], published: days }: DatedChange): string => {
  if (to.length === 0) return "";
  const known = [
    ...new Set(
      to.flatMap((version) => (Object.hasOwn(days, version) ? [days[version]!.slice(0, 10)] : [])),
    ),
  ];
  return known.length === 0 ? "（公開日は不明）" : `（${known.map(inline).join(", ")} 公開）`;
};

/** The first of a list, and how many more there are. */
const some = (all: ReadonlyArray<string>): string =>
  `${all.slice(0, REST_LIMIT).join("、")}${
    all.length > REST_LIMIT ? `、ほか ${all.length - REST_LIMIT} か所` : ""
  }`;

const placesText = (places: ReadonlyArray<Place>): string =>
  `（${some(places.map(({ path, from, to }) => `${inline(path)} で ${inline(from)} → ${inline(to)}`))}）`;

const packageText = (change: DatedChange): string => {
  const name = inline(change.name);
  switch (change.kind) {
    case "added":
      return `${name} ${versions(change.to)}${published(change)}`;
    case "changed":
      return `${name} ${versions(change.from)} → ${versions(change.to)}${published(change)}${
        change.places === undefined ? "" : placesText(change.places)
      }`;
    case "removed":
      return `${name} ${versions(change.from)}`;
    case "kept":
      // Of several, which is whose is not told by the list.
      return `${name} ${versions(change.to)}${isOnlyOne(change) ? " のまま" : ""}`;
    case "moved":
      return `${name}${
        (change.places ?? []).length === 0
          ? "（ほかのパッケージが使う版）"
          : placesText(change.places!)
      }`;
  }
};

type Asked = DatedChanges["asked"][number];

const range = (spec: string | undefined): string =>
  spec === undefined ? "なし" : oneLine(JSON.stringify(spec));

const isOnlyOne = ({ to }: DatedChange): boolean => (to ?? []).length < 2;

const labelOf = (change: DatedChange): string =>
  change.kind === "kept" && !isOnlyOne(change) ? "入っている版は同じ" : LABEL[change.kind];

const usersText = (users: ReadonlyArray<string>): string =>
  users.length === 0
    ? "（どこも使っていない）"
    : // Never among those left out: they reach further than any workspace.
      `（使う所 ${users.length} か所: ${some(
        [
          ...users.filter((user) => user === "overrides"),
          ...users.filter((user) => user !== "overrides"),
        ].map(inline),
      )}）`;

const askedText = ({ path, field, name, package: target, from, to, usedBy }: Asked): string =>
  `${path === "package.json" ? "" : `${inline(path)} の `}${inline(field)}${target === undefined ? "" : ` の ${inline(name)}`}: ${
    from === undefined ? range(to) : `${range(from)} → ${range(to)}`
  }${usedBy === undefined ? "" : usersText(usedBy)}`;

const changedLines = ({ packages, asked }: DatedChanges): ReadonlyArray<string> => {
  // One asked for by another name than its own is told of under its own.
  const isOf =
    ({ name }: DatedChange) =>
    (ask: Asked) =>
      ask.name === name || ask.package === name;
  const direct = packages.filter((change) => asked.some(isOf(change)));
  const rest = packages.filter((change) => !direct.includes(change));
  const lines = [
    ...direct.map(
      (change) =>
        `- ${labelOf(change)}: ${packageText(change)} — ${asked.filter(isOf(change)).map(askedText).join(" / ")}`,
    ),
    // Such as a peer, which nothing installs.
    ...asked
      .filter((ask) => !direct.some((change) => isOf(change)(ask)))
      .map((ask) => `- ${LABEL.kept}: ${inline(ask.name)} — ${askedText(ask)}`),
  ];
  const counts = (["added", "changed", "moved", "removed"] as const).flatMap((kind) => {
    const count = rest.filter((change) => change.kind === kind).length;
    return count === 0 ? [] : [`${LABEL[kind]} ${count}`];
  });
  return [
    ...lines.slice(0, DIRECT_LIMIT),
    ...(lines.length > DIRECT_LIMIT ? [`- ほか ${lines.length - DIRECT_LIMIT} 件`] : []),
    ...(rest.length === 0
      ? []
      : [
          `- 一緒に変わった間接の依存: ${rest.length} 件（${counts.join("、")}）: ${rest
            .slice(0, REST_LIMIT)
            .map(packageText)
            .join("、")}${rest.length > REST_LIMIT ? `、ほか ${rest.length - REST_LIMIT} 件` : ""}`,
        ]),
  ];
};

/** One line on why a change is not in what was made. */
export const unsettledReason = (reasons: ReadonlyArray<string>): string =>
  `依存の変更を入れられませんでした（合う bun.lock がありません）: ${reasons.slice(0, REASON_LIMIT).map(reasonInJapanese).join(" / ")}`;

/** Under a heading of its own; none where nothing changed. */
export const dependencyLines = (news: DependencyNews): ReadonlyArray<string> => {
  switch (news.kind) {
    case "none":
      return [];
    case "changed":
      return ["【依存の変更】", ...changedLines(news.changes)];
    case "unsettled":
      return [
        "【依存の変更】",
        "依存の変更を入れられませんでした（package.json の変更に合う bun.lock がありません）:",
        ...news.reasons.slice(0, REASON_LIMIT).map((why) => `- ${reasonInJapanese(why)}`),
        ...(news.reasons.length > REASON_LIMIT
          ? [`- ほか ${news.reasons.length - REASON_LIMIT} 件`]
          : []),
      ];
    case "unknown":
      return [
        "【依存の変更】",
        "依存の変更は確かめられませんでした（変更が無いという意味ではありません）",
      ];
  }
};
