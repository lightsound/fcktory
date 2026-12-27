/**
 * Minimal zero-dependency QR Code (Byte mode, ECC Level L, Versions 1..10) rendered as compact
 * UTF-8 half-block characters for terminal display (`fcktory ui --public-host <host>`).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!;
}

const gfMul = (a: number, b: number): number =>
  a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;

const rsGenerator = (degree: number): ReadonlyArray<number> => {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = Array.from({ length: poly.length + 1 }, () => 0);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
};

const rsRemainder = (data: ReadonlyArray<number>, ecLen: number): ReadonlyArray<number> => {
  const gen = rsGenerator(ecLen);
  const rem = Array.from({ length: ecLen }, () => 0);
  for (const byte of data) {
    const factor = byte ^ rem.shift()!;
    rem.push(0);
    for (let i = 0; i < ecLen; i += 1) {
      rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return rem;
};

interface VersionSpec {
  readonly version: number;
  readonly totalCodewords: number;
  readonly ecPerBlock: number;
  readonly blocks: number;
  readonly align: ReadonlyArray<number>;
}

// Level-L capacities up to Version 10 (covers up to 271 bytes, plenty for https://<host>/login#<48-hex>).
const VERSIONS: ReadonlyArray<VersionSpec> = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, blocks: 1, align: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 18, blocks: 2, align: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 20, blocks: 2, align: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 24, blocks: 2, align: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 30, blocks: 2, align: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 18, blocks: 4, align: [6, 28, 50] },
];

const pickVersion = (byteLen: number): VersionSpec => {
  for (const spec of VERSIONS) {
    const dataCap = spec.totalCodewords - spec.ecPerBlock * spec.blocks;
    const countBits = spec.version <= 9 ? 8 : 16;
    const maxBytes = Math.floor((dataCap * 8 - 4 - countBits) / 8);
    if (byteLen <= maxBytes) return spec;
  }
  throw new RangeError(`QR payload too long (${byteLen} bytes)`);
};

const encodeCodewords = (bytes: Uint8Array, spec: VersionSpec): ReadonlyArray<number> => {
  const dataCap = spec.totalCodewords - spec.ecPerBlock * spec.blocks;
  const bits: Array<number> = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataWords: Array<number> = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j]!;
    dataWords.push(v);
  }
  let padToggle = 0;
  while (dataWords.length < dataCap) {
    dataWords.push(padToggle % 2 === 0 ? 0xec : 0x11);
    padToggle += 1;
  }

  // Split evenly into blocks (some versions have 2 groups; for L v1..v9 all blocks are equal, v10 has 2+2).
  const shortLen = Math.floor(dataCap / spec.blocks);
  const longCount = dataCap % spec.blocks;
  const shortCount = spec.blocks - longCount;
  const dataBlocks: Array<ReadonlyArray<number>> = [];
  const ecBlocks: Array<ReadonlyArray<number>> = [];
  let offset = 0;
  for (let b = 0; b < spec.blocks; b += 1) {
    const len = b < shortCount ? shortLen : shortLen + 1;
    const chunk = dataWords.slice(offset, offset + len);
    offset += len;
    dataBlocks.push(chunk);
    ecBlocks.push(rsRemainder(chunk, spec.ecPerBlock));
  }

  const out: Array<number> = [];
  const maxBlockLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxBlockLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) out.push(block[i]!);
  }
  return out;
};

const formatBitsL = (mask: number): number => {
  const data = (0b01 << 3) | mask; // ECC Level L = 01
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if (((rem >> i) & 1) !== 0) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
};

const versionBits = (version: number): number => {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if (((rem >> i) & 1) !== 0) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
};

/** Builds a boolean QR matrix (true = dark module) for `text`. */
const buildQrMatrix = (text: string): ReadonlyArray<ReadonlyArray<boolean>> => {
  const bytes = new TextEncoder().encode(text);
  const spec = pickVersion(bytes.length);
  const size = spec.version * 4 + 17;
  const grid: Array<Array<boolean>> = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const reserved: Array<Array<boolean>> = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const setFixed = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r]![c] = dark;
    reserved[r]![c] = true;
  };

  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inside &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(r0 + dr, c0 + dc, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  for (const r of spec.align) {
    for (const c of spec.align) {
      if (reserved[r]![c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFixed(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info areas and dark module.
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      setFixed(8, i, false);
      setFixed(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFixed(8, size - 1 - i, false);
    setFixed(size - 1 - i, 8, false);
  }
  setFixed(size - 8, 8, true);

  if (spec.version >= 7) {
    const vb = versionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vb >> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFixed(a, b, bit);
      setFixed(b, a, bit);
    }
  }

  const codewords = encodeCodewords(bytes, spec);
  const mask = 0; // Checkerboard mask (r + c) % 2 === 0
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = col - dx;
        if (reserved[r]![c]) continue;
        const word = codewords[bitIdx >> 3] ?? 0;
        const rawBit = ((word >> (7 - (bitIdx & 7))) & 1) !== 0;
        bitIdx += 1;
        const masked = (r + c) % 2 === 0 ? !rawBit : rawBit;
        grid[r]![c] = masked;
      }
    }
    upward = !upward;
  }

  // Write format bits for Level L, Mask 0.
  const fb = formatBitsL(mask);
  const coordsA: ReadonlyArray<readonly [number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  const coordsB: ReadonlyArray<readonly [number, number]> = [
    [size - 1, 8],
    [size - 2, 8],
    [size - 3, 8],
    [size - 4, 8],
    [size - 5, 8],
    [size - 6, 8],
    [size - 7, 8],
    [8, size - 8],
    [8, size - 7],
    [8, size - 6],
    [8, size - 5],
    [8, size - 4],
    [8, size - 3],
    [8, size - 2],
    [8, size - 1],
  ];
  for (let i = 0; i < 15; i += 1) {
    const bit = ((fb >> (14 - i)) & 1) !== 0;
    const [ra, ca] = coordsA[i]!;
    const [rb, cb] = coordsB[i]!;
    grid[ra]![ca] = bit;
    grid[rb]![cb] = bit;
  }

  return grid;
};

/** Renders a QR matrix into compact UTF-8 half-block lines with a 2-module quiet zone. */
export const renderTerminalQr = (text: string): string => {
  const m = buildQrMatrix(text);
  const pad = 2;
  const full = m.length + pad * 2;
  const darkAt = (r: number, c: number): boolean => {
    const rr = r - pad;
    const cc = c - pad;
    return rr >= 0 && cc >= 0 && rr < m.length && cc < m.length ? m[rr]![cc]! : false;
  };
  const lines: Array<string> = [];
  for (let r = 0; r < full; r += 2) {
    let line = "";
    for (let c = 0; c < full; c += 1) {
      const top = darkAt(r, c);
      const bot = r + 1 < full ? darkAt(r + 1, c) : false;
      line += top && bot ? "█" : top ? "▀" : bot ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
};
