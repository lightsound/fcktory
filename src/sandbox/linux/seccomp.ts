/**
 * A classic-BPF seccomp filter for `bwrap --seccomp 3` (docs/design/m2-sandbox.md §3),
 * built in TypeScript so no C helper ships. Denies `ptrace`, `process_vm_*`,
 * `io_uring_*`, the kernel keyring and `socket(AF_VSOCK)` with EPERM; kills any
 * other syscall ABI (including x32). `AF_UNIX` and everything else stay allowed.
 */
const LD_ABS_W = 0x20;
const JEQ = 0x15;
const JGE = 0x35;
const RET = 0x06;

const RET_KILL_PROCESS = 0x80000000;
const RET_ALLOW = 0x7fff0000;
const RET_EPERM = 0x00050001;

const OFFSET_NR = 0;
const OFFSET_ARCH = 4;
const OFFSET_ARG0 = 16;
const AF_VSOCK = 40;
const X32_BIT = 0x40000000;

const TABLES = {
  aarch64: {
    audit: 0xc00000b7,
    socket: 198,
    denied: [117, 270, 271, 425, 426, 427, 219, 217, 218],
  },
  x86_64: {
    audit: 0xc000003e,
    socket: 41,
    denied: [101, 310, 311, 425, 426, 427, 250, 248, 249],
  },
} as const;

/** Jump targets in the tail of the program, which every check falls through to. */
type Target = "next" | "allow" | "eperm" | "kill";
type Step = readonly [code: number, jt: Target, jf: Target, k: number];

const TAIL: ReadonlyArray<readonly [Target, number]> = [
  ["allow", RET_ALLOW],
  ["eperm", RET_EPERM],
  ["kill", RET_KILL_PROCESS],
];

export const buildSeccompFilter = (arch: "aarch64" | "x86_64"): Uint8Array => {
  const table = TABLES[arch];
  const checks: Array<Step> = [];
  if (arch === "x86_64") checks.push([JGE, "kill", "next", X32_BIT]);
  for (const nr of table.denied) checks.push([JEQ, "eperm", "next", nr]);
  checks.push(
    [JEQ, "next", "allow", table.socket],
    [LD_ABS_W, "next", "next", OFFSET_ARG0],
    [JEQ, "eperm", "allow", AF_VSOCK],
  );
  const head = 4;
  const tailAt = new Map(TAIL.map(([target], i) => [target, head + checks.length + i]));
  const offset = (target: Target, at: number) =>
    // mutator-disable-next-line ConditionalExpression: equivalent — "next" has no tail entry, so the other arm is NaN, which setUint8 writes as 0
    target === "next" ? 0 : tailAt.get(target)! - at - 1;
  const program: ReadonlyArray<readonly [number, number, number, number]> = [
    [LD_ABS_W, 0, 0, OFFSET_ARCH],
    [JEQ, 1, 0, table.audit],
    [RET, 0, 0, RET_KILL_PROCESS],
    [LD_ABS_W, 0, 0, OFFSET_NR],
    ...checks.map(
      ([code, jt, jf, k], i) => [code, offset(jt, head + i), offset(jf, head + i), k] as const,
    ),
    ...TAIL.map(([, k]) => [RET, 0, 0, k] as const),
  ];
  const bytes = new Uint8Array(program.length * 8);
  const view = new DataView(bytes.buffer);
  program.forEach(([code, jt, jf, k], i) => {
    view.setUint16(i * 8, code, true);
    view.setUint8(i * 8 + 2, jt);
    view.setUint8(i * 8 + 3, jf);
    view.setUint32(i * 8 + 4, k, true);
  });
  return bytes;
};
