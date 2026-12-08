"""Windowless tests for the Delta Share server engine (docs/CONTRACT.md). Python 3.9, standard library.

    powershell -File build.ps1
    python tests/test_server.py [-v]

Every server binds to 127.0.0.1 only. All test data lives in tests/runs/server-<pid> and is removed afterwards.
share-cli-fast.exe is the same code with short timeouts (idle 2 s, phone gone 2.5 s, ticket 2 s, lockout 2.5 s).
"""

import ctypes
import hashlib
import json
import os
import queue
import random
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time
import unittest
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(ROOT, "build", "share-cli.exe")
FAST = os.path.join(ROOT, "build", "share-cli-fast.exe")
RUNS = os.path.join(ROOT, "tests", "runs", "server-%d" % os.getpid())
WEB = os.path.join(RUNS, "web")
PAGES = {"/": ("index.html", b"<!doctype html><title>stand-in</title>", "text/html"),
         "/app.js": ("app.js", b"'use strict'; // stand-in", "text/javascript"),
         "/style.css": ("style.css", b"body{color:#e4eefc}", "text/css")}
MIB = 1024 * 1024
SPEEDS = []


def setUpModule():
    for exe in (CLI, FAST):
        if not os.path.isfile(exe):
            raise RuntimeError("build first: " + exe)
    os.makedirs(WEB)
    for name, content, _ in PAGES.values():
        with open(os.path.join(WEB, name), "wb") as handle:
            handle.write(content)


def tearDownModule():
    shutil.rmtree("\\\\?\\" + RUNS, ignore_errors=True)
    for line in SPEEDS:
        print("\n" + line, end="")
    print()


class Reply:
    def __init__(self, raw):
        head, _, self.body = raw.partition(b"\r\n\r\n")
        lines = head.decode("latin-1").split("\r\n")
        self.status = int(lines[0].split()[1])
        self.headers = {}
        for line in lines[1:]:
            name, _, value = line.partition(":")
            self.headers[name.strip().lower()] = value.strip()

    def json(self):
        return json.loads(self.body.decode("utf-8"))


def read_all(sock):
    parts = []
    while True:
        try:
            got = sock.recv(262144)
        except ConnectionError:
            break
        if not got:
            break
        parts.append(got)
    return b"".join(parts)


class Server:
    def __init__(self, exe=CLI, auto=True, name=None):
        self.base = os.path.join(RUNS, name or secrets.token_hex(4))
        self.save = os.path.join(self.base, "save")
        os.makedirs(self.base, exist_ok=True)
        command = [exe, "--dir", self.save, "--web", WEB, "--bind", "127.0.0.1", "--port", "0"]
        if auto:
            command.append("--auto-allow")
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.lines = queue.Queue()
        self.events = []
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        first = self.lines.get(timeout=10)
        match = re.fullmatch(r"URL http://127\.0\.0\.1:(\d+)/#k=([0-9a-f]{32})", first)
        assert match, first
        self.port, self.key = int(match.group(1)), match.group(2)
        self.host = "127.0.0.1:%d" % self.port

    def _read(self):
        for raw in self.process.stdout:
            line = raw.decode("utf-8").rstrip("\r\n")
            if line.startswith("EVENT "):
                self.events.append((time.monotonic(), json.loads(line[6:])))
            else:
                self.lines.put(line)

    def command(self, line):
        self.process.stdin.write((line + "\n").encode("utf-8"))
        self.process.stdin.flush()

    def snapshot(self):
        self.command("snapshot")
        line = self.lines.get(timeout=10)
        return json.loads(line[len("SNAPSHOT "):])

    def found(self, **want):
        return [e for _, e in list(self.events) if all(e.get(k) == v for k, v in want.items())]

    def wait(self, timeout=8, count=1, **want):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            found = self.found(**want)
            if len(found) >= count:
                return found[-1]
            time.sleep(0.02)
        raise AssertionError("no event %r in %r" % (want, [e for _, e in self.events][-12:]))

    def connect(self, source=None):
        return socket.create_connection(("127.0.0.1", self.port), timeout=20,
                                        source_address=(source, 0) if source else None)

    def raw(self, data, source=None):
        with self.connect(source) as sock:
            try:
                sock.sendall(data)
            except ConnectionError:
                pass
            return read_all(sock)

    def head(self, method, path, headers):
        lines = ["%s %s HTTP/1.1" % (method, path)]
        lines += ["%s: %s" % (k, v) for k, v in headers.items() if v is not None]
        return ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")

    def request(self, method, path, headers=None, body=None, source=None):
        merged = {"Host": self.host}
        if body is not None:
            merged["Content-Length"] = len(body)
        merged.update(headers or {})
        return Reply(self.raw(self.head(method, path, merged) + (body or b""), source))

    def offer(self, path):
        before = len(self.found(event="offers"))
        self.command("offer " + path)
        self.wait(event="offers", count=before + 1)

    def file(self, name, data):
        path = os.path.join(self.base, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def stop(self):
        if self.process.poll() is None:
            try:
                self.command("quit")
                self.process.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait()
                raise AssertionError("share-cli did not quit")
        self.reader.join(timeout=5)
        errors = self.process.stderr.read()
        for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
            stream.close()
        assert self.process.returncode == 0, (self.process.returncode, errors)


class Phone:
    def __init__(self, server, device=None, source=None):
        self.server = server
        self.device = device or secrets.token_hex(16)
        self.source = source

    def headers(self, **extra):
        headers = {"X-Delta-Key": self.server.key, "X-Delta-Device": self.device}
        headers.update(extra)
        return headers

    def get(self, path):
        return self.server.request("GET", path, self.headers(), source=self.source)

    def post(self, path, data=None):
        body = data if isinstance(data, bytes) else json.dumps({} if data is None else data).encode("utf-8")
        return self.server.request("POST", path, self.headers(), body, self.source)

    def put(self, number, offset, data):
        return self.server.request("PUT", "/api/upload/%d?offset=%d" % (number, offset), self.headers(), data, self.source)

    def hello(self, name="Pixel 8"):
        return self.post("/api/hello", {"name": name}).json()["state"]

    def state(self):
        return self.get("/api/state").json()

    def join(self):
        assert self.hello() == "allowed"
        return self

    def begin(self, name, size):
        reply = self.post("/api/upload", {"name": name, "size": size})
        assert reply.status == 200, (reply.status, reply.body)
        return reply.json()

    def send(self, name, data, chunk=MIB):
        started = self.begin(name, len(data))
        number, offset = started["id"], started["offset"]
        answer = started
        while offset < len(data):
            answer = self.put(number, offset, data[offset:offset + chunk]).json()
            offset = answer["offset"]
        return answer

    def ticket(self, offer):
        reply = self.post("/api/ticket/%d" % offer)
        assert reply.status == 200, reply.body
        return reply.json()["url"]

    def half_put(self, number, offset, data, sent):
        """Starts a PUT, sends only `sent` bytes and returns the still open socket."""
        sock = self.server.connect()
        headers = self.headers(Host=self.server.host)
        headers["Content-Length"] = len(data)
        sock.sendall(self.server.head("PUT", "/api/upload/%d?offset=%d" % (number, offset), headers) + data[:sent])
        return sock


class Case(unittest.TestCase):
    exe = CLI
    auto = True

    def setUp(self):
        self.server = self.start()

    def start(self, exe=None, auto=None):
        server = Server(exe or self.exe, self.auto if auto is None else auto)
        self.addCleanup(server.stop)
        return server

    def phone(self):
        return Phone(self.server).join()

    def read(self, path):
        with open("\\\\?\\" + path, "rb") as handle:
            return handle.read()

    def wait_size(self, folder, size, timeout=5):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            if os.path.isdir(folder) and any(os.path.getsize(os.path.join(folder, n)) == size for n in os.listdir(folder)):
                return
            time.sleep(0.02)
        self.fail("no partial file of %d bytes" % size)

    def secure(self, reply):
        self.assertEqual(reply.headers["x-content-type-options"], "nosniff")
        self.assertEqual(reply.headers["cache-control"], "no-store")
        self.assertEqual(reply.headers["referrer-policy"], "no-referrer")
        policy = reply.headers["content-security-policy"]
        self.assertIn("default-src 'self'", policy)
        self.assertNotIn("unsafe", policy)
        self.assertEqual(reply.headers["connection"], "close")


class Basics(Case):
    def test_static_files_and_nothing_else(self):
        for path, (_, content, kind) in PAGES.items():
            reply = self.server.request("GET", path)
            self.assertEqual((reply.status, reply.body), (200, content))
            self.assertTrue(reply.headers["content-type"].startswith(kind))
            self.secure(reply)
        self.server.file("secret.txt", b"secret")
        for path in ("/index.html", "/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "//app.js", "/app.js/",
                     "/app.js/../../secret.txt", "/favicon.ico", "/.partial", "/d/../app.js", "/C:/Windows/win.ini",
                     "/web/app.js", "\\..\\secret.txt"):
            reply = self.server.request("GET", path)
            self.assertIn(reply.status, (400, 404), path)
            self.assertNotIn(b"secret", reply.body)
            self.secure(reply)
        self.assertEqual(self.server.request("DELETE", "/").status, 405)

    def test_security_headers_on_api_and_errors(self):
        phone = self.phone()
        self.secure(phone.get("/api/state"))
        self.secure(phone.get("/api/nothing"))
        self.secure(self.server.request("GET", "/api/state"))
        self.secure(self.server.request("GET", "/", {"Host": "evil.example"}))

    def test_hello_state_and_snapshot(self):
        phone = Phone(self.server)
        reply = phone.post("/api/hello", {"name": "Pixel 8 \u00e9\u4e2d"})
        self.assertEqual(reply.json(), {"state": "allowed", "pc": os.environ["COMPUTERNAME"], "theme": "midnight"})
        self.assertEqual(self.server.wait(event="request")["name"], "Pixel 8 \u00e9\u4e2d")
        self.server.wait(event="allowed", device=phone.device)
        self.assertEqual(phone.state()["offers"], [])
        # the phone follows the PC's theme; unknown names are ignored
        self.server.command("theme ocean")
        self.server.command("theme <script>")
        time.sleep(0.3)
        self.assertEqual(phone.state()["theme"], "ocean")
        self.assertEqual(self.server.snapshot()["theme"], "ocean")
        snapshot = self.server.snapshot()
        self.assertEqual(snapshot["device"], {"id": phone.device, "name": "Pixel 8 \u00e9\u4e2d", "state": "allowed"})
        self.assertIn(self.server.key, snapshot["url"])

    def test_lan_address(self):
        done = subprocess.run([CLI, "--lan"], capture_output=True, timeout=10)
        if done.returncode:
            self.skipTest("this computer has no default gateway")
        self.assertRegex(done.stdout.decode().strip(), r"^\d+\.\d+\.\d+\.\d+$")
        self.assertFalse(done.stdout.startswith(b"127."))

    def test_unusable_bind_address_is_refused(self):
        done = subprocess.run([CLI, "--dir", os.path.join(RUNS, "x"), "--web", WEB, "--bind", "0.0.0.0"],
                              capture_output=True, timeout=10, input=b"")
        self.assertEqual(done.returncode, 1)


class Doors(Case):
    def test_key_is_required(self):
        phone = Phone(self.server)
        for key in (None, "", "0" * 32, self.server.key[:-1], self.server.key + "0", self.server.key.upper() + "x"):
            reply = self.server.request("GET", "/api/state", phone.headers(**{"X-Delta-Key": key}))
            self.assertEqual(reply.status, 401, key)
            self.assertIn("error", reply.json())

    def test_device_id_must_be_32_hex(self):
        for device in (None, "", "abc", "g" * 32, "0" * 33):
            reply = self.server.request("GET", "/api/state", {"X-Delta-Key": self.server.key, "X-Delta-Device": device})
            self.assertEqual(reply.status, 400, device)

    def test_ten_wrong_keys_lock_that_address_only(self):
        server = self.start(FAST)
        phone = Phone(server)
        wrong = phone.headers(**{"X-Delta-Key": "0" * 32})
        for _ in range(9):
            self.assertEqual(server.request("GET", "/api/state", wrong).status, 401)
        self.assertEqual(phone.get("/api/state").status, 200, "nine mistakes are forgiven")
        for _ in range(10):
            self.assertEqual(server.request("GET", "/api/state", wrong).status, 401)
        locked = phone.get("/api/state")
        self.assertEqual(locked.status, 429, "the right key does not unlock")
        self.secure(locked)
        self.assertEqual(server.request("GET", "/").status, 429)
        self.assertEqual(Phone(server, source="127.0.0.2").get("/api/state").status, 200, "other address is fine")
        time.sleep(2.8)
        self.assertEqual(phone.get("/api/state").status, 200, "the lock ends")

    def test_lockout_lasts_with_real_timing(self):
        phone = Phone(self.server)
        for _ in range(10):
            self.server.request("GET", "/api/state", phone.headers(**{"X-Delta-Key": "f" * 32}))
        time.sleep(3)
        self.assertEqual(phone.get("/api/state").status, 429)

    def test_host_must_match(self):
        phone = Phone(self.server)
        port = self.server.port
        for host in (None, "evil.example", "localhost:%d" % port, "127.0.0.1", "127.0.0.1:%d0" % port,
                     "127.0.0.1:%d.evil.example" % port):
            for path in ("/", "/api/state", "/d/" + "0" * 32):
                reply = self.server.request("GET", path, phone.headers(Host=host))
                self.assertEqual(reply.status, 403, (host, path))
        twice = "GET / HTTP/1.1\r\nHost: %s\r\nHost: evil\r\n\r\n" % self.server.host
        self.assertEqual(Reply(self.server.raw(twice.encode())).status, 400)

    def test_origin_must_match_when_present(self):
        phone = Phone(self.server)
        for origin in ("http://evil.example", "null", "https://" + self.server.host, "http://localhost:%d" % self.server.port, ""):
            reply = self.server.request("GET", "/api/state", phone.headers(Origin=origin))
            self.assertEqual(reply.status, 403, origin)
        reply = self.server.request("GET", "/api/state", phone.headers(Origin="http://" + self.server.host))
        self.assertEqual(reply.status, 200)


class Limits(Case):
    def test_oversize_headers(self):
        self.assertEqual(self.server.request("GET", "/", {"X-Big": "a" * 15000}).status, 200)
        reply = self.server.request("GET", "/", {"X-Big": "a" * 20000})
        self.assertEqual(reply.status, 431)
        self.secure(reply)
        self.assertEqual(self.server.request("GET", "/" + "a" * 17000).status, 431)

    def test_oversize_json(self):
        phone = self.phone()
        for path in ("/api/hello", "/api/upload", "/api/ticket/1", "/api/upload/1/cancel"):
            self.assertEqual(phone.post(path, b'{"text":"' + b"a" * 70000 + b'"}').status, 413, path)
        self.assertEqual(phone.post("/api/message", b'{"text":"a","x":"' + b"a" * (512 * 1024) + b'"}').status, 413)
        for text in ("a" * 65536, "\x01" * 65536, "\u00e9" * 32768, "\n\"" * 32768):
            body = json.dumps({"text": text}).encode("ascii")
            self.assertEqual(phone.post("/api/message", body).status, 200, len(body))
            self.assertEqual(self.server.wait(event="message", text=text)["text"], text)
        for text in ("a" * 65537, "\u00e9" * 32769):
            self.assertEqual(phone.post("/api/message", {"text": text}).status, 400)

    def test_oversize_chunk(self):
        phone = self.phone()
        number = phone.begin("big.bin", 10 * MIB)["id"]
        self.assertEqual(phone.put(number, 0, bytes(4 * MIB + 1)).status, 413)
        self.assertEqual(phone.put(number, 0, bytes(4 * MIB)).json(), {"offset": 4 * MIB})

    def test_refused_pieces_still_get_their_answer(self):
        phone = self.phone()
        number = phone.begin("r.bin", 64 * MIB)["id"]
        phone.put(number, 0, b"1")
        path = "/api/upload/%d?offset=" % number

        def push(headers, target, size):
            """Sends the whole body before reading anything, and fails on a reset."""
            headers = dict(headers, Host=self.server.host)
            headers["Content-Length"] = size
            with self.server.connect() as sock:
                sock.sendall(self.server.head("PUT", target, headers) + bytes(size))
                parts = []
                while True:
                    got = sock.recv(65536)
                    if not got:
                        return Reply(b"".join(parts)).status
                    parts.append(got)

        for _ in range(3):
            self.assertEqual(push(phone.headers(), path + "1", 20 * MIB), 413)
            self.assertEqual(push(phone.headers(), path + "0", 4 * MIB), 409)
            self.assertEqual(push(phone.headers(), "/api/upload/999?offset=0", 4 * MIB), 404)
            self.assertEqual(push(Phone(self.server).headers(), path + "1", 4 * MIB), 403)
            self.assertEqual(push(phone.headers(**{"X-Delta-Key": None}), path + "1", 4 * MIB), 401)
        held = [self.server.connect("127.0.0.%d" % (2 + i % 2)) for i in range(16)]   # two other devices
        try:
            time.sleep(0.3)
            self.assertEqual(push(phone.headers(), path + "1", 4 * MIB), 503)
        finally:
            for sock in held:
                sock.close()

    def test_length_is_required_and_sane(self):
        phone = self.phone()
        head = phone.headers(Host=self.server.host)

        def send(method, path, extra, body=b""):
            return Reply(self.server.raw(self.server.head(method, path, dict(head, **extra)) + body)).status

        self.assertEqual(send("POST", "/api/message", {}), 411)
        self.assertEqual(send("PUT", "/api/upload/1?offset=0", {}), 411)
        for bad in ("-1", "abc", "1e3", "0x10", "9" * 30, "5, 5", "+5"):
            self.assertEqual(send("POST", "/api/message", {"Content-Length": bad}), 400, bad)
        self.assertEqual(send("POST", "/api/message", {"Content-Length": "2", "content-length": "2"}, b"{}"), 400)
        self.assertEqual(send("GET", "/api/state", {"Content-Length": "2"}, b"{}"), 400)

    def test_chunked_encoding_is_refused(self):
        phone = self.phone()
        for extra in ({"Transfer-Encoding": "chunked"}, {"Transfer-Encoding": "chunked", "Content-Length": 12},
                      {"transfer-encoding": "gzip", "Content-Length": 0}):
            data = self.server.head("POST", "/api/message", dict(phone.headers(Host=self.server.host), **extra))
            self.assertEqual(Reply(self.server.raw(data + b"2\r\n{}\r\n0\r\n\r\n")).status, 501, extra)
        self.assertEqual(self.server.found(event="message"), [])

    def test_bad_bodies(self):
        phone = self.phone()
        for body in (b"", b"[]", b'"x"', b"{", b'{"text":"a"}x', b'{"text":"\xff\xfe"}', b'{"text":"a\x00b"}',
                     b"[" * 30000, b'{"a":' * 5000, b'{"text":5}', b'{"text":""}'):
            self.assertEqual(phone.post("/api/message", body).status, 400, body[:20])
        for body in ({"name": "a"}, {"size": 1}, {"name": "a", "size": -1}, {"name": "a", "size": 1.5},
                     {"name": "a", "size": "1"}, {"name": 1, "size": 1}, {"name": "a", "size": True}):
            self.assertEqual(phone.post("/api/upload", body).status, 400, body)
        for raw in (b'{"name":"a","size":1e999}', b'{"name":"a","size":-nan}', b'{"name":"a","size":1e300}'):
            self.assertEqual(phone.post("/api/upload", raw).status, 400, raw)
        for path in ("/api/upload/1", "/api/upload/1?offset=", "/api/upload/1?offset=-1", "/api/upload/1?offset=1x"):
            self.assertEqual(self.server.request("PUT", path, phone.headers(), b"x").status, 400, path)

    def test_expect_continue(self):
        phone = self.phone()
        number = phone.begin("c.bin", 3)["id"]
        headers = phone.headers(Host=self.server.host, Expect="100-continue")
        headers["Content-Length"] = 3
        with self.server.connect() as sock:
            sock.sendall(self.server.head("PUT", "/api/upload/%d?offset=0" % number, headers))
            self.assertIn(b"100 Continue", sock.recv(100))
            sock.sendall(b"abc")
            self.assertTrue(Reply(read_all(sock)).json()["done"])

    def test_one_device_cannot_take_every_connection(self):
        held = [self.server.connect() for _ in range(14)]
        try:
            time.sleep(0.5)
            self.assertEqual(self.server.request("GET", "/", source="127.0.0.2").status, 200)
        finally:
            for sock in held:
                sock.close()
        time.sleep(0.5)
        self.assertEqual(self.server.request("GET", "/").status, 200)

    def test_at_most_sixteen_connections(self):
        held = [self.server.connect("127.0.0.%d" % (2 + i % 2)) for i in range(16)]
        try:
            time.sleep(0.5)
            reply = self.server.request("GET", "/")
            self.assertEqual(reply.status, 503)
            self.assertEqual(len(reply.body), int(reply.headers["content-length"]))
            self.secure(reply)
        finally:
            for sock in held:
                sock.close()
        time.sleep(0.5)
        self.assertEqual(self.server.request("GET", "/").status, 200)

    def test_idle_and_slow_connections_are_closed(self):
        server = self.start(FAST)
        started = time.monotonic()
        with server.connect() as sock:
            sock.sendall(b"GET / HT")
            self.assertEqual(read_all(sock), b"")
        self.assertTrue(1.5 < time.monotonic() - started < 5)
        started = time.monotonic()
        with server.connect() as sock:           # a byte every half second does not keep it open
            sock.settimeout(0.5)
            closed = False
            while not closed and time.monotonic() - started < 8:
                try:
                    sock.sendall(b"a")
                    closed = sock.recv(1) == b""
                except socket.timeout:
                    pass
                except ConnectionError:
                    closed = True
        self.assertTrue(closed)
        self.assertLess(time.monotonic() - started, 5)

    def test_stalled_chunk_times_out_and_resumes(self):
        server = self.start(FAST)
        phone = Phone(server).join()
        number = phone.begin("stall.bin", 1000)["id"]
        with phone.half_put(number, 0, bytes(1000), 400) as sock:
            server.wait(event="upload", id=number, state="error", timeout=6)
            read_all(sock)
        self.assertEqual(phone.begin("stall.bin", 1000), {"id": number, "offset": 400})

    def test_stalled_reader_is_dropped(self):
        server = self.start(FAST)
        phone = Phone(server).join()
        server.offer(server.file("wide.bin", bytes(64 * MIB)))
        url = phone.ticket(1)
        with server.connect() as sock:
            sock.sendall(server.head("GET", url, {"Host": server.host}))
            server.wait(event="download", offer=1, state="error", timeout=15)


class Permission(Case):
    auto = False

    def attempts(self, phone):
        return [phone.post("/api/message", {"text": "hi"}), phone.post("/api/upload", {"name": "a", "size": 1}),
                phone.put(1, 0, b"x"), phone.post("/api/upload/1/cancel"), phone.post("/api/ticket/1"),
                phone.get("/api/anything")]

    def test_403_until_allowed_and_after_deny(self):
        self.server.offer(self.server.file("o.txt", b"offer"))
        self.server.command("say before")
        phone = Phone(self.server)
        self.assertEqual([r.status for r in self.attempts(phone)], [403] * 6, "before hello")
        self.assertEqual(phone.hello(), "pending")
        self.server.wait(event="request", device=phone.device)
        self.assertEqual([r.status for r in self.attempts(phone)], [403] * 6)
        state = phone.state()
        self.assertEqual((state["state"], state["offers"], state["messages"]), ("pending", [], []))
        self.assertEqual(self.server.found(event="message"), [])
        self.assertEqual(os.listdir(self.server.save), [])

        self.server.command("allow " + phone.device)
        self.server.wait(event="allowed", device=phone.device)
        state = phone.state()
        self.assertEqual(state["state"], "allowed")
        self.assertEqual(state["offers"], [{"id": 1, "name": "o.txt", "size": 5}])
        self.assertEqual([m["text"] for m in state["messages"]], ["before"])
        url = phone.ticket(1)
        self.assertEqual(self.server.request("GET", url).body, b"offer")

        self.server.command("deny " + phone.device)
        self.server.wait(event="denied", device=phone.device)
        self.assertEqual(phone.state()["state"], "denied")
        self.assertEqual(phone.state()["offers"], [])
        self.assertEqual([r.status for r in self.attempts(phone)], [403] * 6)
        self.assertEqual(self.server.request("GET", url).status, 404, "deny revokes tickets")
        self.assertEqual(phone.hello(), "pending", "the page's Ask again button")
        self.server.wait(event="request", device=phone.device, count=2)

    def test_second_device_is_busy_until_the_first_leaves(self):
        server = self.start(FAST, auto=False)
        first, second = Phone(server), Phone(server)
        self.assertEqual(first.hello(), "pending")
        self.assertEqual(second.hello(), "busy")
        self.assertEqual(second.state()["state"], "busy")
        self.assertEqual(second.post("/api/message", {"text": "x"}).status, 403)
        server.command("allow " + first.device)
        server.wait(event="allowed", device=first.device)
        server.command("say private")
        for _ in range(4):                            # polling keeps the first one present
            time.sleep(0.9)
            self.assertEqual(first.state()["state"], "allowed")
            self.assertEqual(second.hello(), "busy")
        self.assertEqual(server.found(event="left"), [])
        server.wait(event="left", device=first.device, timeout=6)
        self.assertEqual(second.hello(), "pending")
        self.assertEqual(first.state()["state"], "busy")
        server.command("allow " + second.device)
        server.wait(event="allowed", device=second.device)
        self.assertEqual(second.state()["messages"], [], "another phone does not read the first one's texts")

    def test_real_build_keeps_a_quiet_phone(self):
        phone = Phone(self.server)
        phone.hello()
        time.sleep(4)
        self.assertEqual(Phone(self.server).hello(), "busy")
        self.assertEqual(self.server.found(event="left"), [])

    def test_a_phone_that_left_must_say_hello_again(self):
        server = self.start(FAST, auto=False)
        phone = Phone(server)
        phone.hello()
        server.wait(event="left", device=phone.device, timeout=6)
        server.command("allow " + phone.device)               # too late: it is not asking any more
        self.assertEqual(phone.state()["state"], "pending")
        self.assertEqual(len(server.found(event="request")), 1, "polling alone asks nothing")
        self.assertEqual(server.found(event="allowed"), [])
        self.assertEqual(phone.hello(), "pending")
        server.wait(event="request", device=phone.device, count=2)
        server.command("allow " + phone.device)
        server.wait(event="allowed", device=phone.device)
        number = phone.begin("p.bin", 4)["id"]
        phone.put(number, 0, b"ab")
        server.wait(event="left", device=phone.device, count=2, timeout=6)
        state = phone.state()
        self.assertEqual((state["state"], state["offers"], state["messages"]), ("pending", [], []))
        self.assertEqual(phone.put(number, 2, b"cd").status, 403)
        self.assertEqual(len(server.found(event="request")), 2)
        self.assertEqual(phone.hello(), "pending")
        server.wait(event="request", count=3)
        server.command("allow " + phone.device)
        server.wait(event="allowed", count=2)
        self.assertEqual(phone.begin("p.bin", 4), {"id": number, "offset": 2}, "the partial file is still there")
        self.assertTrue(phone.put(number, 2, b"cd").json()["done"])

    def test_disconnect_forgets_the_phone(self):
        phone = Phone(self.server)
        phone.hello()
        self.server.command("allow " + phone.device)
        self.server.wait(event="allowed")
        self.server.offer(self.server.file("o.txt", b"offer"))
        url = phone.ticket(1)
        number = phone.begin("d.bin", 1000)["id"]
        with phone.half_put(number, 0, bytes(1000), 100) as sock:
            self.wait_size(os.path.join(self.server.save, ".partial"), 100)
            self.server.command("disconnect")
            self.server.wait(event="left", device=phone.device)
            self.server.wait(event="upload", id=number, state="cancelled")
            read_all(sock)
        self.assertEqual(phone.state()["state"], "pending")
        self.assertEqual(len(self.server.found(event="request")), 1, "polling alone asks nothing")
        self.assertEqual(self.server.request("GET", url).status, 404)
        self.assertEqual(phone.post("/api/message", {"text": "x"}).status, 403)
        self.assertEqual(phone.hello(), "pending")
        self.server.wait(event="request", count=2)


class Messages(Case):
    def test_both_directions(self):
        phone = self.phone()
        text = "link https://example.org/?a=1&b=\"2\"\nsecond line \u00e9\u4e2d\U0001F600"
        self.assertEqual(phone.post("/api/message", {"text": text}).json(), {"id": 1})
        self.assertEqual(self.server.wait(event="message"), {"event": "message", "from": "phone", "text": text})
        self.server.command("say from the pc \u00fc")
        until = time.monotonic() + 3
        while len(phone.state()["messages"]) < 2 and time.monotonic() < until:
            time.sleep(0.05)
        messages = phone.state()["messages"]
        self.assertEqual([(m["id"], m["from"], m["text"]) for m in messages],
                         [(1, "phone", text), (2, "pc", "from the pc \u00fc")])
        self.assertLess(abs(messages[0]["time"] - time.time() * 1000), 60000)

    def test_only_the_last_fifty(self):
        phone = self.phone()
        for i in range(60):
            phone.post("/api/message", {"text": "m%d" % i})
        messages = phone.state()["messages"]
        self.assertEqual([m["text"] for m in messages], ["m%d" % i for i in range(10, 60)])


class Uploads(Case):
    def test_round_trip_and_events(self):
        phone = self.phone()
        data = os.urandom(3 * MIB + 17)
        answer = phone.send("photo.jpg", data)
        self.assertEqual(answer, {"offset": len(data), "done": True, "savedAs": "photo.jpg"})
        self.assertEqual(self.read(os.path.join(self.server.save, "photo.jpg")), data)
        self.assertEqual(os.listdir(os.path.join(self.server.save, ".partial")), [])
        done = self.server.wait(event="upload", state="done")
        self.assertEqual(done["savedAs"], os.path.join(self.server.save, "photo.jpg"))
        self.assertEqual((done["name"], done["size"], done["done"]), ("photo.jpg", len(data), len(data)))

    def test_partial_stays_out_of_the_folder_until_complete(self):
        phone = self.phone()
        number = phone.begin("half.bin", 10)["id"]
        phone.put(number, 0, b"12345")
        self.assertEqual(os.listdir(self.server.save), [".partial"])
        self.assertEqual(len(os.listdir(os.path.join(self.server.save, ".partial"))), 1)

    def test_wrong_offset_and_too_much_data(self):
        phone = self.phone()
        number = phone.begin("o.bin", 10)["id"]
        phone.put(number, 0, b"1234")
        for offset in (0, 3, 5, 10, 999999999999):
            reply = phone.put(number, offset, b"xx")
            self.assertEqual(reply.status, 409, offset)
            self.assertEqual(reply.json()["offset"], 4)
            self.assertIn("error", reply.json())
        big = phone.put(number, 0, bytes(4 * MIB))
        self.assertEqual((big.status, big.json()["offset"]), (409, 4), "the answer survives an unread body")
        self.assertEqual(phone.put(number, 4, b"x" * 7).status, 400)
        self.assertTrue(phone.put(number, 4, b"567890").json()["done"])
        self.assertEqual(self.read(os.path.join(self.server.save, "o.bin")), b"1234567890")

    def test_same_name_and_size_resumes_for_the_same_device_only(self):
        phone = self.phone()
        number = phone.begin("r.bin", 10)["id"]
        phone.put(number, 0, b"1234")
        self.assertEqual(phone.begin("r.bin", 10), {"id": number, "offset": 4})
        self.assertNotEqual(phone.begin("r.bin", 11)["id"], number)
        self.assertNotEqual(phone.begin("R2.bin", 10)["id"], number)
        self.server.command("disconnect")
        self.server.wait(event="left")
        other = Phone(self.server).join()
        self.assertEqual(other.put(number, 4, b"x").status, 404)
        self.assertEqual(other.post("/api/upload/%d/cancel" % number).status, 404)
        self.assertNotEqual(other.begin("r.bin", 10)["id"], number)

    def test_stamp_is_part_of_what_resumes(self):
        phone = self.phone()

        def begin(**extra):
            reply = phone.post("/api/upload", dict({"name": "s.jpg", "size": 8}, **extra))
            self.assertEqual(reply.status, 200, reply.body)
            return reply.json()

        first = begin(stamp=1700000000123)["id"]
        phone.put(first, 0, b"1234")
        self.assertEqual(begin(stamp=1700000000123), {"id": first, "offset": 4})
        others = [begin(stamp=1700000000124), begin(stamp=0), begin()]
        self.assertEqual([o["offset"] for o in others], [0, 0, 0])
        self.assertEqual(len({first} | {o["id"] for o in others}), 4)
        self.assertEqual(begin(stamp=0)["id"], others[1]["id"])
        self.assertEqual(begin(stamp=None)["id"], others[2]["id"])
        for bad in ("1", 1.5, True, 1e300, [1]):
            self.assertEqual(phone.post("/api/upload", {"name": "s.jpg", "size": 8, "stamp": bad}).status, 400, bad)

    def test_resume_after_a_dropped_connection(self):
        phone = self.phone()
        data = os.urandom(2 * MIB)
        number = phone.begin("drop.bin", len(data))["id"]
        sock = phone.half_put(number, 0, data[:MIB], 300000)
        self.wait_size(os.path.join(self.server.save, ".partial"), 300000)
        sock.close()
        self.server.wait(event="upload", id=number, state="error")
        self.assertEqual(phone.begin("drop.bin", len(data)), {"id": number, "offset": 300000})
        offset = 300000
        while offset < len(data):
            offset = phone.put(number, offset, data[offset:offset + MIB]).json()["offset"]
        self.assertEqual(self.read(os.path.join(self.server.save, "drop.bin")), data)

    def test_a_retry_takes_over_from_a_hanging_request(self):
        phone = self.phone()
        number = phone.begin("hang.bin", 1000)["id"]
        with phone.half_put(number, 0, bytes(1000), 250) as old:
            self.wait_size(os.path.join(self.server.save, ".partial"), 250)
            started = time.monotonic()
            self.assertEqual(phone.begin("hang.bin", 1000), {"id": number, "offset": 250})
            self.assertLess(time.monotonic() - started, 3)
            self.assertEqual(Reply(read_all(old)).status, 409)
        self.assertTrue(phone.put(number, 250, bytes(750)).json()["done"])

    def test_finished_uploads_are_remembered(self):
        phone = self.phone()
        number = phone.begin("once.bin", 6)["id"]
        phone.put(number, 0, b"abc")
        self.assertTrue(phone.put(number, 3, b"def").json()["done"])

        def check(offset, data):
            reply = phone.put(number, offset, data)
            self.assertEqual(reply.status, 409)
            answer = reply.json()
            self.assertIn("error", answer)
            self.assertEqual((answer["offset"], answer["done"], answer["savedAs"]), (6, True, "once.bin"))

        check(3, b"def")
        check(0, b"abc")
        check(6, b"")
        for i in range(1100):                   # far more than any fixed table of unfinished uploads
            started = phone.begin("n%d" % i, 0)
            self.assertEqual(phone.put(started["id"], 0, b"").status, 200)
        check(3, b"def")
        self.assertEqual(phone.post("/api/upload/%d/cancel" % number).status, 200)
        check(3, b"def")
        self.assertEqual(self.read(os.path.join(self.server.save, "once.bin")), b"abcdef")

    def test_cancel_deletes_the_partial_file(self):
        phone = self.phone()
        number = phone.begin("c.bin", 100)["id"]
        phone.put(number, 0, b"x" * 40)
        reply = phone.post("/api/upload/%d/cancel" % number)
        self.assertEqual((reply.status, reply.json()), (200, {}))
        self.server.wait(event="upload", id=number, state="cancelled")
        self.assertEqual(os.listdir(os.path.join(self.server.save, ".partial")), [])
        self.assertEqual(phone.put(number, 40, b"x").status, 404)
        started = phone.begin("c.bin", 100)
        self.assertEqual(started["offset"], 0)
        with phone.half_put(started["id"], 0, bytes(100), 10) as sock:
            self.wait_size(os.path.join(self.server.save, ".partial"), 10)
            self.assertEqual(phone.post("/api/upload/%d/cancel" % started["id"]).status, 200)
            self.assertEqual(Reply(read_all(sock)).status, 409, "the cut-off request is answered too")
        self.assertEqual(os.listdir(os.path.join(self.server.save, ".partial")), [])

    def test_empty_file(self):
        phone = self.phone()
        started = phone.begin("empty.txt", 0)
        self.assertEqual(started, {"id": started["id"], "offset": 0})
        self.assertEqual(os.listdir(self.server.save), [".partial"])
        self.assertEqual(phone.put(started["id"], 0, b"").json(), {"offset": 0, "done": True, "savedAs": "empty.txt"})
        self.server.wait(event="upload", state="done")
        self.assertEqual(os.path.getsize(os.path.join(self.server.save, "empty.txt")), 0)

    def test_too_big_for_the_disk(self):
        phone = self.phone()
        free = shutil.disk_usage(self.server.save).free
        for size in (2 ** 52, free, free - 50 * MIB):
            reply = phone.post("/api/upload", {"name": "huge", "size": size})
            self.assertEqual(reply.status, 507, size)
            self.assertIn("error", reply.json())
        self.assertEqual(os.listdir(self.server.save), [])

    def test_never_overwrites(self):
        phone = self.phone()
        with open(os.path.join(self.server.save, "a.txt"), "wb") as handle:
            handle.write(b"original")
        os.mkdir(os.path.join(self.server.save, "folder"))
        names = [phone.send("a.txt", b"new %d" % i)["savedAs"] for i in range(3)]
        self.assertEqual(names, ["a (2).txt", "a (3).txt", "a (4).txt"])
        self.assertEqual(self.read(os.path.join(self.server.save, "a.txt")), b"original")
        self.assertEqual(self.read(os.path.join(self.server.save, "a (3).txt")), b"new 1")
        self.assertEqual(phone.send("A.TXT", b"case")["savedAs"], "A (5).TXT")
        self.assertEqual(phone.send("folder", b"f")["savedAs"], "folder (2)")
        self.assertEqual(phone.send(".partial", b"p")["savedAs"], ".partial (2)")
        long = "n" * 196 + ".txt"
        self.assertEqual(phone.send(long, b"1")["savedAs"], long)
        second = phone.send(long, b"2")["savedAs"]
        self.assertEqual(second, "n" * 192 + " (2).txt")

    def test_received_files_are_marked_as_from_outside(self):
        phone = self.phone()
        saved = phone.send("setup.exe", b"MZ not really")["savedAs"]
        path = os.path.join(self.server.save, saved)
        self.assertEqual(self.read(path), b"MZ not really")
        self.assertIn(b"ZoneId=3", self.read(path + ":Zone.Identifier"))

    def test_names_arriving_at_the_same_moment(self):
        phone = self.phone()
        ids = [phone.begin("%d/race.bin" % i, 1)["id"] for i in range(8)]   # eight uploads, one cleaned name
        threads = [threading.Thread(target=phone.put, args=(n, 0, b"%d" % i)) for i, n in enumerate(ids)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        saved = [n for n in os.listdir(self.server.save) if n != ".partial"]
        self.assertEqual(len(saved), 8)
        self.assertEqual(sorted(self.read(os.path.join(self.server.save, n)) for n in saved), [b"%d" % i for i in range(8)])

    def test_path_tricks_and_device_names(self):
        phone = self.phone()
        cases = [
            ("../../evil.txt", "evil.txt"), ("..\\..\\evil2.txt", "evil2.txt"), ("C:\\Windows\\x.dll", "x.dll"),
            ("/etc/passwd", "passwd"), ("\\\\host\\share\\y", "y"), ("C:z.txt", "Cz.txt"), ("a.txt:stream", "a.txtstream"),
            ("b.txt::$DATA", "b.txt$DATA"), ('q<>:"|?*.txt', "q.txt"), ("ctl\x01\x1f\x7f\x85.txt", "ctl.txt"),
            ("tab\tnew\nline", "tabnewline"), ("trail. . .", "trail"), ("..", "file"), (".", "file (2)"), ("", "file (3)"),
            ("   ", "file (4)"), ("dir/", "file (5)"), ("<>?", "file (6)"), ("  lead.txt", "lead.txt"),
            ("CON", "_CON"), ("con.txt", "_con.txt"), ("PRN", "_PRN"), ("aux.c", "_aux.c"), ("NUL.tar.gz", "_NUL.tar.gz"),
            ("COM1", "_COM1"), ("com9.log", "_com9.log"), ("LPT1.x", "_LPT1.x"), ("lpt9", "_lpt9"), ("CON .txt", "_CON .txt"),
            ("nul.", "_nul"), ("COM\u00b9", "_COM\u00b9"), ("CONIN$", "_CONIN$"), ("x/CON", "_CON (2)"),
            ("console.txt", "console.txt"), ("COM10", "COM10"), ("gpj\u202e.exe", "gpj.exe"), ("lone\ud800.txt", "lone.txt"),
            ("\u043f\u0440\u0438\u0432\u0435\u0442 \u4e2d \U0001F600.png", "\u043f\u0440\u0438\u0432\u0435\u0442 \u4e2d \U0001F600.png"),
            ("L" * 300 + ".jpeg", "L" * 195 + ".jpeg"), ("M" * 300, "M" * 200), ("e." + "x" * 300, "e." + "x" * 198),
            ("S" * 195 + "\U0001F600.jpg", "S" * 195 + ".jpg"), ("D" * 199 + " " + "tail", "D" * 199),
        ]
        outside = sorted(os.listdir(self.server.base))
        for index, (given, expected) in enumerate(cases):
            data = b"%d" % index
            body = json.dumps({"name": given, "size": len(data)}).encode("ascii")
            started = phone.post("/api/upload", body).json()
            answer = phone.put(started["id"], 0, data).json()
            self.assertEqual(answer.get("savedAs"), expected, repr(given))
            self.assertEqual(self.read(os.path.join(self.server.save, answer["savedAs"])), data)
        self.assertEqual(sorted(os.listdir(self.server.base)), outside, "nothing escaped the folder")
        self.assertEqual(len(os.listdir(self.server.save)), len(cases) + 1)

    def test_progress_at_most_four_a_second(self):
        phone = self.phone()
        number = phone.begin("slow.bin", 200)["id"]
        with phone.half_put(number, 0, bytes(200), 1) as sock:
            for _ in range(100):
                time.sleep(0.015)
                sock.sendall(b"x")
            sock.sendall(bytes(99))
            self.assertTrue(Reply(read_all(sock)).json()["done"])
        self.server.wait(event="upload", state="done")
        times = [t for t, e in self.server.events if e.get("event") == "upload" and e["state"] == "active"]
        self.assertGreaterEqual(len(times), 3)
        gaps = [b - a for a, b in zip(times, times[1:])]
        self.assertGreater(min(gaps), 0.2, gaps)


class Downloads(Case):
    def setUp(self):
        super().setUp()
        self.mobile = self.phone()
        self.data = os.urandom(100000)
        self.name = "r\u00e9sum\u00e9 100% \u4e2d.bin"
        self.server.offer(self.server.file(self.name, self.data))

    def fetch(self, url, **headers):
        return self.server.request("GET", url, headers)

    def test_whole_file(self):
        self.assertEqual(self.mobile.state()["offers"], [{"id": 1, "name": self.name, "size": 100000}])
        url = self.mobile.ticket(1)
        self.assertRegex(url, r"^/d/[0-9a-f]{32}$")
        reply = self.fetch(url)                      # no key header
        self.assertEqual((reply.status, reply.body), (200, self.data))
        self.secure(reply)
        self.assertEqual(reply.headers["accept-ranges"], "bytes")
        self.assertEqual(reply.headers["content-length"], "100000")
        disposition = reply.headers["content-disposition"]
        self.assertTrue(disposition.startswith("attachment;"))
        self.assertEqual(urllib.parse.unquote(disposition.split("filename*=UTF-8''")[1]), self.name)
        self.assertEqual(self.server.wait(event="download", state="done"),
                         {"event": "download", "offer": 1, "done": 100000, "size": 100000, "state": "done"})

    def test_ranges(self):
        url = self.mobile.ticket(1)
        for given, first, last in (("bytes=0-9", 0, 9), ("bytes=500-", 500, 99999), ("bytes=-100", 99900, 99999),
                                   ("bytes=99999-99999", 99999, 99999), ("bytes=10-999999999999999999999", 10, 99999),
                                   ("bytes=-500000", 0, 99999), ("bytes=0-0", 0, 0)):
            reply = self.fetch(url, Range=given)
            self.assertEqual(reply.status, 206, given)
            self.assertEqual(reply.headers["content-range"], "bytes %d-%d/100000" % (first, last))
            self.assertEqual(reply.body, self.data[first:last + 1], given)
        for given in ("bytes=100000-", "bytes=200000-300000", "bytes=-0", "bytes=99999999999999999999999-"):
            reply = self.fetch(url, Range=given)
            self.assertEqual(reply.status, 416, given)
            self.assertEqual(reply.headers["content-range"], "bytes */100000")
            self.assertEqual(reply.body, b"")
            self.secure(reply)
        for given in ("bytes=0-1,5-6", "bytes=9-3", "bytes=abc", "items=0-1", "bytes=-", "bytes=1-2x"):
            reply = self.fetch(url, Range=given)
            self.assertEqual((reply.status, len(reply.body)), (200, 100000), given)

    def test_unknown_and_removed_tickets(self):
        url = self.mobile.ticket(1)
        for bad in ("/d/", "/d/" + "0" * 32, "/d/" + "0" * 31, url + "0", url[:-1], url + "/..", "/d/..%2f"):
            self.assertEqual(self.fetch(bad).status, 404, bad)
        for offer in (0, 2, 999999):
            self.assertEqual(self.mobile.post("/api/ticket/%d" % offer).status, 404, offer)
        self.assertEqual(self.mobile.post("/api/ticket/..%2f..%2fx").status, 404)
        self.server.command("remove 1")
        self.server.wait(event="offers", count=2)
        self.assertEqual(self.fetch(url).status, 404)
        self.assertEqual(self.mobile.state()["offers"], [])

    def test_ticket_expires(self):
        server = self.start(FAST)
        phone = Phone(server).join()
        server.offer(server.file("e.txt", b"e"))
        url = phone.ticket(1)
        self.assertEqual(server.request("GET", url).status, 200)
        time.sleep(2.3)
        self.assertEqual(server.request("GET", url).status, 404)

    def test_offers_must_be_files_and_keep_their_order(self):
        self.server.command("offer " + self.server.base)
        self.server.command("offer " + os.path.join(self.server.base, "missing"))
        self.server.offer(self.server.file("two", b"22"))
        self.server.offer(self.server.file("three", b"333"))
        self.server.command("remove 2")
        self.server.offer(self.server.file("four", b""))
        self.server.wait(event="offers", count=5)
        self.assertEqual([(o["id"], o["name"]) for o in self.mobile.state()["offers"]],
                         [(1, self.name), (3, "three"), (4, "four")])
        reply = self.fetch(self.mobile.ticket(4))
        self.assertEqual((reply.status, reply.body), (200, b""))
        self.assertEqual(self.fetch(self.mobile.ticket(4), Range="bytes=0-").status, 416)

    def test_disconnect_cuts_a_running_download(self):
        self.server.offer(self.server.file("wide.bin", bytes(64 * MIB)))
        url = self.mobile.ticket(2)
        with self.server.connect() as sock:
            sock.sendall(self.server.head("GET", url, {"Host": self.server.host}))
            sock.recv(1000)
            self.server.command("disconnect")
            self.server.wait(event="download", offer=2, state="cancelled")
            self.assertLess(len(read_all(sock)), 64 * MIB)

    def test_state_reports_this_phones_downloads(self):
        self.server.offer(self.server.file("film.bin", bytes(64 * MIB)))
        self.assertEqual(self.mobile.state()["downloads"], [])
        url = self.mobile.ticket(2)
        with self.server.connect() as sock:
            sock.sendall(self.server.head("GET", url, {"Host": self.server.host}))
            sock.recv(1000)                      # the rest waits: the server cannot finish yet
            time.sleep(0.5)
            [moving] = self.mobile.state()["downloads"]
            self.assertEqual((moving["offer"], moving["size"], moving["state"]), (2, 64 * MIB, "active"))
            self.assertTrue(0 < moving["done"] < 64 * MIB, moving)
            read_all(sock)
        self.server.wait(event="download", offer=2, state="done")
        [finished] = self.mobile.state()["downloads"]
        self.assertEqual((finished["done"], finished["state"]), (64 * MIB, "done"))
        time.sleep(3.5)
        self.assertEqual(self.mobile.state()["downloads"], [])


class Stopping(Case):
    def test_quit_with_transfers_running_keeps_partial_files(self):
        server = Server()
        phone = Phone(server).join()
        server.offer(server.file("wide.bin", bytes(64 * MIB)))
        number = phone.begin("keep.bin", 1000)["id"]
        url = phone.ticket(1)
        upload = phone.half_put(number, 0, bytes(1000), 600)
        download = server.connect()
        download.sendall(server.head("GET", url, {"Host": server.host}))
        idle = server.connect()
        partial = os.path.join(server.save, ".partial")
        self.wait_size(partial, 600)
        started = time.monotonic()
        server.stop()                            # asserts a clean exit code
        self.assertLess(time.monotonic() - started, 3)
        for sock in (upload, download, idle):
            sock.close()
        self.assertEqual([os.path.getsize(os.path.join(partial, n)) for n in os.listdir(partial)], [600])

    def test_end_of_input_quits(self):
        server = Server()
        server.process.stdin.close()
        self.assertEqual(server.process.wait(timeout=5), 0)
        server.process.stdout.close()
        server.process.stderr.close()


def usage(process):
    class Counters(ctypes.Structure):
        _fields_ = [("cb", ctypes.c_ulong), ("faults", ctypes.c_ulong)] + [
            (n, ctypes.c_size_t) for n in ("peak_ws", "ws", "q1", "q2", "q3", "q4", "pagefile", "peak_pagefile", "private")]

    handle = ctypes.c_void_p(int(process._handle))
    counters = Counters()
    counters.cb = ctypes.sizeof(counters)
    handles = ctypes.c_ulong()
    assert ctypes.windll.psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
    assert ctypes.windll.kernel32.GetProcessHandleCount(handle, ctypes.byref(handles))
    return handles.value, counters.private


class Abuse(Case):
    def garbage(self, rng, phone):
        good = self.server.head(rng.choice(["GET", "POST", "PUT"]),
                                rng.choice(["/", "/api/state", "/api/hello", "/api/upload", "/api/upload/1?offset=0",
                                            "/api/message", "/api/ticket/1", "/d/" + "a" * 32]),
                                dict(phone.headers(Host=self.server.host), **{"Content-Length": rng.choice([0, 2, 50])}))
        good += b'{"name":"x","size":3,"text":"y"}'
        kind = rng.randrange(6)
        if kind == 0:
            return os.urandom(rng.randrange(1, 3000))
        if kind == 1:
            return os.urandom(rng.randrange(1, 200)) + b"\r\n\r\n"
        if kind == 2:
            return good[:rng.randrange(1, len(good))]
        data = bytearray(good)
        for _ in range(rng.randrange(1, 12)):
            at = rng.randrange(len(data))
            if kind == 3:
                data[at] = rng.randrange(256)
            elif kind == 4:
                data[at:at] = rng.choice([b"\r\n", b"\n", b"\r", b"\x00", b":", b" ", b"%", b"\xff", b"A" * 4000])
            else:
                del data[at:at + rng.randrange(1, 20)]
        return bytes(data) or b"x"

    def burst(self, count, seed, phone):
        rng = random.Random(seed)
        for _ in range(count):
            data = self.garbage(rng, phone)
            try:
                with self.server.connect() as sock:
                    sock.sendall(data)
                    sock.shutdown(socket.SHUT_WR)
                    answer = read_all(sock)
            except ConnectionError:
                continue
            if answer:
                self.assertTrue(answer.startswith(b"HTTP/1.1 "), answer[:60])

    def test_random_malformed_requests(self):
        phone = self.phone()
        self.burst(1500, 1, phone)
        threads = [threading.Thread(target=self.burst, args=(150, seed, phone)) for seed in range(2, 14)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        for raw in (b"\r\n\r\n", b"GET\r\n\r\n", b"GET / HTTP/9.9\r\n\r\n", b"GET http://x/ HTTP/1.1\r\n\r\n",
                    b"GET / HTTP/1.1\r\n folded\r\n\r\n", b"GET / HTTP/1.1\r\nBad Header : 1\r\n\r\n",
                    b"G\x00T / HTTP/1.1\r\n\r\n"):
            self.assertEqual(Reply(self.server.raw(raw)).status, 400, raw)
        self.assertIsNone(self.server.process.poll())
        # the burst may have sent wrong keys from 127.0.0.1, so ask from another address
        other = Phone(self.server, device=phone.device, source="127.0.0.3")
        self.assertEqual(other.state()["state"], "allowed")
        self.assertEqual(other.send("after.txt", b"still here")["done"], True)

    def test_no_handles_or_memory_pile_up(self):
        phone = self.phone()
        self.server.offer(self.server.file("l.bin", bytes(300000)))

        def work(rounds):
            for i in range(rounds):
                phone.state()
                phone.post("/api/message", {"text": "x" * 2000})
                phone.send("leak.bin", bytes(70000))
                self.assertEqual(len(self.server.request("GET", phone.ticket(1)).body), 300000)
                number = phone.begin("gone%d" % i, 100)["id"]
                phone.half_put(number, 0, bytes(100), 50).close()
                phone.post("/api/upload/%d/cancel" % number)
                self.server.request("GET", "/", {"Host": "wrong"})

        work(150)
        time.sleep(0.5)
        handles, memory = usage(self.server.process)
        work(450)
        time.sleep(0.5)
        later_handles, later_memory = usage(self.server.process)
        self.assertLessEqual(later_handles - handles, 25, (handles, later_handles))
        # 450 more rounds keep 450 small upload records; real leaks would be far larger
        self.assertLess(later_memory - memory, 4 * MIB, (memory, later_memory))


class Large(Case):
    SIZE = 256 * MIB

    def test_large_file_both_directions(self):
        phone = self.phone()
        source = os.path.join(self.server.base, "large.bin")
        digest = hashlib.sha256()
        with open(source, "wb") as handle:
            for _ in range(self.SIZE // MIB):
                block = os.urandom(MIB)
                digest.update(block)
                handle.write(block)

        started = time.monotonic()
        number = phone.begin("large-up.bin", self.SIZE)["id"]
        with open(source, "rb") as handle:
            for offset in range(0, self.SIZE, MIB):          # 1 MiB pieces, as the page sends them
                answer = phone.put(number, offset, handle.read(MIB)).json()
        up = time.monotonic() - started
        self.assertTrue(answer["done"])
        saved = hashlib.sha256()
        with open(os.path.join(self.server.save, answer["savedAs"]), "rb") as handle:
            for block in iter(lambda: handle.read(MIB), b""):
                saved.update(block)
        self.assertEqual(saved.hexdigest(), digest.hexdigest())

        self.server.offer(source)
        url = phone.ticket(1)
        got = hashlib.sha256()
        total = 0
        started = time.monotonic()
        with self.server.connect() as sock:
            sock.sendall(self.server.head("GET", url, {"Host": self.server.host}))
            head = b""
            while b"\r\n\r\n" not in head:
                head += sock.recv(65536)
            head, _, first = head.partition(b"\r\n\r\n")
            got.update(first)
            total = len(first)
            buffer = bytearray(MIB)
            while True:
                count = sock.recv_into(buffer)
                if not count:
                    break
                got.update(memoryview(buffer)[:count])
                total += count
        down = time.monotonic() - started
        self.assertEqual((total, got.hexdigest()), (self.SIZE, digest.hexdigest()))
        self.server.wait(event="download", state="done")
        SPEEDS.append("%d MiB over loopback, SHA-256 equal: phone to PC %.0f MiB/s (1 MiB pieces), PC to phone %.0f MiB/s"
                      % (self.SIZE // MIB, self.SIZE / MIB / up, self.SIZE / MIB / down))


if __name__ == "__main__":
    unittest.main()
