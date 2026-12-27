"""Logs codex in on the Linux machine, in the factory's lasting HOME, as fck-control. Started by
codex-login.sh, which talks to it in lines: `ALREADY`, or `URL <address>` and `CODE <one-time code>`
and then `SAVED`; or `FAILED <why>`, never in codex's own words. The login itself is not read. It
gives up when its stdin ends: whoever started it is gone.

It holds the lock that a run holds (src/sandbox/ai/home.ts `holdHome`), so no box is in the HOME
and none starts meanwhile.

argv: <codex> <HOME> <the locks' directory> <again|once> <the words that run a command as the HOME's owner...>
"""
import hashlib, os, re, select, sqlite3, subprocess, sys, time

codex, home, locks, again = sys.argv[1:5]
owner = sys.argv[5:]
LOGIN = [*owner, "env", "-i", "HOME=" + home, "CODEX_HOME=" + home, "PATH=/usr/bin:/bin"]
ESCAPES = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\r")
URL = re.compile(rb"https://auth\.openai\.com/[A-Za-z0-9/_.?=&%-]+(?=\s)")
CODE = re.compile(rb"(?<!\S)[A-Z0-9]{4,5}-[A-Z0-9]{4,5}(?=\s)")
BOX = re.compile(r"^\s*fck-box-(?:[0-9a-f]{16}-)?([a-z0-9][a-z0-9-]{0,31})\.service\s", re.M)
# The mark says that the HOME is the factory's; the file store keeps the login in it. The first run
# replaces config.toml (docs/design/m4-adapters.md §4). A link in its place is not followed.
PREPARE = """umask 077; cd "$1" && touch .fcktory-codex-home && rm -f config.toml &&
printf 'cli_auth_credentials_store = "file"\\nforced_login_method = "chatgpt"\\n' > config.toml"""


def say(line):
    print(line, flush=True)


def run(argv):
    return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=60)


def logged_in():
    return b"Logged in using ChatGPT" in run([*LOGIN, codex, "login", "status"]).stdout


def stop_login():
    """One left waiting: it runs as the HOME's owner, whom this user cannot signal itself."""
    run([*owner, "pkill", "-KILL", "-f", codex.replace(".", "[.]") + " login --device-aut[h]"])


def last_box_gone(noted):
    try:
        with open(noted) as file:
            last = file.read()
    except FileNotFoundError:
        return True
    uid = os.stat(home).st_uid
    listed = subprocess.run(
        [*owner, "env", "XDG_RUNTIME_DIR=/run/user/%d" % uid, "systemctl", "--user", "list-units",
         "--all", "--plain", "--no-legend", "fck-box-*"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=60)
    return listed.returncode == 0 and last not in BOX.findall(listed.stdout)


def login():
    process = subprocess.Popen([*owner, "timeout", "900", *LOGIN[len(owner):], codex, "login", "--device-auth"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    raw, told, end = b"", False, time.monotonic() + 930
    out = process.stdout.fileno()
    while time.monotonic() < end:
        ready = select.select([out, 0], [], [], 5)[0]
        if 0 in ready and not os.read(0, 4096):
            return "nobody waits for it any more"
        if out not in ready:
            continue
        got = os.read(out, 65536)
        if not got:
            break
        raw += got
        text = ESCAPES.sub(b"", raw)
        url, code = URL.search(text), CODE.search(text)
        if url and code and not told:
            told = True
            say("URL " + url.group().decode())
            say("CODE " + code.group().decode())
    else:
        return "it was not approved"
    # How this login ended: an older one may still be there, and good.
    if process.wait() == 0 and logged_in():
        return None
    return "it was not approved" if told else "codex gave no address"


def main():
    at = os.stat(home)
    name = hashlib.sha256(b"%d:%d" % (at.st_dev, at.st_ino)).hexdigest()[:32]
    os.makedirs(locks, mode=0o700, exist_ok=True)
    lock = os.path.join(locks, name + ".lock")
    held = sqlite3.connect(lock, timeout=0, isolation_level=None)
    try:
        held.execute("BEGIN EXCLUSIVE")
    except sqlite3.OperationalError:
        return say("FAILED codex is working")
    if not last_box_gone(lock + ".box"):
        return say("FAILED codex is working")
    if again != "again" and logged_in():
        return say("ALREADY")
    stop_login()
    if run([*owner, "sh", "-c", PREPARE, "home", home]).returncode != 0:
        return say("FAILED its HOME cannot be prepared")
    try:
        why = login()
    finally:
        stop_login()
    say("SAVED" if why is None else "FAILED " + why)


main()
