import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const LOGIN_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_SESSIONS = 32;

/** Who is logged in: the hash of each cookie, and until when. */
interface SessionStore {
  readonly add: (hash: string, expiresAt: number, now: number) => void;
  /** `undefined` for one that is not there, or cannot be told to be. */
  readonly expiryOf: (hash: string) => number | undefined;
  readonly remove: (hash: string) => void;
}

interface SessionConfig {
  readonly port: number;
  /** As `publicHostOf` gives it. */
  readonly publicHost?: string;
  /** The folder of the logins, made with the first one. */
  readonly sessionStorePath?: string;
  readonly loginTtlMs?: number;
  readonly sessionTtlMs?: number;
  readonly now?: () => number;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const sameSecret = (given: string | undefined, expected: string): boolean => {
  if (given === undefined || given.length === 0) return false;
  return timingSafeEqual(
    createHash("sha256").update(given).digest(),
    createHash("sha256").update(expected).digest(),
  );
};

/** The logins that go when another one comes: the expired, and the first to expire beyond the bound. */
const surplus = (
  others: ReadonlyArray<readonly [hash: string, expiresAt: number]>,
  now: number,
): ReadonlyArray<string> => {
  const live = others.filter(([, expiresAt]) => expiresAt > now);
  const beyond = live.toSorted((a, b) => b[1] - a[1]).slice(MAX_SESSIONS - 1);
  return [...others.filter(([, expiresAt]) => expiresAt <= now), ...beyond].map(([hash]) => hash);
};

const memoryStore = (): SessionStore => {
  const logins = new Map<string, number>();
  return {
    add: (hash, expiresAt, now) => {
      for (const old of surplus([...logins], now)) logins.delete(old);
      logins.set(hash, expiresAt);
    },
    expiryOf: (hash) => logins.get(hash),
    remove: (hash) => void logins.delete(hash),
  };
};

/** Whether there is a folder at `path` itself, not somewhere a symlink there leads. */
const isFolder = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The expiry in the plain file at `path`; whatever else is there is no login. */
const readExpiry = (path: string): number | undefined => {
  let fd: number | undefined;
  try {
    // Never through a symlink, and never waiting for what is no file.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const bytes = Buffer.alloc(32);
    const text = bytes.toString("utf8", 0, readSync(fd, bytes));
    return /^\d{1,15}\n?$/.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * One file for each login, named by its hash. Nothing is read to be written back, so processes on
 * the same folder need no lock: none can undo what another one added or removed.
 */
const folderStore = (dir: string): SessionStore => ({
  add: (hash, expiresAt, now) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isFolder(dir)) throw new Error(`no folder: ${dir}`);
    chmodSync(dir, 0o700);
    const file = join(dir, hash);
    try {
      writeFileSync(file, `${expiresAt}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    try {
      const others = readdirSync(dir).flatMap((name) => {
        // One without an expiry may be a login that another process is writing just now.
        const until = name === hash ? undefined : readExpiry(join(dir, name));
        return until === undefined ? [] : [[name, until] as const];
      });
      for (const old of surplus(others, now)) rmSync(join(dir, old), { force: true });
    } catch {
      // What could not be tidied away goes with a later login.
    }
  },
  expiryOf: (hash) => (isFolder(dir) ? readExpiry(join(dir, hash)) : undefined),
  remove: (hash) => {
    if (isFolder(dir)) rmSync(join(dir, hash), { force: true });
  },
});

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);

/** `raw` as the browser sends it in `Host`; `undefined` when it is no plain host name. */
export const publicHostOf = (raw: string): string | undefined => {
  const name = raw.toLowerCase();
  return name.length <= 253 && HOST_NAME.test(name) ? name : undefined;
};

/**
 * Deletes persisted viewer sessions (used by `fcktory ui --logout-all`), and says whether there
 * were any. The folder stays, for a login that is being written; a symlink in its place goes, and
 * nothing where it leads. `<path>.json` is the list that was used before.
 */
export const clearStoredSessions = (sessionStorePath: string): boolean => {
  const found = [
    `${sessionStorePath}.json`,
    ...(isFolder(sessionStorePath)
      ? readdirSync(sessionStorePath).map((name) => join(sessionStorePath, name))
      : [sessionStorePath]),
  ].filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false);
  for (const path of found) rmSync(path, { force: true });
  return found.length > 0;
};

/** Parses a `Cookie` header into a plain key-value map. */
const parseCookies = (header: string | undefined): Readonly<Record<string, string>> => {
  if (header === undefined || header.trim() === "") return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key.length > 0) out[key] = val;
  }
  return out;
};

export const viewerSecurityHeaders = (extra?: Readonly<Record<string, string>>) => ({
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  ...extra,
});

export interface ViewerSessionManager {
  readonly cookieName: string;
  readonly loginToken: string;
  readonly loginExpiresAt: number;
  readonly allowedHosts: ReadonlySet<string>;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly isAllowedHost: (host: string | undefined) => boolean;
  readonly isAllowedOrigin: (origin: string | undefined) => boolean;
  readonly redeemLoginToken: (token: string | undefined) => {
    readonly ok: boolean;
    readonly reason?: "expired" | "used" | "invalid" | "unwritable";
    readonly cookieHeader?: string;
    readonly sessionToken?: string;
  };
  readonly isAuthenticated: (cookieHeader: string | undefined) => boolean;
  readonly revokeSession: (cookieHeader: string | undefined) => string;
}

/**
 * Single-owner cookie session manager for `fcktory ui` (m5-viewer-plan.md §4).
 *
 * - One-time login token is carried in `/login#<token>` so link previews never consume it.
 * - Cookie name includes the port (`fck_view_<port>`) so multiple instances stay isolated.
 * - Each login is a file of mode `0600`: its name the SHA-256 hash, its content the expiry.
 * - These files alone say who is logged in: they are read for every decision, so that what another
 *   server on them, or `--logout-all`, takes back is over here too. Without a folder: this memory.
 */
export const createViewerSessions = (config: SessionConfig): ViewerSessionManager => {
  const now = config.now ?? (() => Date.now());
  const loginTtlMs = config.loginTtlMs ?? LOGIN_TTL_MS;
  const sessionTtlMs = config.sessionTtlMs ?? SESSION_TTL_MS;
  const cookieName = `fck_view_${config.port}`;
  const loginToken = randomBytes(24).toString("hex");
  const loginExpiresAt = now() + loginTtlMs;
  let loginUsed = false;

  const allowedHosts = new Set<string>([
    `127.0.0.1:${config.port}`,
    `localhost:${config.port}`,
    ...(config.publicHost === undefined ? [] : [config.publicHost]),
  ]);

  const allowedOrigins = new Set<string>([
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
    ...(config.publicHost === undefined ? [] : [`https://${config.publicHost}`]),
  ]);

  const store =
    config.sessionStorePath === undefined ? memoryStore() : folderStore(config.sessionStorePath);

  const formatCookie = (value: string, maxAgeSec: number, secure: boolean): string =>
    [
      `${cookieName}=${value}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/",
      `Max-Age=${maxAgeSec}`,
      ...(secure ? ["Secure"] : []),
    ].join("; ");

  const secureCookie = config.publicHost !== undefined;

  return {
    cookieName,
    loginToken,
    loginExpiresAt,
    allowedHosts,
    allowedOrigins,
    isAllowedHost: (host) => host !== undefined && allowedHosts.has(host),
    isAllowedOrigin: (origin) => origin !== undefined && allowedOrigins.has(origin),
    redeemLoginToken: (token) => {
      if (loginUsed) return { ok: false, reason: "used" };
      if (now() > loginExpiresAt) return { ok: false, reason: "expired" };
      if (!sameSecret(token, loginToken)) return { ok: false, reason: "invalid" };
      const sessionToken = randomBytes(24).toString("hex");
      const at = now();
      try {
        store.add(sha256Hex(sessionToken), at + sessionTtlMs, at);
      } catch {
        return { ok: false, reason: "unwritable" };
      }
      // Only now: a login that was not written down leaves the link good.
      loginUsed = true;
      return {
        ok: true,
        sessionToken,
        cookieHeader: formatCookie(sessionToken, Math.floor(sessionTtlMs / 1000), secureCookie),
      };
    },
    isAuthenticated: (cookieHeader) => {
      const raw = parseCookies(cookieHeader)[cookieName];
      if (raw === undefined || raw.length === 0) return false;
      const expiresAt = store.expiryOf(sha256Hex(raw));
      return expiresAt !== undefined && expiresAt > now();
    },
    revokeSession: (cookieHeader) => {
      const raw = parseCookies(cookieHeader)[cookieName];
      if (raw !== undefined && raw.length > 0) store.remove(sha256Hex(raw));
      return formatCookie("", 0, secureCookie);
    },
  };
};

/** Self-contained login HTML page (no external resources; reads `#<token>` and POSTs `/login`). */
export const LOGIN_PAGE_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>fcktory ui — ログイン</title>
<style>
  :root{color-scheme:light;--ink:#1c252e;--sub:#55616c;--line:#cfd5d6;--bg:#eef1f0;--card:#fff;--ok:#2c7355;--no:#b4412f}
  *{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:20px;font:15px/1.6 "Hiragino Sans","Noto Sans JP",system-ui,sans-serif;background:var(--bg);color:var(--ink)}
  .box{width:min(420px,100%);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px 26px;box-shadow:0 8px 24px #0001}
  h1{margin:0 0 8px;font-size:19px}p{margin:0 0 16px;color:var(--sub);font-size:14px}
  button{width:100%;min-height:44px;border-radius:8px;border:1px solid var(--ink);background:var(--ink);color:#fff;font:inherit;font-weight:600;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  .msg{margin-top:12px;font-size:13.5px;min-height:1.4em}.msg.err{color:var(--no)}.msg.ok{color:var(--ok)}
</style>
</head>
<body>
  <main class="box">
    <h1>fcktory 実行ビューア</h1>
    <p>閲覧専用の画面にログインします。端末に表示された一度きりのリンクから開いてください。</p>
    <button id="go" type="button">ログインして開く</button>
    <div id="msg" class="msg" role="status"></div>
  </main>
  <script src="/login.js"></script>
</body>
</html>`;

/** What `/` says to who is not logged in: where the way in is, and nothing of what is inside. */
export const NOT_LOGGED_IN_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>fcktory ui — ログインが必要</title>
</head>
<body style="font-family:system-ui,sans-serif;padding:24px">
  <h1>ログインが必要です</h1>
  <p>端末に出たログインのリンクから開いてください。</p>
</body>
</html>`;

export const LOGIN_PAGE_JS = `(() => {
  const btn = document.getElementById("go");
  const msg = document.getElementById("msg");
  const token = location.hash.startsWith("#") ? location.hash.slice(1).trim() : "";
  if (token) history.replaceState(null, "", "/login");
  if (!token) {
    btn.disabled = true;
    msg.className = "msg err";
    msg.textContent = "ログイン用の合言葉が見つかりません。端末に出たリンクから開き直してください。";
    return;
  }
  const submit = async () => {
    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "確認しています…";
    try {
      const res = await fetch("/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.ok) {
        msg.className = "msg ok";
        msg.textContent = "ログインしました。画面へ移動します…";
        location.assign("/");
        return;
      }
      msg.className = "msg err";
      msg.textContent = res.status === 401
        ? "このリンクは使用済みか期限切れです。fcktory ui を起動し直してください。"
        : res.status === 500
          ? "ログインを記録できませんでした。もう一度押してください。"
          : "ログインに失敗しました（" + res.status + "）。";
      btn.disabled = res.status !== 500;
    } catch {
      msg.className = "msg err";
      msg.textContent = "サーバーに接続できませんでした。";
      btn.disabled = false;
    }
  };
  btn.addEventListener("click", submit);
})();`;
