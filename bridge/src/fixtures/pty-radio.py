#!/usr/bin/env python3
"""A radio on a pty for the link-loss tests (#5165).

argv: link_path recording.json [recording.json ...]

Answers each CI-V frame with the reply recorded for exactly those bytes. A
frame with no recording gets the IC-7300MK2's refusal (FE FE E0 B6 FA FD, as
it answered 21 03). Commands on stdin, one per line:

  unplug   close the pty master (the port's reads fail, as when the USB
           cable is pulled) and remove the link
  plug     open a new pty and point the link at it (cable back in)
  silent   keep the port but stop answering (radio switched off)
  answer   answer again
  log      print every frame received as "rx <hex>" from now on
"""
import json, os, pty, select, sys, tty

link = sys.argv[1]
replies = {}
for path in sys.argv[2:]:
    with open(path) as f:
        for e in json.load(f)["exchanges"]:
            if e["received"]:
                replies.setdefault(e["sent"], bytes.fromhex(e["received"].replace(" ", "")))
REFUSED = bytes.fromhex("fefee0b6fafd")

master = slave = None
answering = True
logging = False

def plug():
    global master, slave
    master, slave = pty.openpty()
    tty.setraw(slave)
    try:
        os.unlink(link)
    except FileNotFoundError:
        pass
    os.symlink(os.ttyname(slave), link)
    print("plugged", flush=True)

def unplug():
    global master, slave
    os.unlink(link)
    os.close(master)
    os.close(slave)
    master = slave = None
    print("unplugged", flush=True)

plug()
buf = b""
while True:
    fds = [sys.stdin] + ([master] if master is not None else [])
    ready, _, _ = select.select(fds, [], [], 0.05)
    if sys.stdin in ready:
        line = sys.stdin.readline()
        if not line:
            break
        cmd = line.strip()
        if cmd == "unplug":
            unplug()
            buf = b""
        elif cmd == "plug":
            plug()
        elif cmd == "log":
            logging = True
            print(cmd, flush=True)
        elif cmd in ("silent", "answer"):
            answering = cmd == "answer"
            print(cmd, flush=True)
        continue
    if master is None or master not in ready:
        continue
    try:
        buf += os.read(master, 4096)
    except OSError:
        continue
    while b"\xfd" in buf:
        i = buf.index(b"\xfd")
        frame, buf = buf[: i + 1], buf[i + 1 :]
        j = frame.rfind(b"\xfe\xfe")
        if j < 0 or not answering:
            continue
        frame = frame[j:]
        if logging:
            print("rx " + " ".join(f"{b:02x}" for b in frame), flush=True)
        os.write(master, replies.get(" ".join(f"{b:02x}" for b in frame), REFUSED))
