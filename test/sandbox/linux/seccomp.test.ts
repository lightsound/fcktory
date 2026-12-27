import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { buildSeccompFilter } from "../../../src/sandbox/linux/seccomp.ts";

const KILL = 0x80000000;
const ALLOW = 0x7fff0000;
const EPERM = 0x00050001;
const ARCH = { aarch64: 0xc00000b7, x86_64: 0xc000003e } as const;

/** A classic-BPF interpreter for the instructions a seccomp filter may use here. */
const run = (
  filter: Uint8Array,
  data: { arch: number; nr: number; args: ReadonlyArray<number> },
) => {
  expect(filter.length % 8).toBe(0);
  const view = new DataView(filter.buffer, filter.byteOffset, filter.byteLength);
  const words = new DataView(new ArrayBuffer(64));
  words.setUint32(0, data.nr, true);
  words.setUint32(4, data.arch, true);
  data.args.forEach((arg, i) => words.setUint32(16 + i * 8, arg, true));
  let acc = 0;
  for (let pc = 0, steps = 0; steps < 1000; steps += 1) {
    expect(pc * 8).toBeLessThan(filter.length);
    const code = view.getUint16(pc * 8, true);
    const jt = view.getUint8(pc * 8 + 2);
    const jf = view.getUint8(pc * 8 + 3);
    const k = view.getUint32(pc * 8 + 4, true);
    if (code === 0x20) {
      acc = words.getUint32(k, true);
      pc += 1;
    } else if (code === 0x15) pc += 1 + (acc === k ? jt : jf);
    else if (code === 0x35) pc += 1 + (acc >>> 0 >= k ? jt : jf);
    else if (code === 0x06) return k;
    else throw new Error(`unexpected opcode ${code.toString(16)} at ${pc}`);
  }
  throw new Error("filter did not return");
};

const DENIED = {
  aarch64: {
    ptrace: 117,
    process_vm_readv: 270,
    process_vm_writev: 271,
    io_uring_setup: 425,
    io_uring_enter: 426,
    io_uring_register: 427,
    keyctl: 219,
    add_key: 217,
    request_key: 218,
  },
  x86_64: {
    ptrace: 101,
    process_vm_readv: 310,
    process_vm_writev: 311,
    io_uring_setup: 425,
    io_uring_enter: 426,
    io_uring_register: 427,
    keyctl: 250,
    add_key: 248,
    request_key: 249,
  },
} as const;
const SOCKET = { aarch64: 198, x86_64: 41 } as const;

describe.each(["aarch64", "x86_64"] as const)("buildSeccompFilter(%s)", (arch) => {
  /** Built inside each test, so a broken builder fails that test rather than the whole file. */
  const call = (nr: number, args: ReadonlyArray<number> = []) =>
    run(buildSeccompFilter(arch), { arch: ARCH[arch], nr, args });

  it.each(Object.entries(DENIED[arch]))("refuses %s with EPERM", (_, nr) => {
    expect(call(nr)).toBe(EPERM);
  });

  it("refuses socket(AF_VSOCK) and allows other families", () => {
    expect(call(SOCKET[arch], [40, 1, 0])).toBe(EPERM);
    for (const family of [1, 2, 10, 16, 39, 41])
      expect(call(SOCKET[arch], [family, 1, 0])).toBe(ALLOW);
  });

  it("allows every other syscall", () => {
    const denied = new Set<number>([...Object.values(DENIED[arch]), SOCKET[arch]]);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0x3fffffff }), (nr) => {
        fc.pre(!denied.has(nr));
        expect(call(nr, [40])).toBe(ALLOW);
      }),
    );
    for (const nr of [0, 1, 56, 57, 63, 64, 221, 59, 435, 424, 428]) {
      if (!denied.has(nr)) expect(call(nr)).toBe(ALLOW);
    }
  });

  it("kills a process calling in through any other architecture", () => {
    for (const other of [0, 0x40000003, 0xc000003e, 0xc00000b7, 0x4000003e].filter(
      (a) => a !== ARCH[arch],
    )) {
      expect(run(buildSeccompFilter(arch), { arch: other, nr: 0, args: [] })).toBe(KILL);
    }
  });
});

describe("x32 on x86_64", () => {
  it("kills syscalls with the x32 bit and keeps the bit boundary exact", () => {
    const filter = buildSeccompFilter("x86_64");
    const call = (nr: number) => run(filter, { arch: ARCH.x86_64, nr, args: [] });
    expect(call(0x40000000)).toBe(KILL);
    expect(call(0x40000000 + 101)).toBe(KILL);
    expect(call(0x3fffffff)).toBe(ALLOW);
  });

  it("leaves aarch64 numbers above 0x40000000 to the kernel", () => {
    const filter = buildSeccompFilter("aarch64");
    expect(run(filter, { arch: ARCH.aarch64, nr: 0x40000000, args: [] })).toBe(ALLOW);
  });
});
