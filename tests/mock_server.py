"""Stand-in for the Delta Share server, for building and testing the phone page.

Implements the HTTP part of docs/CONTRACT.md on 127.0.0.1 only. Standard library, Python 3.9.

    python tests/mock_server.py [switches]

State switches:  --state allowed|pending|denied|busy   --allow-after SECONDS   --wrong-key
Upload switches: --slow KIB_PER_S   --drop-after BYTES   --offline-after-drop SECONDS
Content:         --offer PATH_OR_NAME:SIZE (repeatable)   --message TEXT (repeatable)
Look:            --theme midnight|caramella|grid|ocean
Downloads:       --report-downloads (put "downloads" progress in /api/state)   --download-slow KIB_PER_S

Commands on stdin, while running: offer <path|name:size>, remove <id>, say <text>, allow, deny, busy,
pending, disconnect, offline <seconds>, slow <kib/s>, drop <bytes>, theme <id>, quit.
"""

import argparse
import hmac
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
CHUNK_LIMIT = 4 * 1024 * 1024
THEMES = ("midnight", "caramella", "grid", "ocean")
JSON_LIMIT = 64 * 1024
CSP = "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}
RESERVED = re.compile(r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$", re.IGNORECASE)


def log(*parts):
    print(*parts, flush=True)


def event(**fields):
    log("EVENT " + json.dumps(fields, ensure_ascii=False))


def clean_name(name):
    name = name.replace("\\", "/").split("/")[-1]
    name = "".join(c for c in name if ord(c) >= 32 and c not in '<>:"/\\|?*' and not 0xD800 <= ord(c) <= 0xDFFF)
    name = name.rstrip(". ")
    if RESERVED.match(name):
        name = "_" + name
    if len(name) > 200:
        stem, ext = os.path.splitext(name)
        name = stem[: max(1, 200 - len(ext))] + ext[:199]
    return name or "file"


def free_path(folder, name):
    stem, ext = os.path.splitext(name)
    path, number = os.path.join(folder, name), 2
    while os.path.exists(path):
        path = os.path.join(folder, "%s (%d)%s" % (stem, number, ext))
        number += 1
    return path


def discard(path):
    try:
        os.remove(path)
    except OSError:
        pass


class Mock:
    def __init__(self, options):
        self.lock = threading.RLock()
        self.options = options
        self.key = secrets.token_hex(16) if not options.key else options.key
        self.pc = options.pc
        self.state = options.state
        self.theme = options.theme
        self.downloads = {}  # offer id -> {"offer", "done", "size", "state"}
        self.allow_at = None
        self.device = None
        self.seen = 0.0
        self.offline_until = 0.0
        self.slow = options.slow
        self.drop_after = options.drop_after
        self.received = 0
        self.offers = {}
        self.next_offer = 1
        self.messages = []
        self.next_message = 1
        self.uploads = {}
        self.next_upload = 1
        self.tickets = {}
        self.strikes = {}
        self.save_dir = os.path.abspath(options.save)
        self.partial = os.path.join(self.save_dir, ".partial")
        os.makedirs(self.partial, exist_ok=True)
        for spec in options.offer:
            self.add_offer(spec)
        for text in options.message:
            self.add_message("pc", text)

    def add_offer(self, spec):
        """A real file path, or name:size for made-up content."""
        with self.lock:
            if os.path.isfile(spec):
                offer = {"name": os.path.basename(spec), "size": os.path.getsize(spec), "path": spec}
            else:
                name, _, size = spec.rpartition(":")
                offer = {"name": name, "size": int(size), "path": None}
            offer["id"] = self.next_offer
            self.offers[self.next_offer] = offer
            self.next_offer += 1
        event(event="offers")

    def add_message(self, sender, text):
        with self.lock:
            number = self.next_message
            self.next_message += 1
            self.messages.append({"id": number, "from": sender, "text": text, "time": int(time.time() * 1000)})
            del self.messages[:-50]
        return number

    def state_for(self, device):
        with self.lock:
            now = time.time()
            if self.device and self.device != device and now - self.seen < 30:
                return "busy"
            if self.state == "busy":
                return "busy"
            if self.device != device:
                self.device = device
                if self.options.allow_after is not None and self.state == "pending":
                    self.allow_at = now + self.options.allow_after
                event(event="request", device=device)
            self.seen = now
            if self.allow_at and now >= self.allow_at:
                self.state, self.allow_at = "allowed", None
                event(event="allowed", device=device)
            return self.state

    def command(self, line):
        verb, _, rest = line.strip().partition(" ")
        if verb == "offer":
            self.add_offer(rest)
        elif verb == "remove":
            self.offers.pop(int(rest), None)
        elif verb == "say":
            self.add_message("pc", rest.replace("\\n", "\n"))
        elif verb == "allow":
            self.state = "allowed"
        elif verb == "deny":
            self.state = "denied"
        elif verb in ("busy", "pending"):
            self.state = verb
        elif verb == "disconnect":
            self.state = "pending"
        elif verb == "offline":
            self.offline_until = time.time() + float(rest)
        elif verb == "slow":
            self.slow = float(rest)
        elif verb == "drop":
            self.drop_after, self.received = int(rest), 0
        elif verb == "theme" and rest in THEMES:
            self.theme = rest
        else:
            return
        log("OK " + verb)


class Handler(BaseHTTPRequestHandler):
    server_version = "DeltaShareMock"
    sys_version = ""
    timeout = 30

    @property
    def mock(self):
        return self.server.mock

    def log_message(self, form, *args):
        if self.mock.options.verbose:
            sys.stderr.write((form % args) + "\n")

    def cut(self):
        self.close_connection = True
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def common(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Connection", "close")

    def reply(self, status, data, kind="application/json; charset=utf-8"):
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode("utf-8", "replace")
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.common()
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def error(self, status, sentence, **extra):
        self.reply(status, dict({"error": sentence}, **extra))

    def drain(self):
        """Read a body we are about to refuse, so the browser gets the status and not a reset."""
        left = min(int(self.headers.get("Content-Length") or 0), CHUNK_LIMIT)
        while left > 0:
            got = self.rfile.read(min(left, 65536))
            if not got:
                break
            left -= len(got)

    def refuse(self, status, sentence, **extra):
        self.drain()
        self.error(status, sentence, **extra)

    def length(self, limit):
        raw = self.headers.get("Content-Length")
        if raw is None or not raw.isdigit() or self.headers.get("Transfer-Encoding"):
            self.error(411, "The request needs a length.")
            return None
        if int(raw) > limit:
            self.error(413, "That is too large.")
            return None
        return int(raw)

    def json_body(self):
        size = self.length(JSON_LIMIT)
        if size is None:
            return None
        try:
            value = json.loads(self.rfile.read(size).decode("utf-8"))
            if not isinstance(value, dict):
                raise ValueError
            return value
        except ValueError:
            self.error(400, "That request could not be read.")
            return None

    def guard(self):
        """Offline switch and Host/Origin checks. False when the request is already dealt with."""
        if time.time() < self.mock.offline_until:
            self.cut()
            return False
        here = "127.0.0.1:%d" % self.server.server_address[1]
        if self.headers.get("Host") != here:
            self.refuse(403, "Wrong address.")
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin != "http://" + here:
            self.refuse(403, "Wrong origin.")
            return False
        return True

    def device(self):
        """The device id when the key is right, otherwise None after replying."""
        address = self.client_address[0]
        count, since = self.mock.strikes.get(address, (0, 0.0))
        if count >= 10 and time.time() - since < 600:
            self.refuse(429, "Too many wrong keys. Wait ten minutes.")
            return None
        key = self.headers.get("X-Delta-Key", "")
        if self.mock.options.wrong_key or not hmac.compare_digest(key.encode("latin-1"), self.mock.key.encode()):
            self.mock.strikes[address] = (count + 1, time.time())
            self.refuse(401, "That key is not right.")
            return None
        device = self.headers.get("X-Delta-Device", "")
        if not re.fullmatch(r"[0-9a-fA-F]{32}", device):
            self.refuse(400, "Missing device.")
            return None
        return device

    def do_GET(self):
        if not self.guard():
            return
        path = urllib.parse.urlsplit(self.path).path
        if path in STATIC:
            name, kind = STATIC[path]
            with open(os.path.join(self.mock.options.web, name), "rb") as handle:
                self.reply(200, handle.read(), kind)
        elif path.startswith("/d/"):
            self.download(path[3:])
        elif path == "/api/state":
            device = self.device()
            if device is None:
                return
            mock = self.mock
            with mock.lock:
                state = mock.state_for(device)
                allowed = state == "allowed"
                offers = [{k: o[k] for k in ("id", "name", "size")} for o in mock.offers.values()] if allowed else []
                messages = list(mock.messages) if allowed else []
            body = {"state": state, "pc": mock.pc, "theme": mock.theme, "offers": offers, "messages": messages}
            if mock.options.report_downloads:
                body["downloads"] = [dict(d) for d in list(mock.downloads.values())] if allowed else []
            self.reply(200, body)
        else:
            self.error(404, "Not found.")

    def do_POST(self):
        if not self.guard():
            return
        path = urllib.parse.urlsplit(self.path).path
        device = self.device()
        if device is None:
            return
        mock = self.mock
        if path == "/api/hello":
            body = self.json_body()
            if body is not None:
                log("HELLO " + str(body.get("name")))
                self.reply(200, {"state": mock.state_for(device), "pc": mock.pc, "theme": mock.theme})
            return
        if mock.state_for(device) != "allowed":
            self.refuse(403, "This phone is not allowed yet.")
            return
        body = self.json_body()
        if body is None:
            return
        cancel = re.fullmatch(r"/api/upload/(\d+)/cancel", path)
        ticket = re.fullmatch(r"/api/ticket/(\d+)", path)
        if path == "/api/message":
            text = body.get("text")
            if not isinstance(text, str) or not 1 <= len(text.encode("utf-8", "replace")) <= JSON_LIMIT:
                self.error(400, "The message is empty or too long.")
                return
            event(event="message", **{"from": "phone"}, text=text)
            self.reply(200, {"id": mock.add_message("phone", text)})
        elif path == "/api/upload":
            self.begin(device, body)
        elif cancel:
            with mock.lock:
                upload = mock.uploads.pop(int(cancel.group(1)), None)
            if upload and not upload["done"]:
                upload["cancelled"] = True
                discard(upload["partial"])  # a PUT still writing it removes it when it stops
            event(event="upload", id=int(cancel.group(1)), state="cancelled")
            self.reply(200, {})
        elif ticket:
            if int(ticket.group(1)) not in mock.offers:
                self.error(404, "The PC no longer offers that file.")
                return
            token = secrets.token_hex(16)
            mock.tickets[token] = (int(ticket.group(1)), time.time() + 600)
            self.reply(200, {"url": "/d/" + token})
        else:
            self.error(404, "Not found.")

    def begin(self, device, body):
        mock = self.mock
        name, size, stamp = body.get("name"), body.get("size"), body.get("stamp", 0)
        if not isinstance(name, str) or not isinstance(size, int) or size < 0:
            self.error(400, "The upload needs a name and a size.")
            return
        if size > mock.options.room:
            self.error(507, "Not enough free space on the PC.")
            return
        with mock.lock:
            for number, upload in mock.uploads.items():
                if not upload["done"] and (upload["device"], upload["name"], upload["size"], upload.get("stamp", 0)) == (device, name, size, stamp):
                    break
            else:
                number = mock.next_upload
                mock.next_upload += 1
                partial = os.path.join(mock.partial, "%s-%d" % (secrets.token_hex(4), number))
                open(partial, "wb").close()
                upload = {"device": device, "name": name, "size": size, "stamp": stamp, "partial": partial, "done": False, "savedAs": ""}
                mock.uploads[number] = upload
            have = upload["size"] if upload["done"] else os.path.getsize(upload["partial"])
        log("BEGIN %d offset=%d size=%d %s" % (number, have, size, json.dumps(name)))
        self.reply(200, {"id": number, "offset": have})

    def do_PUT(self):
        if not self.guard():
            return
        parts = urllib.parse.urlsplit(self.path)
        match = re.fullmatch(r"/api/upload/(\d+)", parts.path)
        device = self.device()
        if device is None:
            return
        mock = self.mock
        if mock.state_for(device) != "allowed":
            self.refuse(403, "This phone is not allowed yet.")
            return
        size = self.length(CHUNK_LIMIT)
        if size is None:
            return
        number = int(match.group(1)) if match else 0
        upload = mock.uploads.get(number)
        if upload is None or upload["device"] != device:
            self.refuse(404, "The PC does not know this upload.")
            return
        try:
            offset = int(urllib.parse.parse_qs(parts.query)["offset"][0])
        except (KeyError, ValueError):
            self.refuse(400, "Missing offset.")
            return
        if upload["done"]:
            self.refuse(409, "That file is already saved.", offset=upload["size"], done=True, savedAs=upload["savedAs"])
            return
        have = os.path.getsize(upload["partial"])
        if offset != have:
            self.refuse(409, "Wrong offset.", offset=have)
            return
        if offset + size > upload["size"]:
            self.refuse(400, "More data than announced.")
            return
        log("PUT %d offset=%d bytes=%d" % (number, offset, size))
        try:
            whole = self.receive(number, upload, size)
        finally:
            if upload.get("cancelled"):
                discard(upload["partial"])
        if not whole or upload.get("cancelled"):
            return
        self.finish_chunk(number, upload)

    def receive(self, number, upload, size):
        """Append the body to the partial file. False when the connection ended early."""
        mock = self.mock
        left = size
        with open(upload["partial"], "ab") as handle:
            while left > 0:
                block = self.rfile.read(min(left, 32768))
                if not block or upload.get("cancelled"):
                    return False
                handle.write(block)
                left -= len(block)
                mock.received += len(block)
                mock.seen = time.time()
                if mock.drop_after is not None and mock.received >= mock.drop_after:
                    mock.drop_after = None
                    mock.offline_until = time.time() + mock.options.offline_after_drop
                    handle.flush()
                    log("DROP %d at=%d" % (number, handle.tell()))
                    self.cut()
                    return False
                if mock.slow:
                    time.sleep(len(block) / (mock.slow * 1024.0))
        return True

    def finish_chunk(self, number, upload):
        mock = self.mock
        have = os.path.getsize(upload["partial"])
        if have < upload["size"]:
            self.reply(200, {"offset": have})
            return
        target = free_path(mock.save_dir, clean_name(upload["name"]))
        os.replace(upload["partial"], target)
        upload["done"], upload["savedAs"] = True, os.path.basename(target)
        event(event="upload", id=number, state="done", savedAs=upload["savedAs"])
        self.reply(200, {"offset": have, "done": True, "savedAs": upload["savedAs"]})

    def download(self, token):
        offer_id, until = self.mock.tickets.get(token, (0, 0.0))
        offer = self.mock.offers.get(offer_id)
        if offer is None or time.time() > until:
            self.error(404, "That link has run out. Go back and tap Save again.")
            return
        size, start, end, status = offer["size"], 0, offer["size"] - 1, 200
        wanted = re.fullmatch(r"bytes=(\d*)-(\d*)", self.headers.get("Range", ""))
        if wanted and (wanted.group(1) or wanted.group(2)):
            first, last = wanted.groups()
            if first:
                start, end = int(first), min(int(last), size - 1) if last else size - 1
            else:
                start = max(0, size - int(last))
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", "bytes */%d" % size)
                self.send_header("Content-Length", "0")
                self.common()
                self.end_headers()
                return
            status = 206
        self.send_response(status)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + urllib.parse.quote(offer["name"], safe=""))
        self.common()
        self.end_headers()
        log("DOWNLOAD %d %d-%d" % (offer_id, start, end))
        handle = open(offer["path"], "rb") if offer["path"] else None
        progress = {"offer": offer_id, "done": start, "size": size, "state": "active"}
        self.mock.downloads[offer_id] = progress
        slow = self.mock.options.download_slow
        try:
            if handle:
                handle.seek(start)
            position = start
            while position <= end:
                count = min(65536, end - position + 1)
                if handle:
                    block = handle.read(count)
                else:  # made-up content, same bytes at the same position every time
                    block = bytes((i * 31 + 7) % 251 for i in range(position % 251, position % 251 + count))
                if not block:
                    break
                self.wfile.write(block)
                position += len(block)
                progress["done"] = position
                if slow:
                    time.sleep(len(block) / (slow * 1024.0))
            if position >= size:
                progress["state"] = "done"
        except OSError:
            progress["state"] = "error"
        finally:
            if handle:
                handle.close()


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], OSError):
            super().handle_error(request, client_address)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--web", default=os.path.join(HERE, "..", "phone"))
    parser.add_argument("--save", default=os.path.join(HERE, "runs", "mock-save"))
    parser.add_argument("--key", help="32 hex characters; random when left out")
    parser.add_argument("--pc", default="DESKTOP-DELTA")
    parser.add_argument("--state", choices=["allowed", "pending", "denied", "busy"], default="allowed")
    parser.add_argument("--allow-after", type=float, help="with --state pending: allow after this many seconds")
    parser.add_argument("--wrong-key", action="store_true", help="refuse every key")
    parser.add_argument("--slow", type=float, default=0, help="upload speed limit in KiB/s")
    parser.add_argument("--drop-after", type=int, help="cut the connection once, after this many uploaded bytes")
    parser.add_argument("--offline-after-drop", type=float, default=0, help="stay unreachable this long after the cut")
    parser.add_argument("--room", type=int, default=2 ** 40, help="free bytes; larger uploads get 507")
    parser.add_argument("--offer", action="append", default=[])
    parser.add_argument("--message", action="append", default=[])
    parser.add_argument("--theme", choices=THEMES, default="midnight")
    parser.add_argument("--report-downloads", action="store_true")
    parser.add_argument("--download-slow", type=float, default=0, help="download speed limit in KiB/s")
    parser.add_argument("--verbose", action="store_true")
    options = parser.parse_args()

    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")

    mock = Mock(options)
    server = Server(("127.0.0.1", options.port), Handler)
    server.mock = mock
    log("URL http://127.0.0.1:%d/#k=%s" % (server.server_address[1], mock.key))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for line in sys.stdin:
            if line.strip() == "quit":
                break
            try:
                mock.command(line)
            except (ValueError, OSError) as problem:
                log("ERR %s" % problem)
    except KeyboardInterrupt:
        pass
    server.shutdown()
    server.server_close()


if __name__ == "__main__":
    main()
