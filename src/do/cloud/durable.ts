import {
  closeSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const flush = (path: string): void => {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** What another wrote, and its name, on the disk when it returns. */
export const settle = (file: string): void => {
  flush(file);
  flush(dirname(file));
  flush(dirname(dirname(file)));
};

/** On the disk when it returns: the machine may lose its power after any answer. */
export const writeDurably = (file: string, text: string): void => {
  const at = `${file}.${process.pid}.new`;
  writeFileSync(at, text, { mode: 0o600 });
  flush(at);
  renameSync(at, file);
  settle(file);
};

/** Whether it is there; that it cannot be told is an error, and never taken for a no. */
export const isThere = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false }) !== undefined;

/** What the first `bytes` of a text begin with, without the character that the cut goes through. */
export const textUpTo = (all: Buffer, bytes: number): string =>
  all.length <= bytes
    ? all.toString("utf8")
    : new TextDecoder("utf-8", { ignoreBOM: true }).decode(all.subarray(0, bytes), {
        stream: true,
      });

/** At most `bytes` of a file, from its start or up to its end, and whether there is more. */
export const partOf = (
  file: string,
  bytes: number,
  from: "start" | "end",
): { readonly text: string; readonly size: number; readonly cut: boolean } => {
  const fd = openSync(file, "r");
  try {
    const { size } = statSync(file);
    const part = Buffer.alloc(Math.min(size, bytes));
    const read = readSync(fd, part, 0, part.length, from === "start" ? 0 : size - part.length);
    const cut = read < size;
    // One byte that is no part of it, for a cut to be known as one.
    const text =
      cut && from === "start"
        ? textUpTo(Buffer.concat([part.subarray(0, read), Buffer.alloc(1)]), read)
        : part.subarray(0, read).toString("utf8");
    return { text, size, cut };
  } finally {
    closeSync(fd);
  }
};
