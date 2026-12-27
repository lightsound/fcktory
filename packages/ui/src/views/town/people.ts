import { type G, INK, makeLayer, px, stamp } from "./pixels.ts";

export const PERSON_W = 16;
export const PERSON_H = 24;

/** Shared 16-bit chibi body; hats, hair, beards and capes are stamped on top or behind. */
const BODY: ReadonlyArray<string> = [
  "................",
  "................",
  "................",
  "................",
  "................",
  "................",
  "................",
  "................",
  ".....oooooo.....",
  "....ohhhhhho....",
  "...ohihhhhhho...",
  "...ohhhhhhhho...",
  "...ohhsssshho...",
  "...ohssssssho...",
  "...osseSSesso...",
  "...osseSSesso...",
  "...orssssssro...",
  "....osssssso....",
  "...oobbbbbboo...",
  "..osbbaaaabBso..",
  "..osbbaaaabBso..",
  "...ottttttttoo..",
  "....oLLooLLo....",
  "....ooo..ooo....",
];

const WALK_A = ["....oLLooooo....", "....ooo........."];
const WALK_B = ["....oooooLLo....", ".........ooo...."];

/** Face turned to the right, for the hero walking along the road. */
const SIDE_FACE: ReadonlyArray<string> = [
  "...ohhhssssso...",
  "...ohhsssssso...",
  "...ohhssesseo...",
  "...ohhssesseo...",
  "...ohssssrsso...",
];

const CAPE: ReadonlyArray<string> = [
  "...oc......co...",
  "..occ......cco..",
  ".occc......ccco.",
  ".occc......ccco.",
  ".occc......ccco.",
  ".occcc....cccco.",
  "..oooo....oooo..",
];

interface Look {
  readonly colors: Readonly<Record<string, string>>;
  readonly over: ReadonlyArray<readonly [row: number, map: ReadonlyArray<string>]>;
  readonly cape?: string;
}

const SKIN = { o: INK, s: "#ffd9b0", S: "#eeb98a", r: "#f59a86", e: "#2a1c2e", L: "#5a3a28" };

const LOOKS: Readonly<Record<string, Look>> = {
  // Claude: a stout smith with an orange headband, full beard and leather apron.
  Claude: {
    colors: {
      ...SKIN,
      h: "#8a4b2a",
      i: "#b56a3c",
      b: "#e8773f",
      B: "#b9502a",
      a: "#7a4a2c",
      t: "#5a3320",
      k: "#ffb45c",
      K: "#e8773f",
      d: "#6e3a20",
    },
    over: [
      [11, ["..kokkkkkkkko...", ".kkoKKKKKKKKo..."]],
      [16, ["...ohhSssShho...", "...ohhhddhhho...", "....ohhhhhho...."]],
    ],
  },
  // Codex: a draftsman with a green feathered beret and round glasses.
  Codex: {
    colors: {
      ...SKIN,
      h: "#3b2f45",
      i: "#5b4a68",
      b: "#2f9e76",
      B: "#1f7558",
      a: "#f3ead2",
      t: "#7a5a34",
      c: "#37b98a",
      C: "#1f7558",
      y: "#ffe27a",
      g: "#f6fbff",
    },
    over: [
      [6, ["............yo..", "....ooooooooyyo."]],
      [8, ["...occccccccyo..", "..occcccccccCo..", "..oCCCCCCCCCCo..", "...oooooooooo..."]],
      [14, ["...osgeoogeso...", "...osggooggso..."]],
    ],
  },
  // Gemini: a tall blue wizard hat and a long white beard.
  Gemini: {
    colors: {
      ...SKIN,
      h: "#3f6fe0",
      H: "#2b4bb0",
      i: "#7ea6ff",
      y: "#ffe27a",
      w: "#ffffff",
      W: "#cfd8ee",
      b: "#4a7bee",
      B: "#2b4bb0",
      a: "#ffffff",
      t: "#ffe27a",
    },
    over: [
      [
        0,
        [
          "..........oo....",
          ".........ohHo...",
          "........ohhHo...",
          ".......oihhHo...",
          ".......oihyHo...",
          "......oihyyyHo..",
          "......oihhyhHo..",
          ".....oihhhhhHo..",
          ".....oyyyyyyyo..",
          "..oooihhhhhhHooo",
          ".oihhhhhhhhhHHHo",
          "..oooooooooooooo",
        ],
      ],
      [16, ["...owwSssSwwo...", "...owwwwwwwwo...", "...oowwwwwwoo..."]],
      [19, ["..osbwwwwwWBso..", "..osbbwwwWbBso.."]],
    ],
  },
  // Devin: a violet hooded mage with glowing eyes.
  Devin: {
    colors: {
      ...SKIN,
      s: "#4a3a66",
      S: "#3a2c54",
      r: "#4a3a66",
      e: "#8ff5ff",
      h: "#9a5fe0",
      i: "#c79bff",
      b: "#8a4fd0",
      B: "#6233a0",
      a: "#c79bff",
      t: "#ffe27a",
      L: "#3a2c54",
    },
    over: [
      [5, ["........oo......", ".......ohho.....", "......ohhhhoo..."]],
      [18, ["..oohhhhhhhhoo.."]],
      [22, ["...obbbbbbBBo...", "...oooooooooo..."]],
    ],
  },
  // The human gate: a king with crown, white beard and ermine cape.
  人: {
    colors: {
      ...SKIN,
      h: "#f2f2f5",
      i: "#ffffff",
      w: "#ffffff",
      W: "#d5d8e4",
      y: "#ffd84a",
      Y: "#d99a1c",
      r: "#ff5a5a",
      q: "#4ac0ff",
      b: "#d83a4a",
      B: "#a02238",
      a: "#ffd84a",
      t: "#ffd84a",
    },
    cape: "#b82a40",
    over: [
      [
        5,
        [
          "...oo..oo..oo...",
          "...oyooyyooyo...",
          "...oyyoyyoyyo...",
          "...oyyyqqyyyo...",
          "...oyryyyyryo...",
          "...oYYYYYYYYo...",
        ],
      ],
      [16, ["...owwSssSwwo...", "...owwwwwwwwo...", "...oWwwwwwwWo..."]],
      [19, ["..osbwwwwwwBso.."]],
    ],
  },
  // The harbor captain.
  出荷: {
    colors: {
      ...SKIN,
      h: "#5a3a28",
      i: "#7a5238",
      w: "#ffffff",
      n: "#2b4a86",
      N: "#1c3262",
      y: "#ffd84a",
      b: "#2b4a86",
      B: "#1c3262",
      a: "#ffffff",
      t: "#ffd84a",
    },
    over: [
      [
        6,
        [
          "....oooooooo....",
          "...owwwwwwwwo...",
          "..owwwwwwwwwwo..",
          "..onnnnyynnnno..",
          "..oNNNNNNNNNNo..",
          "...oooooooooo...",
        ],
      ],
      [16, ["...ohhSssShho...", "....ohhhhhho...."]],
    ],
  },
  // The hero who carries the work from stage to stage: spiky hair, gold circlet, red cape.
  hero: {
    colors: {
      ...SKIN,
      h: "#7a4220",
      i: "#c07a34",
      y: "#ffd84a",
      q: "#4ae0ff",
      b: "#3a7af0",
      B: "#2450b4",
      a: "#ffffff",
      t: "#ffd84a",
      L: "#8a3a20",
    },
    cape: "#e0303e",
    over: [
      [
        5,
        [
          "....o...oo......",
          "...oioooiio.oo..",
          "..ohihoihhioho..",
          "..ohhihhihhhho..",
          ".oohhhhhhhhhhoo.",
          "..ohhhhhhhhhho..",
        ],
      ],
      [11, ["...oyyyqqyyyo..."]],
    ],
  },
};

/** Inspection golem: a stone body with a glowing visor and rune. */
const GOLEM: ReadonlyArray<string> = [
  "................",
  "................",
  "................",
  ".......yy.......",
  ".......oo.......",
  "....oooooooo....",
  "...oGGGGGGGgo...",
  "...oGgggggggo...",
  "...oGooooooDo...",
  "...oGoeooeoDo...",
  "...oGooooooDo...",
  "...ogggggggDo...",
  "....oDDDDDDo....",
  ".oooooooooooooo.",
  "oGGgoGGGGGgogGgo",
  "oGggoGgeeggogggo",
  "oGgDoGeggegogDDo",
  "oggDogeggeDogDDo",
  "oGgDoggeegDogDDo",
  "oDDDoDDDDDDoDDDo",
  ".ooooggooggoooo.",
  "....oGgooGgo....",
  "....ogDoogDo....",
  "....oooooooo....",
];

const GOLEM_COLORS = {
  o: INK,
  G: "#c9d2d6",
  g: "#98a7b0",
  D: "#6a7a88",
  e: "#6ff2ff",
  y: "#ffe27a",
};

/** Vendors without a drawn look still get a stable tunic color of their own. */
const strangerLook = (who: string): Look => {
  let hash = 7;
  for (const c of who) hash = (hash * 31 + c.codePointAt(0)!) % 360;
  const tone = (l: number) => `hsl(${hash} 55% ${l}%)`;
  return {
    colors: {
      ...SKIN,
      h: "#6a4a34",
      i: "#8f6a4a",
      b: tone(52),
      B: tone(38),
      a: tone(68),
      t: "#5a3a28",
      k: tone(60),
    },
    over: [[11, ["...okkkkkkkko..."]]],
  };
};

type Pose = "stand" | "blink" | "walkA" | "walkB" | "sideA" | "sideB";

const cache = new Map<string, HTMLCanvasElement>();

const drawPerson = (g: G, who: string, pose: Pose): void => {
  if (who === "検査機") {
    const eyes = pose === "blink" ? { e: "#2f7f8c" } : {};
    stamp(g, GOLEM, { ...GOLEM_COLORS, ...eyes }, 0, 0);
    return;
  }
  const look = LOOKS[who] ?? strangerLook(who);
  if (look.cape !== undefined) stamp(g, CAPE, { o: INK, c: look.cape }, 0, 17);
  stamp(g, BODY, look.colors, 0, 0);
  if (pose === "sideA" || pose === "sideB") stamp(g, SIDE_FACE, look.colors, 0, 12);
  if (pose !== "stand" && pose !== "blink") {
    g.clearRect(0, 22, PERSON_W, 2);
    stamp(g, pose.endsWith("A") ? WALK_A : WALK_B, look.colors, 0, 22);
  }
  for (const [row, map] of look.over) stamp(g, map, look.colors, 0, row);
  if (pose === "blink" && who !== "Codex") {
    px(g, look.colors.s!, 6, 14, 1, 1);
    px(g, look.colors.s!, 9, 14, 1, 1);
  }
};

export const personSprite = (who: string, pose: Pose): HTMLCanvasElement => {
  const key = `${who}:${pose}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const layer = makeLayer(PERSON_W, PERSON_H);
  drawPerson(layer.g, who, pose);
  cache.set(key, layer.canvas);
  return layer.canvas;
};

const ITEM_COLORS = {
  o: INK,
  w: "#fff7e0",
  W: "#dcc896",
  b: "#4a8bee",
  B: "#2b5bb0",
  s: "#eef6ff",
  S: "#9fb4c8",
  y: "#ffd84a",
  Y: "#c98a1c",
  r: "#ff5a5a",
  R: "#a82c2c",
  g: "#4ac06a",
  n: "#b5743c",
  N: "#80481f",
};

const ITEMS = {
  blueprint: [
    "..oooooooo..",
    ".owbbbbbbwo.",
    ".owbwwwbbwo.",
    ".owbwbwwbwo.",
    ".owbwwwbbwo.",
    ".owbbbbbbwo.",
    ".owBBBBBBwo.",
    "..oooooooo..",
  ],
  sword: [
    "..........oo",
    ".........oso",
    "........osso",
    ".......ossSo",
    "..oo..ossSo.",
    "..oyoossSo..",
    "...oyosSo...",
    "...oyyyo....",
    "..onooyyo...",
    ".ono..ooo...",
    ".oo.........",
  ],
  parcel: [
    ".oooooooooo.",
    ".onnnyynnno.",
    ".onnnyynnno.",
    ".oyyyyyyyyo.",
    ".onnnyynnNo.",
    ".onnnyynnNo.",
    ".oNNNYYNNNo.",
    ".oooooooooo.",
  ],
} as const;

type ItemName = keyof typeof ITEMS;

export const drawItem = (g: G, name: ItemName, x: number, y: number): void => {
  stamp(g, ITEMS[name], ITEM_COLORS, Math.round(x), Math.round(y));
};
