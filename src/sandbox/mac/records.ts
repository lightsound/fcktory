/**
 * Mac boxes have no service manager, so the driver records each box's
 * process group leader with its start time; `sweep` kills a group only if that
 * very process is still alive (a reused pid has another start time).
 */
interface BoxRecord {
  readonly id: string;
  readonly pid: number;
  readonly started: string;
  /** The generation of the controller that opened the box (`controllerGeneration`). */
  readonly owner?: string;
  /** The box's temporary directory, removed with it. */
  readonly tmp?: string;
}

export const parseRecord = (text: string): BoxRecord | undefined => {
  try {
    const value = JSON.parse(text) as Partial<BoxRecord> | null;
    if (
      value === null ||
      typeof value.id !== "string" ||
      !Number.isSafeInteger(value.pid) ||
      (value.pid ?? 0) < 2 ||
      typeof value.started !== "string" ||
      value.started === "" ||
      (value.owner !== undefined && typeof value.owner !== "string") ||
      (value.tmp !== undefined && typeof value.tmp !== "string")
    ) {
      return undefined;
    }
    return {
      id: value.id,
      pid: value.pid!,
      started: value.started,
      ...(value.owner === undefined ? {} : { owner: value.owner }),
      ...(value.tmp === undefined ? {} : { tmp: value.tmp }),
    };
    // mutator-disable-next-line BlockStatement: equivalent — an empty catch also returns undefined
  } catch {
    return undefined;
  }
};

/** The group leaders still alive as the recorded process (`startOf` reads `ps -o lstart=`). */
export const staleGroups = (
  records: ReadonlyArray<BoxRecord>,
  startOf: (pid: number) => string | undefined,
): ReadonlyArray<number> =>
  records.filter((record) => startOf(record.pid) === record.started).map((record) => record.pid);

/**
 * The boxes that may still run: their process group is there, and its leader, when there is
 * one, is the recorded process (a reused pid has another start time).
 */
export const runningBoxes = (
  records: ReadonlyArray<BoxRecord>,
  startOf: (pid: number) => string | undefined,
  groupExists: (pid: number) => boolean,
): ReadonlyArray<string> =>
  records
    .filter(({ pid, started }) => groupExists(pid) && (startOf(pid) ?? started) === started)
    .map(({ id }) => id);

// The generation (`controllerGeneration`) and the box's id, as `validateSpec` lets it be.
const RECORD = String.raw`[0-9a-f]{16}-[a-z0-9][a-z0-9-]{0,31}\.json`;
const RECORD_NAME = new RegExp(`^${RECORD}$`);
const PARTIAL_NAME = new RegExp(String.raw`^\.${RECORD}\.[0-9a-f]{12}$`);

/** Whether the driver writes a record under this name: `<generation>-<box id>.json`. */
export const isRecordName = (name: string): boolean => RECORD_NAME.test(name);

/** Whether it is a record's name while it is still being written: `.<record>.<12 hex digits>`. */
export const isPartialName = (name: string): boolean => PARTIAL_NAME.test(name);
