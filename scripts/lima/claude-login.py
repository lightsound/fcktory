"""Runs `claude setup-token` on the Linux machine as fck-control and keeps the token it prints,
which reaches neither a screen, a command line nor a log. Started by claude-token.sh, which talks
to it in lines: it says `URL <address>`, reads the browser's code from stdin, and says `SAVED <n>`
or `FAILED <why>`, never in claude's own words: they may hold the code or a part of the token.

argv: <claude> <where the token goes>
"""
import os, pty, re, select, shutil, signal, struct, sys, tempfile, time
import fcntl, termios

claude, dest = sys.argv[1:3]
ESCAPES = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[\[(][0-9;?<>=]*[ -/]*[@-~]|\x1b[=>78]")
URL = re.compile(rb"https://[^\s\x00-\x1f\x7f\x1b]*oauth/authorize\?[^\s\x00-\x1f\x7f\x1b]+")
TOKEN = re.compile(rb"sk-ant-oat[A-Za-z0-9_-]{30,190}(?![A-Za-z0-9_-])")

# claude then waits for Enter to try again: nothing more comes.
REFUSED = re.compile(rb"OAuth error:[^\r\n]*[\r\n]")


def say(line):
    print(line, flush=True)


home = tempfile.mkdtemp()
pid, fd = pty.fork()
if pid == 0:
    # So wide that neither the address nor the token is broken into lines.
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 2000, 0, 0))
    os.chdir(home)
    os.execve(claude, [claude, "setup-token"], {
        "HOME": home, "PATH": "/usr/bin:/bin", "TERM": "xterm-256color", "LANG": "C.UTF-8",
        "DISABLE_AUTOUPDATER": "1", "BROWSER": "/bin/true"})
raw = b""


def read_until(pattern, seconds):
    """The first match in what claude printed from now on; None when it ended or took too long."""
    global raw
    end = time.monotonic() + seconds
    ended = False
    while True:
        text = ESCAPES.sub(b"\n", raw)
        found = pattern.search(text)
        # What ends the output may still be going on.
        if found and (ended or found.end() < len(text)):
            return found.group()
        left = end - time.monotonic()
        if ended or left <= 0:
            return None
        if select.select([fd], [], [], min(left, 1))[0]:
            try:
                got = os.read(fd, 65536)
            except OSError:
                got = b""
            ended = not got
            raw += got


def main():
    global raw
    url = read_until(URL, 60)
    if url is None:
        return say("FAILED claude gave no address")
    say("URL " + url.decode())
    code = sys.stdin.readline().strip()
    if not code:
        return say("FAILED no code was given")
    if "#" not in code:  # a part of one: claude would say so and wait for the rest
        return say("FAILED the code was not accepted")
    raw = b""
    os.write(fd, code.encode())
    time.sleep(0.5)  # claude takes what arrives at once as pasted, its Enter included
    os.write(fd, b"\r")
    token = read_until(re.compile(TOKEN.pattern + b"|" + REFUSED.pattern), 90)
    if token is not None and REFUSED.match(token):
        return say("FAILED the code was not accepted")
    if token is None:
        return say("FAILED claude gave no token")
    new = dest + ".new"
    if os.path.lexists(new):
        os.unlink(new)
    out = os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(out, token)
    os.fsync(out)
    os.close(out)
    os.replace(new, dest)
    say("SAVED %d" % len(token))


try:
    main()
finally:
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    shutil.rmtree(home, ignore_errors=True)
