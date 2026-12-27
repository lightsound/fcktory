import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Clock, Duration, Effect, Option, Result } from "effect";
import type { CliError } from "effect/cli";
import { candidatesOf, messageOf, refuse } from "../spec/spec-parts.ts";
import type { RoleBinding } from "../ir/types.ts";
import { inline, oneLine } from "../surface/name.ts";
import { readDoPlan } from "./plan-store.ts";

/*
 * One account is used on one side at a time, this Mac or the cloud machine (docs/design/cloud-vm.md
 * §3-6). Everything begins on this Mac, so this is where it is kept, in <home>/cloud/accounts/:
 *   account-<vendor>.db   its row for each plan on the cloud machine that uses the account. A run here holds
 *                  SQLite's shared lock on it for as long as it goes on; to add a row takes all of
 *                  the lock, so there are never both. That lock goes with the process.
 *   starting.db    a plan there is being started: rows that seem to be over are left alone
 * There is no such folder until the first plan with an AI goes there, and nothing is asked before.
 */

/** The vendor's name: one contract with each. */
export type Account = string;

/** What can be told of the cloud machine without starting it. */
export interface CloudEye {
  /** Whether no plan can be going on there. */
  readonly isOff: Effect.Effect<boolean | { readonly unknown: string }>;
  /** The same of one plan, on a machine that is on. */
  readonly isOver: (planId: string) => Effect.Effect<boolean | { readonly unknown: string }>;
}

export interface Waiting {
  readonly eye: CloudEye;
  readonly tell: (line: string) => Effect.Effect<void>;
  /** The command that tries again, for when the time is over. */
  readonly again: string;
  readonly minutes?: number;
}

type Failing<A> = Effect.Effect<A, CliError.UserError>;

const WAIT_MINUTES = 60;
const folderOf = (home: string) => join(home, "cloud", "accounts");
const fileOf = (home: string, account: Account) =>
  join(folderOf(home), `account-${encodeURIComponent(account)}.db`);
const nameOf = (account: Account) => `${inline(account)} のアカウント`;
/** Before the first plan with an AI is sent there: from then on a run here takes its accounts. */
export const keepAccounts = (home: string): Failing<void> =>
  reading(folderOf(home), () => {
    mkdirSync(folderOf(home), { recursive: true, mode: 0o700 });
  });

/**
 * Every account that a run with this cast may use, a fallback's too. There is one for each vendor,
 * whatever name the settings give it: a run takes the login of its CLI, and that goes by no name.
 */
export const accountsOf = (cast: Readonly<Record<string, RoleBinding>>): ReadonlyArray<Account> =>
  [
    ...new Set(
      Object.values(cast).flatMap((binding) => candidatesOf(binding).map(({ vendor }) => vendor)),
    ),
  ].toSorted();

const isBusy = (error: unknown) => /database is locked/.test(messageOf(error));
const reading = <A>(file: string, body: () => A): Failing<A> =>
  Effect.try({
    try: body,
    catch: (error) =>
      refuse(
        `アカウントを使っている側の記録（${inline(file)}）を読み書きできません: ${oneLine(messageOf(error))}。クラウドの機械で計画が動いていないことを \`fcktory do cloud status <planId>\` で確かめ、この Mac の fcktory の仕事も終わってから、このファイルを消してください`,
        error,
      ),
  });

const open = (file: string, timeout = 5_000) => new DatabaseSync(file, { timeout });
const rowsOf = (db: DatabaseSync): ReadonlyArray<string> =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'cloud'").get() === undefined
    ? []
    : db
        .prepare("SELECT plan_id AS planId FROM cloud ORDER BY plan_id")
        .all()
        .map((row) => String(row.planId));

/** Begins with `how` and keeps it, or undefined when another holds what stands against it. */
const lock = (
  file: string,
  how: "BEGIN" | "BEGIN EXCLUSIVE",
  timeout?: number,
): DatabaseSync | undefined => {
  const db = open(file, timeout);
  try {
    db.exec(how);
    // A shared lock is only taken by reading.
    if (how === "BEGIN") rowsOf(db);
    return db;
  } catch (error) {
    db.close();
    if (isBusy(error)) return undefined;
    throw error;
  }
};
/**
 * What `look` finds in each account's record. One that cannot be read is no reason to pass over what
 * the others have, only to say so when they have nothing.
 */
const inEach = <A>(
  home: string,
  look: (db: DatabaseSync, account: Account) => A | undefined,
): Failing<ReadonlyArray<A>> =>
  Effect.gen(function* () {
    const folder = folderOf(home);
    const names = yield* reading(folder, () =>
      existsSync(folder) ? readdirSync(folder).filter((name) => /^account-.*\.db$/.test(name)) : [],
    );
    const found: Array<A> = [];
    let broken: CliError.UserError | undefined;
    for (const name of names) {
      const file = join(folder, name);
      const got = yield* Effect.result(
        reading(file, () => {
          const db = open(file);
          try {
            return look(db, decodeURIComponent(name.slice("account-".length, -3)));
          } finally {
            db.close();
          }
        }),
      );
      if (Result.isFailure(got)) broken = got.failure;
      else if (got.success !== undefined) found.push(got.success);
    }
    return found.length === 0 && broken !== undefined ? yield* Effect.fail(broken) : found;
  });
const deleteRows = (home: string, planId: string) =>
  inEach(home, (db, account) => {
    if (!rowsOf(db).includes(planId)) return undefined;
    db.prepare("DELETE FROM cloud WHERE plan_id = ?").run(planId);
    return account;
  });

/** While nothing is being started there, or undefined. */
const whileNoneStarts = <A>(home: string, body: Failing<A>): Failing<A | undefined> => {
  const file = join(folderOf(home), "starting.db");
  return Effect.acquireUseRelease(
    reading(file, () => lock(file, "BEGIN EXCLUSIVE", 0)),
    (db) => (db === undefined ? Effect.succeed(undefined) : body),
    (db) => Effect.sync(() => db?.close()),
  );
};

/** Lets go for those of `plans` that are not going on; why it could not be told of the others. */
export const letGoOfStopped = (
  home: string,
  plans: ReadonlyArray<string>,
  eye: CloudEye,
): Failing<string | undefined> =>
  Effect.gen(function* () {
    if (plans.length === 0) return undefined;
    const why = yield* whileNoneStarts(
      home,
      Effect.gen(function* () {
        const off = yield* eye.isOff;
        if (typeof off === "object") return off.unknown;
        let unknown = "";
        for (const planId of plans) {
          const over = off || (yield* eye.isOver(planId));
          if (typeof over === "object") unknown = over.unknown;
          else if (over) yield* deleteRows(home, planId);
        }
        return unknown;
      }),
    );
    return why === undefined ? "ほかの計画を始めているところです" : why || undefined;
  });

/**
 * Goes through `attempt` until it gives no reason to wait, or the time is over: that of a look which
 * takes long counts too, and what it finds after that starts nothing.
 */
const waitUntil = (
  attempt: Failing<string | undefined>,
  every: Duration.Input,
  { tell, again, minutes = WAIT_MINUTES }: Waiting,
): Failing<void> =>
  Effect.gen(function* () {
    const end = (yield* Clock.currentTimeMillis) + minutes * 60_000;
    const left = Effect.map(Clock.currentTimeMillis, (now) => end - now);
    const looking = Effect.sleep("10 seconds").pipe(
      Effect.andThen(tell("アカウントが空いているかを確かめています")),
      Effect.andThen(Effect.never),
    );
    let told = "";
    let because = "アカウントが空いているかを確かめられませんでした";
    for (;;) {
      const looked = yield* Effect.raceFirst(attempt, looking).pipe(
        Effect.timeoutOption(yield* left),
      );
      const rest = yield* left;
      if (Option.isSome(looked) && looked.value === undefined && rest > 0) return;
      because = Option.getOrUndefined(looked) ?? because;
      if (rest <= 0)
        return yield* refuse(
          `${because}。${minutes} 分待ちましたが空かなかったので、始めていません。後でもう一度 \`${again}\` を動かしてください`,
        );
      if (because !== told)
        yield* tell(
          `${because}。空くまで待って自動で始めます（最長 ${minutes} 分。やめるときは Ctrl-C）`,
        );
      told = because;
      yield* Effect.sleep(Math.min(Duration.toMillis(every), rest));
    }
  });

/** `body` once `attempt` holds what it needs; that is let go before each new try, and at the end. */
const holding = <A, E>(
  attempt: (held: Array<DatabaseSync>) => Failing<string | undefined>,
  every: Duration.Input,
  waiting: Waiting,
  body: Effect.Effect<A, E>,
): Effect.Effect<A, E | CliError.UserError> =>
  Effect.suspend(() => {
    const held: Array<DatabaseSync> = [];
    const drop = Effect.sync(() => {
      for (const db of held.splice(0)) db.close();
    });
    const once = Effect.tap(attempt(held), (because) =>
      because === undefined ? Effect.void : drop,
    );
    return waitUntil(once, every, waiting).pipe(Effect.andThen(body), Effect.ensuring(drop));
  });

/** `body` as a run on this Mac, with the accounts its own until it ends. */
export const usingHere = <A, E>(
  home: string,
  accounts: ReadonlyArray<Account>,
  waiting: Waiting,
  body: Effect.Effect<A, E>,
): Effect.Effect<A, E | CliError.UserError> => {
  if (accounts.length === 0) return body;
  const attempt = (held: Array<DatabaseSync>) =>
    Effect.gen(function* () {
      // Its records are made here too when they are not there: they may be meanwhile.
      if (!existsSync(folderOf(home))) return undefined;
      for (const account of accounts) {
        const file = fileOf(home, account);
        // Looked at again at once when all that stood there is over.
        for (let looked = false; ; looked = true) {
          const db = yield* reading(file, () => lock(file, "BEGIN"));
          if (db === undefined) return `${nameOf(account)}の記録を、ほかの命令が書いています`;
          const plans = yield* reading(file, () => rowsOf(db));
          if (plans.length === 0) {
            held.push(db);
            break;
          }
          db.close();
          const because = `${nameOf(account)}を、クラウドの機械の計画 ${plans.map(inline).join("、")} が使っています`;
          if (looked) return because;
          const why = yield* letGoOfStopped(home, plans, waiting.eye);
          if (why !== undefined)
            return `${because}（いまも動いているかは確かめられません: ${why}。動いていないと分かっているなら \`fcktory do cloud free ${plans[0]}\` で放せます）`;
        }
      }
      return undefined;
    });
  return holding(attempt, "1 minute", waiting, body);
};

/** The plans that a process on this Mac drives now and that may use it; also one that began before the records. */
const plansHere = (home: string, account: Account): Failing<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const file = join(home, "state", "control", "factory.db");
    const runs = yield* Effect.try({
      try: () => {
        if (!existsSync(file)) return [];
        const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
        try {
          return db
            .prepare("SELECT run_id AS runId FROM drive_leases WHERE expires_at > ?")
            .all(Date.now())
            .map((row) => String(row.runId));
        } finally {
          db.close();
        }
      },
      catch: (error) =>
        refuse(`この Mac で動いている計画を調べられません: ${oneLine(messageOf(error))}`, error),
    });
    const using: Array<string> = [];
    for (const planId of runs.filter((id) => id.startsWith("run-p-")).map((id) => id.slice(4))) {
      const plan = yield* Effect.result(readDoPlan(home, planId));
      // One that cannot be read may use anything.
      const accounts = Result.isSuccess(plan) ? accountsOf(plan.success.spec.cast) : [account];
      if (accounts.includes(account)) using.push(planId);
    }
    return using;
  });

/**
 * `body`, which starts the plan on the cloud machine, once no run here uses its accounts. They are
 * the plan's from then on, whatever comes of `body`, until `letGoOfStopped` finds that it is over.
 */
export const startingThere = <A, E>(
  home: string,
  planId: string,
  accounts: ReadonlyArray<Account>,
  waiting: Waiting,
  body: Effect.Effect<A, E>,
): Effect.Effect<A, E | CliError.UserError> => {
  if (accounts.length === 0) return body;
  const attempt = (held: Array<DatabaseSync>) =>
    Effect.gen(function* () {
      yield* keepAccounts(home);
      const starting = join(folderOf(home), "starting.db");
      const mark = yield* reading(starting, () => lock(starting, "BEGIN"));
      if (mark === undefined) return "アカウントの記録を、ほかの命令が調べています";
      held.push(mark);
      const taken: Array<DatabaseSync> = [];
      return yield* Effect.gen(function* () {
        for (const account of accounts) {
          const file = fileOf(home, account);
          const db = yield* reading(file, () => lock(file, "BEGIN EXCLUSIVE", 0));
          if (db !== undefined) taken.push(db);
          const plans = yield* plansHere(home, account);
          if (db === undefined || plans.length > 0)
            return `${nameOf(account)}を、この Mac の${plans.length === 0 ? "計画" : `計画 ${plans.map(inline).join("、")}`} が使っています`;
        }
        for (const [n, db] of taken.entries())
          yield* reading(fileOf(home, accounts[n]!), () => {
            db.exec("CREATE TABLE IF NOT EXISTS cloud (plan_id TEXT PRIMARY KEY) STRICT");
            db.prepare("INSERT OR IGNORE INTO cloud VALUES (?)").run(planId);
            db.exec("COMMIT");
          });
        return undefined;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const db of taken) db.close();
          }),
        ),
      );
    });
  return holding(attempt, "5 seconds", waiting, body);
};

/** The accounts that the plan on the cloud machine has. */
export const heldThere = (home: string, planId: string): Failing<ReadonlyArray<Account>> =>
  inEach(home, (db, account) => (rowsOf(db).includes(planId) ? account : undefined));

/** By the owner's word, without asking the machine. */
export const letGo = (home: string, planId: string): Failing<void> =>
  Effect.gen(function* () {
    if ((yield* whileNoneStarts(home, deleteRows(home, planId))) === undefined)
      return yield* refuse("計画を始めているところなので、放せません。終わってからもう一度どうぞ");
  });
