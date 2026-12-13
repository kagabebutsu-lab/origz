#!/usr/bin/env python3
"""origz transport bridge.

Protocol ported manually from nikships/muse-cli (MIT, see LICENSE-muse-cli):
HTTPS auth with Chrome TLS impersonation (curl_cffi), WebSocket +
Noise_XX_25519_AESGCM_SHA256, protobuf envelopes, route table.
Speaks JSON lines on stdin/stdout to the Bun app. One gateway connection
is kept alive per account for the life of the process.
"""
import hashlib, json, os, re, shutil, sqlite3, struct, sys, tempfile, threading, time, urllib.parse, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
UA = None  # curl_cffi impersonate="chrome" supplies a matching UA
SERVICE_IDS = {"daemon": 0, "sentinel": 1, "vault": 2, "authd": 3, "ssh_access": 4, "yolk": 5}
ROUTES = {e["method"]: e for e in json.loads((HERE / "routes.json").read_text())}
ORIGZ_HOME = Path(os.environ.get("ORIGZ_HOME", Path.home() / ".origz"))


def deps():
    from curl_cffi import requests as rq
    from curl_cffi.requests import WebSocket
    from noise.connection import NoiseConnection, Keypair
    from google.protobuf import descriptor_pb2, descriptor_pool, message_factory
    pool = descriptor_pool.DescriptorPool()
    for i in (0, 1):
        fd = descriptor_pb2.FileDescriptorProto()
        fd.ParseFromString((HERE / f"desc{i}.bin").read_bytes())
        pool.Add(fd)
    def msg(name):
        return message_factory.GetMessageClass(pool.FindMessageTypeByName(name))
    return rq, WebSocket, NoiseConnection, Keypair, msg


def headers(cookies, access=None):
    h = {"Referer": "https://muse.ai/", "Origin": "https://muse.ai",
         "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
         "Accept": "application/json", "Content-Type": "application/json", "Cookie": cookies}
    if access:
        h["Authorization"] = f"Bearer {access}"
    return h


ACCOUNT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def account_dir(account):
    if not ACCOUNT_RE.match(str(account)) or ".." in str(account):
        raise RuntimeError(f"invalid account name {account!r}")
    return ORIGZ_HOME / "accounts" / account


def cookie_path(account):
    return account_dir(account) / "muse-cookies.txt"


def load_cookies(account):
    p = cookie_path(account)
    if not p.exists():
        raise RuntimeError(f"no login for {account} — press Ctrl+L and pick a browser profile")
    return p.read_text().strip()


def save_cookies(account, cookies):
    p = cookie_path(account)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(cookies)
    os.chmod(p, 0o600)


# ---------------------------------------------------------------- candidates
def _copy_db(db):
    fd, tmp = tempfile.mkstemp(suffix=".sqlite")
    os.close(fd)
    shutil.copyfile(db, tmp)
    for suffix in ("-wal", "-shm", "-journal"):
        side = Path(str(db) + suffix)
        if side.exists():
            shutil.copyfile(side, tmp + suffix)
    return tmp


def firefox_candidates():
    home = Path.home()
    roots = [home / "Library/Application Support/Firefox/Profiles", home / ".mozilla/firefox",
             home / "snap/firefox/common/.mozilla/firefox",
             home / ".var/app/org.mozilla.firefox/.mozilla/firefox"]
    if os.environ.get("APPDATA"):
        roots.append(Path(os.environ["APPDATA"]) / "Mozilla/Firefox/Profiles")
    out, now_ms = [], int(time.time() * 1000)
    for root in roots:
        if not root.is_dir():
            continue
        for profile in sorted(root.iterdir()):
            db = profile / "cookies.sqlite"
            if not db.exists():
                continue
            try:
                tmp = _copy_db(db)
                conn = sqlite3.connect(tmp)
                rows = conn.execute(
                    "SELECT name,value,expiry FROM moz_cookies WHERE host IN ('muse.ai','.muse.ai') AND originAttributes=''").fetchall()
                conn.close(); os.unlink(tmp)
            except Exception:
                continue
            parts, hatch_exp = [], 0
            for name, value, expiry in rows:
                exp_ms = expiry if expiry > 10_000_000_000 else expiry * 1000
                if 0 < exp_ms < now_ms or not value:
                    continue
                if name == "hatch_sess":
                    hatch_exp = exp_ms
                parts.append(f"{name}={value}")
            if hatch_exp:
                display = _firefox_profile_name(root, profile.name)
                label = f"{display} ({profile.name})" if display else profile.name
                out.append({"browser": "firefox", "profile": label,
                            "cookies": "; ".join(parts), "expiry_ms": hatch_exp})
    return out


def _firefox_profile_name(root, dirname):
    """profiles.ini maps Path=<dir> to Name=<display name>."""
    for ini in (root / "profiles.ini", root.parent / "profiles.ini"):
        try:
            name = None
            for line in ini.read_text().splitlines():
                if line.startswith("Name="):
                    name = line[5:].strip()
                elif line.startswith("Path=") and line[5:].strip().endswith(dirname):
                    return name
        except Exception:
            continue
    return None


def _chromium_roots():
    """(browser, profile root, keychain item) per platform."""
    home = Path.home()
    if sys.platform == "darwin":
        base = home / "Library/Application Support"
        return [("chrome", base / "Google/Chrome", "Chrome Safe Storage"),
                ("brave", base / "BraveSoftware/Brave-Browser", "Brave Safe Storage"),
                ("arc", base / "Arc/User Data", "Arc Safe Storage"),
                ("edge", base / "Microsoft Edge", "Microsoft Edge Safe Storage"),
                ("chromium", base / "Chromium", "Chromium Safe Storage")]
    if sys.platform.startswith("linux"):
        base = home / ".config"
        return [("chrome", base / "google-chrome", None),
                ("brave", base / "BraveSoftware/Brave-Browser", None),
                ("edge", base / "microsoft-edge", None),
                ("chromium", base / "chromium", None)]
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", home / "AppData/Local"))
        return [("chrome", base / "Google/Chrome/User Data", None),
                ("brave", base / "BraveSoftware/Brave-Browser/User Data", None),
                ("edge", base / "Microsoft/Edge/User Data", None),
                ("chromium", base / "Chromium/User Data", None)]
    return []


def _chromium_key(root, item):
    """AES key for v10 cookies. macOS: Keychain. Linux: 'peanuts' default
    (1 PBKDF2 round). Windows: DPAPI-unwrapped Local State key (AES-GCM)."""
    if sys.platform == "darwin":
        import subprocess
        pw = subprocess.run(["security", "find-generic-password", "-s", item, "-w"],
                            capture_output=True, text=True, timeout=15)
        if pw.returncode != 0 or not pw.stdout.strip():
            return None
        return hashlib.pbkdf2_hmac("sha1", pw.stdout.strip().encode(), b"saltysalt", 1003, 16)
    if sys.platform.startswith("linux"):
        return hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, 16)
    if sys.platform == "win32":
        try:
            import base64, ctypes
            state = json.loads((root / "Local State").read_text())
            encrypted = base64.b64decode(state["os_crypt"]["encrypted_key"])[5:]  # strip DPAPI
            class Blob(ctypes.Structure):
                _fields_ = [("cbData", ctypes.c_ulong), ("pbData", ctypes.POINTER(ctypes.c_char))]
            buf = ctypes.create_string_buffer(encrypted, len(encrypted))
            blob_in = Blob(len(encrypted), buf)
            blob_out = Blob()
            if not ctypes.windll.crypt32.CryptUnprotectData(
                    ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)):
                return None
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        except Exception:
            return None
    return None


def chromium_candidates():
    browsers = _chromium_roots()
    now_us = int((time.time() + 11_644_473_600) * 1_000_000)
    out = []
    for name, root, item in browsers:
        if not root.is_dir():
            continue
        # Real profile names live in Local State, not the folder name
        # (folders are just "Default", "Profile 1", ...).
        profile_names = {}
        try:
            state = json.loads((root / "Local State").read_text())
            for dirname, info in state.get("profile", {}).get("info_cache", {}).items():
                if info.get("name"):
                    profile_names[dirname] = info["name"]
        except Exception:
            pass
        for profile in sorted(p for p in root.iterdir() if p.is_dir()):
            db = next((profile / r for r in ("Network/Cookies", "Cookies") if (profile / r).exists()), None)
            if not db:
                continue
            try:
                tmp = _copy_db(db)
                conn = sqlite3.connect(tmp)
                rows = conn.execute(
                    "SELECT host_key,name,encrypted_value,expires_utc FROM cookies WHERE host_key IN ('muse.ai','.muse.ai')").fetchall()
                conn.close(); os.unlink(tmp)
            except Exception:
                continue
            rows = [r for r in rows if r[3] == 0 or r[3] > now_us]
            if not any(r[1] == "hatch_sess" for r in rows):
                continue
            key = _chromium_key(root, item)
            if not key:
                continue
            parts = []
            for host, cname, encrypted, _ in rows:
                value = _decrypt_chromium(encrypted, key, host)
                if value:
                    parts.append(f"{cname}={value}")
            if any(p.startswith("hatch_sess=") for p in parts):
                display = profile_names.get(profile.name)
                label = f"{display} ({profile.name})" if display else profile.name
                out.append({"browser": name, "profile": label,
                            "cookies": "; ".join(parts), "expiry_ms": 0})
    return out


def _decrypt_chromium(encrypted, key, host):
    if not encrypted.startswith(b"v10"):
        return None
    try:
        from Crypto.Cipher import AES
    except ImportError:
        try:
            from Cryptodome.Cipher import AES
        except ImportError:
            return None
    data = encrypted[3:]
    if sys.platform == "win32" and len(key) == 32:
        try:
            nonce, ciphertext = data[:12], data[12:-16]
            tag = data[-16:]
            return AES.new(key, AES.MODE_GCM, nonce=nonce).decrypt_and_verify(ciphertext, tag).decode()
        except Exception:
            return None
    plain = AES.new(key, AES.MODE_CBC, b" " * 16).decrypt(data)
    plain = plain[:-plain[-1]] if plain else plain
    digest = hashlib.sha256(host.encode()).digest()
    if len(plain) > 32 and plain[:32] == digest:
        plain = plain[32:]
    try:
        return plain.decode()
    except UnicodeDecodeError:
        return None


def candidates():
    all_ = firefox_candidates() + chromium_candidates()
    seen, out = set(), []
    for c in sorted(all_, key=lambda c: -c["expiry_ms"]):
        hatch = next((p.strip() for p in c["cookies"].split(";") if p.strip().startswith("hatch_sess=")), "")
        if hatch and hatch not in seen:
            seen.add(hatch); out.append(c)
    return out


# ------------------------------------------------------------------- gateway
class Gateway:
    def __init__(self, account):
        rq, WebSocket, NoiseConnection, Keypair, msg = deps()
        self.rq, self.msg = rq, msg
        cookies = load_cookies(account)
        r = rq.get("https://muse.ai/api/session", headers=headers(cookies),
                   impersonate="chrome", timeout=20)
        if r.status_code != 200:
            raise RuntimeError(f"api/session -> {r.status_code} (login expired? Ctrl+L again)")
        info = r.json()
        if "vm_id" not in info:
            raise RuntimeError("your Muse VM is unavailable/restarting — retry in a moment")
        self.vm_id = info["vm_id"]
        r = rq.post("https://muse.ai/api/auth/check", headers=headers(cookies),
                    data=b"", impersonate="chrome", timeout=20)
        if r.status_code != 200:
            raise RuntimeError(f"auth/check -> {r.status_code} (login expired? Ctrl+L again)")
        access = r.json()["access_token"]
        r = rq.post("https://muse.ai/api/hatch/token", headers=headers(cookies, access),
                    json={"vmAddress": f"wss://{self.vm_id}.metaaivm.com/", "vmName": self.vm_id},
                    impersonate="chrome", timeout=20)
        if r.status_code != 200:
            raise RuntimeError(f"hatch/token -> {r.status_code}")
        token = r.json()["token"]
        url = (f"wss://hatch.metaaivm.com/v1/noise?vm_id={self.vm_id}"
               f"&auth_token={urllib.parse.quote(token)}&app_id=hatch-web")
        self.ws = self._connect_ws(WebSocket, url, cookies, access)
        noise = NoiseConnection.from_name(b"Noise_XX_25519_AESGCM_SHA256")
        noise.set_as_initiator()
        noise.set_keypair_from_private_bytes(Keypair.STATIC, os.urandom(32))
        noise.start_handshake()
        self.ws.send_bytes(bytes(noise.write_message(b"")), timeout=20)
        m2, _ = self.ws.recv(timeout=20)
        noise.read_message(bytes(m2))
        self.ws.send_bytes(bytes(noise.write_message(b"")), timeout=20)
        self.noise, self.stream, self.chunks = noise, 1, {}
        self.lock = threading.Lock()

    def _connect_ws(self, WebSocket, url, cookies, access):
        for delay in (2, 3, None):
            status = {}
            def header(line):
                m = re.match(rb"HTTP/\S+ (\d{3})", line)
                if m:
                    status["code"] = int(m[1])
                return len(line)
            try:
                from curl_cffi import CurlOpt
                ws = WebSocket()
                ws.connect(url, impersonate="chrome", timeout=20, verify=True,
                           curl_options={CurlOpt.HEADERFUNCTION: header})
                return ws
            except Exception:
                if status.get("code") in (502, 503, 504) and delay is not None:
                    self.rq.post("https://muse.ai/api/hatch/vm/wake",
                                 headers=headers(cookies, access),
                                 json={"vm_id": self.vm_id, "retry_count": 0},
                                 impersonate="chrome", timeout=15)
                    time.sleep(delay); continue
                raise RuntimeError(f"gateway websocket refused (HTTP {status.get('code', '?')})")

    def call(self, method, body=None, query=None, timeout=30):
        with self.lock:
            return self._call(method, body, query, timeout)

    def _call(self, method, body, query, timeout):
        route = ROUTES[method]
        path = route["path"]
        params = body or {}
        for k, v in params.items():
            path = path.replace("{*" + k + "}", urllib.parse.quote(str(v).lstrip("/"), safe="/"))
            path = path.replace("{" + k + "}", urllib.parse.quote(str(v), safe=""))
        if "{" in path:
            missing = re.findall(r"\{\*?(\w+)\}", path)
            raise RuntimeError(f"{method} missing parameter(s): {', '.join(missing)}")
        if route["http"] == "GET" and isinstance(body, dict):
            query = {**body, **(query or {})}; body = None
        if query:
            qs = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None}, doseq=True)
            if qs:
                path += ("&" if "?" in path else "?") + qs
        raw = b"" if body is None or route.get("requestBody") == "empty" else json.dumps(body).encode()
        ApplicationRequest = self.msg("hatch.noise.ApplicationRequest")
        ServiceFrame = self.msg("hatch.noise.ServiceFrame")
        req = ApplicationRequest(verb=route["http"], path=path, body=raw, end_body=True)
        h = req.headers.add(); h.key = "x-request-id"; h.value = str(uuid.uuid4())
        if raw:
            h = req.headers.add(); h.key = "content-type"; h.value = "application/json"
        frame = ServiceFrame(stream_id=self.stream); frame.request.CopyFrom(req)
        sid, self.stream = self.stream, self.stream + 1
        ServiceRequest = self.msg("hatch.noise.ServiceRequest")
        NoiseTransportFrame = self.msg("ingress_rev_proxy.NoiseTransportFrame")
        outer = ServiceRequest(service=SERVICE_IDS.get(route.get("service", "daemon"), 0),
                               payload=frame.SerializeToString())
        chunk_id = struct.unpack("<q", os.urandom(8))[0]
        ntf = NoiseTransportFrame(chunk_id=chunk_id, chunk_index=0, total_chunks=1,
                                  payload=outer.SerializeToString())
        self.ws.send_bytes(bytes(self.noise.encrypt(ntf.SerializeToString())))
        deadline = time.monotonic() + timeout
        status, chunks, err = None, [], []
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"{method} timed out")
            sf = self._read_frame(remaining)
            if sf.stream_id != sid:
                continue
            if sf.HasField("response"):
                status = sf.response.status
                data = bytes(sf.response.body)
                (chunks if 200 <= status < 300 else err).append(data)
                if sf.response.end_body:
                    break
            elif sf.HasField("body_chunk"):
                data = bytes(sf.body_chunk.data)
                (chunks if status and 200 <= status < 300 else err).append(data)
                if sf.body_chunk.end_body:
                    break
            elif sf.HasField("reset"):
                raise RuntimeError(f"{method} reset: {sf.reset.reason}")
        if status is None or not (200 <= status < 300):
            detail = b"".join(err)[:300].decode(errors="replace")
            if "email_not_enabled" in detail:
                raise RuntimeError("Muse Mail is not enabled for this account yet")
            raise RuntimeError(f"{method} -> {status}: {detail}")
        data = b"".join(chunks)
        if not data:
            return {}
        value = json.loads(data)
        if isinstance(value, dict):
            if value.get("ok") is False:
                raise RuntimeError(f"{method}: {value.get('error', value)}")
            if "result" in value:
                return value["result"]
        return value

    def _read_frame(self, timeout):
        while True:
            data, _ = self.ws.recv(timeout=timeout)
            pt = bytes(self.noise.decrypt(bytes(data)))
            NoiseTransportFrame = self.msg("ingress_rev_proxy.NoiseTransportFrame")
            ntf = NoiseTransportFrame(); ntf.ParseFromString(pt)
            payload, total = bytes(ntf.payload), ntf.total_chunks or 1
            if total == 1:
                break
            parts = self.chunks.setdefault(ntf.chunk_id, {})
            parts[ntf.chunk_index] = payload
            if all(i in parts for i in range(total)):
                payload = b"".join(parts[i] for i in range(total))
                del self.chunks[ntf.chunk_id]
                break
        ServiceResponse = self.msg("hatch.noise.ServiceResponse")
        ServiceFrame = self.msg("hatch.noise.ServiceFrame")
        sr = ServiceResponse(); sr.ParseFromString(payload)
        sf = ServiceFrame(); sf.ParseFromString(sr.payload)
        return sf


GATEWAYS = {}


def gateway(account):
    if account not in GATEWAYS:
        GATEWAYS[account] = Gateway(account)
    return GATEWAYS[account]


def history_events(gw, thread, limit):
    body = {"limit": limit}
    if thread:
        body["session_id"] = thread
    value = gw.call("chat.history", body)
    return value.get("chat_events") or value.get("events") or []


def event_text(e):
    return (e.get("payload", {}).get("display_text") or e.get("display_text")
            or e.get("payload", {}).get("text") or e.get("text") or "")


def is_reply(e, baseline):
    if e.get("seq", 0) <= baseline:
        return False
    role = e.get("payload", {}).get("role") or e.get("event_name", "")
    if "assistant" not in str(role):
        return False
    reply_to = e.get("reply_to_message_id") or e.get("payload", {}).get("reply_to_message_id")
    return not reply_to or reply_to != e.get("id")


_stdout_lock = threading.Lock()


def _emit(payload):
    with _stdout_lock:
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()


def progress(step):
    _emit({"event": "progress", "step": step})


def send(account, text, thread, wait):
    progress("connecting to your Muse VM")
    gw = gateway(account)
    progress("connected, sending message")
    baseline = max([e.get("seq", 0) for e in history_events(gw, thread, 1)] or [0])
    node_file = cookie_path(account).parent / "muse-node-id.txt"
    if not node_file.exists():
        node_file.parent.mkdir(parents=True, exist_ok=True)
        node_file.write_text(str(uuid.uuid4()))
    body = {"items": [{"type": "text", "text": text}],
            "node_id": node_file.read_text().strip(), "capabilities": {}}
    if thread:
        body["session_id"] = thread
    gw.call("chat.stream", body)
    progress("message sent, Muse is working")
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        time.sleep(1)
        events = history_events(gw, thread, 30)
        for e in events:
            name = str(e.get("event_name", ""))
            if name and "message" not in name:
                progress(name.replace(".", " · ").replace("_", " "))
            payload = e.get("payload", {})
            if payload.get("tool") or payload.get("tool_name"):
                progress(f"using tool: {payload.get('tool') or payload.get('tool_name')}")
            if "approval" in name or payload.get("approval_id"):
                progress("waiting for your approval — check the Muse app or press F2")
        replies = [e for e in sorted(events, key=lambda x: x.get("seq", 0))
                   if is_reply(e, baseline) and event_text(e)]
        if replies:
            # Muse often answers in several bubbles. Wait until the
            # reply set is stable for 3 seconds, then return ALL of them
            # joined, never just the first bubble.
            signature = tuple(e.get("seq") for e in replies)
            if signature == getattr(send, "_sig", None):
                if time.monotonic() - getattr(send, "_since", 0) >= 3:
                    send._sig = None
                    return {"reply": "\n\n".join(event_text(e) for e in replies),
                            "bubbles": len(replies),
                            "seq": replies[-1].get("seq")}
            else:
                send._sig = signature
                send._since = time.monotonic()
                progress(f"receiving reply ({len(replies)} bubble(s) so far)")
    return {"reply": None, "note": f"no reply within {wait}s (message was sent)"}


GEMINI_COOKIES = {"__Secure-1PSID", "__Secure-1PSIDTS", "__Secure-1PSIDCC",
                  "__Secure-1PAPISID", "__Secure-3PAPISID",
                  "SID", "HSID", "SSID", "APISID", "SAPISID",
                  "__Secure-3PSID", "__Secure-3PSIDTS", "__Secure-3PSIDCC",
                  "NID", "COMPASS"}


def _firefox_google_candidates():
    home = Path.home()
    roots = [home / "Library/Application Support/Firefox/Profiles", home / ".mozilla/firefox",
             home / "snap/firefox/common/.mozilla/firefox",
             home / ".var/app/org.mozilla.firefox/.mozilla/firefox"]
    if os.environ.get("APPDATA"):
        roots.append(Path(os.environ["APPDATA"]) / "Mozilla/Firefox/Profiles")
    out, now_ms = [], int(time.time() * 1000)
    for root in roots:
        if not root.is_dir():
            continue
        for profile in sorted(root.iterdir()):
            db = profile / "cookies.sqlite"
            if not db.exists():
                continue
            try:
                tmp = _copy_db(db)
                conn = sqlite3.connect(tmp)
                rows = conn.execute(
                    "SELECT name,value,expiry FROM moz_cookies WHERE host LIKE '%google.com' AND originAttributes=''").fetchall()
                conn.close(); os.unlink(tmp)
            except Exception:
                continue
            jar = {}
            for name, value, expiry in rows:
                exp_ms = expiry if expiry > 10_000_000_000 else expiry * 1000
                if name not in GEMINI_COOKIES or not value or (0 < exp_ms < now_ms):
                    continue
                jar[name] = value
            parts = [f"{k}={v}" for k, v in jar.items()]
            if any(part.startswith("__Secure-1PSID=") for part in parts):
                display = _firefox_profile_name(root, profile.name)
                label = f"{display} ({profile.name})" if display else profile.name
                out.append({"browser": "firefox", "profile": label,
                            "cookies": "; ".join(parts), "expiry_ms": 0,
                            "user_data_dir": str(root.parent),
                            "profile_directory": profile.name})
    return out


def gemini_candidates():
    """Browser profiles with a Google session (for Gemini web)."""
    out = _firefox_google_candidates()
    now_us = int((time.time() + 11_644_473_600) * 1_000_000)
    for name, root, item in _chromium_roots():
        if not root.is_dir():
            continue
        profile_names = {}
        try:
            state = json.loads((root / "Local State").read_text())
            for dirname, info in state.get("profile", {}).get("info_cache", {}).items():
                if info.get("name"):
                    profile_names[dirname] = info["name"]
        except Exception:
            pass
        for profile in sorted(p for p in root.iterdir() if p.is_dir()):
            db = next((profile / r for r in ("Network/Cookies", "Cookies") if (profile / r).exists()), None)
            if not db:
                continue
            try:
                tmp = _copy_db(db)
                conn = sqlite3.connect(tmp)
                rows = conn.execute(
                    "SELECT host_key,name,encrypted_value,expires_utc FROM cookies WHERE host_key LIKE '%google.com'").fetchall()
                conn.close(); os.unlink(tmp)
            except Exception:
                continue
            rows = [r for r in rows if r[3] == 0 or r[3] > now_us]
            if not any(r[1] == "__Secure-1PSID" for r in rows):
                continue
            key = _chromium_key(root, item)
            if not key:
                continue
            jar = {}
            for host, cname, encrypted, _ in rows:
                if cname not in GEMINI_COOKIES:
                    continue
                value = _decrypt_chromium(encrypted, key, host)
                if value:
                    jar[cname] = value
            parts = [f"{k}={v}" for k, v in jar.items()]
            if any(part.startswith("__Secure-1PSID=") for part in parts):
                display = profile_names.get(profile.name)
                label = f"{display} ({profile.name})" if display else profile.name
                out.append({"browser": name, "profile": label,
                            "cookies": "; ".join(parts), "expiry_ms": 0,
                            "user_data_dir": str(root),
                            "profile_directory": profile.name})
    # Dedupe identical Google sessions across profiles.
    seen, deduped = set(), []
    for c in out:
        marker = next((x for x in c["cookies"].split("; ") if x.startswith("__Secure-1PSID=")), c["cookies"])
        if marker not in seen:
            seen.add(marker); deduped.append(c)
    return deduped


def parse_gemini_frame(line):
    """One StreamGenerate line -> reply text or ''."""
    line = line.strip()
    if not line.startswith("[["):
        return ""
    try:
        frame = json.loads(line)
        inner = json.loads(frame[0][2])
        candidate = inner[4][0][1][0]
        return candidate if isinstance(candidate, str) else ""
    except Exception:
        return ""


def extract_gemini_tokens(html):
    """Tokens the web UI sends with StreamGenerate, from the /app page."""
    def grab(key):
        m = re.search(rf'"{key}":"([^"]+)"', html)
        return m.group(1) if m else None
    return {"at": grab("SNlM0e"), "bl": grab("cfb2h"),
            "f_sid": grab("FdrFJe"), "language": grab("TuX5cc") or "en"}


def _sanitize(text):
    text = re.sub(r"(SNlM0e|__Secure-[A-Za-z0-9_-]+|SID|HSID|SSID|APISID|SAPISID)=[^;\s\"]+",
                  r"\1=<redacted>", text)
    text = re.sub(r"[A-Za-z0-9_-]{80,}", "<redacted>", text)
    return text


def _log_gemini_error(account, status, body, diagnostics=""):
    try:
        import datetime
        log_dir = ORIGZ_HOME / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        path = log_dir / f"gemini-{account}-{stamp}.log"
        path.write_text(
            f"status: {status}\n{diagnostics}\n"
            f"body_bytes: {len(body.encode(errors='replace'))}\n\n"
            f"{_sanitize(body) if body.strip() else '(empty body)'}\n")
        os.chmod(path, 0o600)
        return str(path)
    except Exception:
        return None


def sapisidhash(cookies, origin="https://gemini.google.com"):
    """Authorization header Google requires on StreamGenerate.

    SAPISIDHASH <ts>_<sha1("<ts> <SAPISID> <origin>")>. Without it the
    endpoint answers an empty 400 even with complete cookies/tokens.
    """
    import hashlib
    jar = {}
    for part in cookies.split(";"):
        if "=" in part:
            k, v = part.strip().split("=", 1)
            jar[k] = v
    sapisid = jar.get("SAPISID") or jar.get("__Secure-3PAPISID")
    if not sapisid:
        return None
    ts = int(time.time())
    digest = hashlib.sha1(f"{ts} {sapisid} {origin}".encode()).hexdigest()
    return f"SAPISIDHASH {ts}_{digest}"


def build_gemini_payload(text, request_uuid, language="en"):
    """Modern StreamGenerate inner request (81-slot JSPB array).

    Shape mirrors the current Gemini web client / gemini_webapi: the
    old [[text], None, None] Bard format is rejected with an empty 400.
    """
    inner = [None] * 81
    inner[0] = [text, 0, None, None, None, None, 0]
    inner[1] = [language]
    inner[2] = ["", "", "", None, None, None, None, None, None, ""]
    inner[6] = [1]
    inner[7] = 1            # streaming flag
    inner[10] = 1
    inner[11] = 0
    inner[17] = [[0]]       # turn index
    inner[18] = 0
    inner[27] = 1
    inner[30] = [4]
    inner[41] = [1]
    inner[53] = 0
    inner[59] = request_uuid
    inner[61] = []
    inner[68] = 1
    inner[79] = 1
    inner[80] = 1
    return json.dumps([None, json.dumps(inner)])


def _rotate_gemini_cookies(rq, cookie_file, cookies):
    """Refresh __Secure-1PSIDTS via RotateCookies, throttled to 60s."""
    try:
        if time.time() - cookie_file.stat().st_mtime <= 60:
            return cookies
        r = rq.post("https://accounts.google.com/RotateCookies",
                    headers={"Content-Type": "application/json",
                             "Origin": "https://accounts.google.com",
                             "Cookie": cookies},
                    data='[000,"-0000000000000000000"]',
                    impersonate="chrome", timeout=20)
        if r.status_code == 200:
            _refresh_gemini_cookies(cookie_file, cookies, r)
            return cookie_file.read_text().strip()
    except Exception:
        pass
    return cookies


def parse_gemini_reply(text):
    """StreamGenerate body: )]}' then length-prefixed JSON lines. Parse per
    line (never regex) so ']]' inside the reply cannot truncate it."""
    best = ""
    for line in text.splitlines():
        candidate = parse_gemini_frame(line)
        if len(candidate) > len(best):
            best = candidate
    return best


def _refresh_gemini_cookies(cookie_file, cookies, response):
    """Persist rotated Google session cookies from Set-Cookie headers."""
    try:
        jar = {}
        for part in cookies.split(";"):
            if "=" in part:
                k, v = part.strip().split("=", 1)
                jar[k] = v
        headers = response.headers
        raw = []
        if hasattr(headers, "get_list"):
            raw = headers.get_list("set-cookie") or []
        elif headers.get("set-cookie"):
            raw = [headers.get("set-cookie")]
        changed = False
        for header in raw:
            first = header.split(";", 1)[0]
            if "=" in first:
                k, v = first.strip().split("=", 1)
                if k in GEMINI_COOKIES and v and jar.get(k) != v:
                    jar[k] = v; changed = True
        if changed:
            cookie_file.write_text("; ".join(f"{k}={v}" for k, v in jar.items()))
            os.chmod(cookie_file, 0o600)
    except Exception:
        pass


def _gemini_session(rq, cookies):
    """curl_cffi session with a real cookie jar, chrome145 fingerprint.

    Sending cookies as a raw Cookie header with the generic "chrome"
    impersonation gets an empty 400 from StreamGenerate; the maintained
    gemini_webapi client uses a session jar + chrome145 (avoids Device
    Bound Session Credentials rejection).
    """
    session = None
    impersonate = "chrome"
    for target in ("chrome145", "chrome"):
        try:
            session = rq.Session(impersonate=target)
            impersonate = target
            break
        except Exception:
            continue
    if session is None:
        raise RuntimeError("curl_cffi Session unavailable — reinstall bridge deps")
    for part in cookies.split(";"):
        if "=" in part:
            name, value = part.strip().split("=", 1)
            if name and value:
                try:
                    session.cookies.set(name, value, domain=".google.com", secure=True)
                except Exception:
                    session.cookies.set(name, value)
    return session, impersonate


def _persist_session_cookies(cookie_file, session, fallback):
    try:
        jar = {}
        for part in fallback.split(";"):
            if "=" in part:
                k, v = part.strip().split("=", 1)
                jar[k] = v
        for cookie in session.cookies.jar:
            if cookie.name in GEMINI_COOKIES and cookie.value:
                jar[cookie.name] = cookie.value
        cookie_file.write_text("; ".join(f"{k}={v}" for k, v in jar.items()))
        os.chmod(cookie_file, 0o600)
        return cookie_file.read_text().strip()
    except Exception:
        return fallback


def _read_gemini_stream(response):
    best, last_emit = "", 0.0
    try:
        lines = response.iter_lines()
    except Exception:
        lines = response.text.splitlines()
    for raw in lines:
        line = raw.decode(errors="replace") if isinstance(raw, bytes) else str(raw)
        candidate = parse_gemini_frame(line)
        if len(candidate) > len(best):
            best = candidate
            now = time.monotonic()
            if now - last_emit >= 0.1:
                _emit({"event": "partial", "text": best})
                last_emit = now
    return best


def _gemini_anonymous(rq, text):
    """Zero-auth StreamGenerate. Verified working from a clean session:
    Google serves basic generation without cookies, while a replayed
    device-bound Chromium session gets an empty 400."""
    import random
    import uuid as _uuid
    session, _ = _gemini_session(rq, "")
    headers = {"Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
               "Origin": "https://gemini.google.com",
               "Referer": "https://gemini.google.com/"}
    r = session.get("https://gemini.google.com/app", headers=headers, timeout=20)
    if r.status_code != 200:
        return None
    tokens = extract_gemini_tokens(r.text)
    language = tokens["language"]
    params = {"hl": language, "_reqid": str(random.randint(10000, 99999)), "rt": "c"}
    if tokens["bl"]:
        params["bl"] = tokens["bl"]
    if tokens["f_sid"]:
        params["f.sid"] = tokens["f_sid"]
    request_uuid = str(_uuid.uuid4()).upper()
    payload = build_gemini_payload(text, request_uuid, language)
    url = ("https://gemini.google.com/_/BardChatUi/data/"
           "assistant.lamda.BardFrontendService/StreamGenerate")
    r = session.post(url, params=params,
                     headers={**headers, "X-Same-Domain": "1",
                              "x-goog-ext-525005358-jspb": f'["{request_uuid}",1]'},
                     data={"at": tokens["at"] or "", "f.req": payload},
                     timeout=120, stream=True)
    if r.status_code != 200:
        return None
    best = _read_gemini_stream(r)
    return best or None



_BROWSER_EXECUTABLES = {
    "brave": ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
              "brave-browser", "brave"],
    "chrome": ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
               "google-chrome", "chromium", "chromium-browser"],
    "arc": ["/Applications/Arc.app/Contents/MacOS/Arc"],
    "edge": ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
             "microsoft-edge"],
    "chromium": ["/Applications/Chromium.app/Contents/MacOS/Chromium", "chromium"],
}


def _browser_executable(browser):
    import shutil
    for candidate in _BROWSER_EXECUTABLES.get(browser, []):
        if os.path.isabs(candidate) and os.path.exists(candidate):
            return candidate
        found = shutil.which(candidate)
        if found:
            return found
    return None


def _gemini_cdp(account, text):
    """Send through the real browser profile via CDP.

    A replayed Chromium cookie jar is device-bound and gets an empty
    400; fetch() inside the logged-in profile carries the browser's own
    session proof, so the account actually matches the login.
    """
    import subprocess
    import urllib.request
    import uuid as _uuid
    source_file = account_dir(account) / "gemini-source.json"
    if not source_file.exists():
        return None
    source = json.loads(source_file.read_text())
    executable = _browser_executable(source.get("browser", ""))
    user_data_dir = source.get("user_data_dir")
    profile_directory = source.get("profile_directory")
    if not executable or not user_data_dir or not profile_directory:
        return None
    _, WebSocket, *_ = deps()
    request_uuid = str(_uuid.uuid4()).upper()
    payload = build_gemini_payload(text, request_uuid)
    # Copy a minimal profile so a running Brave (singleton lock) cannot
    # block the headless instance. Local State carries the os_crypt key.
    import shutil
    import tempfile
    copy_root = Path(tempfile.mkdtemp(prefix="origz-profile-"))
    try:
        shutil.copy2(Path(user_data_dir) / "Local State", copy_root / "Local State")
        src_profile = Path(user_data_dir) / profile_directory
        dst_profile = copy_root / profile_directory
        dst_profile.mkdir(parents=True)
        for rel in ("Network/Cookies", "Cookies", "Preferences", "Secure Preferences"):
            src = src_profile / rel
            if src.exists():
                dst = dst_profile / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
        launch_dir = str(copy_root)
    except Exception:
        launch_dir = user_data_dir
    proc = subprocess.Popen(
        [executable, "--headless=new", "--disable-gpu", "--no-first-run",
         "--remote-debugging-port=0", f"--user-data-dir={launch_dir}",
         f"--profile-directory={profile_directory}", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        port_file = Path(launch_dir) / "DevToolsActivePort"
        deadline = time.monotonic() + 20
        port = None
        while time.monotonic() < deadline:
            if port_file.exists():
                try:
                    port = port_file.read_text().splitlines()[0].strip()
                    break
                except Exception:
                    pass
            if proc.poll() is not None:
                _log_gemini_error(account, 0, "",
                                  f"cdp: browser exited early code={proc.returncode} launch_dir={'copy' if launch_dir != user_data_dir else 'original'}")
                return None
            time.sleep(0.2)
        if not port:
            _log_gemini_error(account, 0, "", "cdp: DevToolsActivePort timeout")
            return None
        targets = json.loads(urllib.request.urlopen(
            f"http://127.0.0.1:{port}/json/list", timeout=5).read())
        page = next((x for x in targets if x.get("type") == "page"), None)
        if not page:
            return None
        ws = WebSocket()
        ws.connect(page["webSocketDebuggerUrl"], timeout=15)
        seq = [0]
        def call(method, params=None):
            seq[0] += 1
            mid = seq[0]
            ws.send_str(json.dumps({"id": mid, "method": method, "params": params or {}}))
            while True:
                raw = ws.recv()[0]
                msg = json.loads(raw.decode() if isinstance(raw, bytes) else raw)
                if msg.get("id") == mid:
                    return msg
        call("Page.enable")
        call("Page.navigate", {"url": "https://gemini.google.com/app"})
        # Wait for the app page and its tokens.
        deadline = time.monotonic() + 30
        ready = False
        while time.monotonic() < deadline:
            r = call("Runtime.evaluate", {
                "expression": "document.documentElement.innerHTML.includes('SNlM0e')",
                "returnByValue": True})
            if r.get("result", {}).get("result", {}).get("value"):
                ready = True
                break
            time.sleep(0.5)
        if not ready:
            _log_gemini_error(account, 0, "", "cdp: SNlM0e token never appeared in page")
            return None
        script = """
        window.__origz = {done:false, status:0, text:"", error:""};
        (async () => {
          try {
            const html = document.documentElement.innerHTML;
            const grab = k => (html.match(new RegExp('"' + k + '":"([^"]+)"')) || [])[1] || "";
            const at = grab("SNlM0e"), bl = grab("cfb2h"), fsid = grab("FdrFJe");
            const lang = grab("TuX5cc") || "en";
            const params = new URLSearchParams({hl: lang, _reqid: String(10000 + Math.floor(Math.random()*89999)), rt: "c"});
            if (bl) params.set("bl", bl);
            if (fsid) params.set("f.sid", fsid);
            const body = new URLSearchParams({at, "f.req": PAYLOAD});
            const res = await fetch("/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?" + params, {
              method: "POST", credentials: "include",
              headers: {"Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                        "X-Same-Domain": "1",
                        "x-goog-ext-525005358-jspb": JSON.stringify([REQ_UUID, 1])},
              body});
            window.__origz.status = res.status;
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            while (true) {
              const {done, value} = await reader.read();
              if (done) break;
              window.__origz.text += decoder.decode(value, {stream:true});
            }
          } catch (e) { window.__origz.error = String(e); }
          window.__origz.done = true;
        })();
        "started"
        """.replace("PAYLOAD", json.dumps(payload)).replace("REQ_UUID", json.dumps(request_uuid))
        call("Runtime.evaluate", {"expression": script, "returnByValue": True})
        deadline = time.monotonic() + 120
        best = ""
        while time.monotonic() < deadline:
            r = call("Runtime.evaluate", {
                "expression": "JSON.stringify(window.__origz || {})",
                "returnByValue": True})
            value = r.get("result", {}).get("result", {}).get("value", "{}")
            state = json.loads(value)
            candidate = parse_gemini_reply(state.get("text", ""))
            if len(candidate) > len(best):
                best = candidate
                _emit({"event": "partial", "text": best})
            if state.get("done"):
                if state.get("status") == 200 and best:
                    return best
                _log_gemini_error(account, state.get("status", 0),
                                  state.get("text", "")[:2000],
                                  f"cdp: fetch done status={state.get('status')} error={state.get('error')}")
                return None
            time.sleep(0.3)
        return best or None
    except Exception as e:
        _log_gemini_error(account, 0, "", f"cdp: exception {type(e).__name__}: {e}")
        return None
    finally:
        try:
            proc.terminate()
        except Exception:
            pass
        try:
            shutil.rmtree(copy_root, ignore_errors=True)
        except Exception:
            pass


def gemini_send(account, text):
    """Gemini web chat using the extracted Google session cookies."""
    import random
    import uuid as _uuid
    rq, *_ = deps()
    cookie_file = account_dir(account) / "gemini-cookies.txt"
    if not cookie_file.exists():
        raise RuntimeError(f"no Gemini login for {account} — Ctrl+L and pick a browser profile signed in to Google")
    cookies = cookie_file.read_text().strip()
    _emit({"event": "progress", "step": "sending through your browser profile"})
    via_browser = _gemini_cdp(account, text)
    if via_browser:
        _emit({"event": "partial", "text": via_browser})
        return {"reply": via_browser, "via_browser": True}
    session, impersonate = _gemini_session(rq, cookies)
    # Rotate __Secure-1PSIDTS through the same session (throttled).
    try:
        if time.time() - cookie_file.stat().st_mtime > 60:
            session.post("https://accounts.google.com/RotateCookies",
                         headers={"Content-Type": "application/json",
                                  "Origin": "https://accounts.google.com"},
                         data='[000,"-0000000000000000000"]', timeout=20)
            cookies = _persist_session_cookies(cookie_file, session, cookies)
    except Exception:
        pass
    gemini_headers = {
        "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
        "Origin": "https://gemini.google.com",
        "Referer": "https://gemini.google.com/",
    }
    auth = sapisidhash(cookies)
    if auth:
        gemini_headers["Authorization"] = auth
    r = session.get("https://gemini.google.com/app", headers=gemini_headers, timeout=20)
    if r.status_code != 200:
        log = _log_gemini_error(account, r.status_code, r.text,
                                f"impersonate: {impersonate}\nphase: init")
        raise RuntimeError(
            f"gemini.google.com -> {r.status_code}: {_sanitize(r.text)[:300]}"
            + (f" (log: {log})" if log else ""))
    cookies = _persist_session_cookies(cookie_file, session, cookies)
    tokens = extract_gemini_tokens(r.text)
    if not tokens["at"]:
        _emit({"event": "progress",
               "step": "no authenticated token, retrying anonymously"})
        anonymous = _gemini_anonymous(rq, text)
        if anonymous:
            _emit({"event": "partial", "text": anonymous})
            return {"reply": anonymous, "anonymous": True}
        raise RuntimeError("Gemini token (SNlM0e) not found — profile may not be signed in to Google; Ctrl+L again")
    language = tokens["language"]
    params = {"hl": language, "_reqid": str(random.randint(10000, 99999)), "rt": "c"}
    if tokens["bl"]:
        params["bl"] = tokens["bl"]
    if tokens["f_sid"]:
        params["f.sid"] = tokens["f_sid"]
    auth = sapisidhash(cookies)
    if auth:
        gemini_headers["Authorization"] = auth
    request_uuid = str(_uuid.uuid4()).upper()
    payload = build_gemini_payload(text, request_uuid, language)
    url = ("https://gemini.google.com/_/BardChatUi/data/"
           "assistant.lamda.BardFrontendService/StreamGenerate")
    r = session.post(url, params=params,
                     headers={**gemini_headers, "X-Same-Domain": "1",
                              "x-goog-ext-525005358-jspb": f'["{request_uuid}",1]'},
                     data={"at": tokens["at"], "f.req": payload},
                     timeout=120, stream=True)
    if r.status_code != 200:
        body = r.text
        diagnostics = (
            f"impersonate: {impersonate} language: {language} "
            f"sapisidhash: {'yes' if gemini_headers.get('Authorization') else 'no'}\n"
            f"params: {sorted(params)}\n"
            f"tokens: at={'yes' if tokens['at'] else 'no'} "
            f"bl={'yes' if tokens['bl'] else 'no'} "
            f"f.sid={'yes' if tokens['f_sid'] else 'no'}\n"
            f"cookie_names: {sorted({c.split('=', 1)[0].strip() for c in cookies.split(';') if '=' in c})}\n"
            f"prompt_chars: {len(text)} payload_chars: {len(payload)}\n"
            f"response_headers: {_sanitize(str(dict(r.headers)))[:500]}")
        log = _log_gemini_error(account, r.status_code, body, diagnostics)
        _emit({"event": "progress",
               "step": "authenticated session rejected, retrying anonymously"})
        anonymous = _gemini_anonymous(rq, text)
        if anonymous:
            _emit({"event": "partial", "text": anonymous})
            return {"reply": anonymous, "anonymous": True}
        raise RuntimeError(
            f"Gemini StreamGenerate -> {r.status_code}: {_sanitize(body)[:300]}"
            + (f" (log: {log})" if log else ""))
    cookies = _persist_session_cookies(cookie_file, session, cookies)
    best = _read_gemini_stream(r)
    if not best:
        raise RuntimeError("Gemini reply could not be parsed — Google may have changed the web endpoint; try Ctrl+L to refresh the session")
    _emit({"event": "partial", "text": best})
    return {"reply": best}


def handle(req):
    cmd, account = req["cmd"], req.get("account", "muse-office")
    if cmd == "gemini_candidates":
        return [{k: v for k, v in c.items() if k != "cookies"} | {"index": i}
                for i, c in enumerate(gemini_candidates())]
    if cmd == "gemini_use_candidate":
        c = gemini_candidates()[req["index"]]
        path = account_dir(account) / "gemini-cookies.txt"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(c["cookies"]); os.chmod(path, 0o600)
        source = {k: c.get(k) for k in
                  ("browser", "profile", "user_data_dir", "profile_directory")}
        (path.parent / "gemini-source.json").write_text(json.dumps(source))
        return {"source": f"{c['browser']} · {c['profile']}"}
    if cmd == "gemini_send":
        return gemini_send(account, req["text"])
    if cmd == "candidates":
        return [{k: v for k, v in c.items() if k != "cookies"} | {"index": i}
                for i, c in enumerate(candidates())]
    if cmd == "use_candidate":
        c = candidates()[req["index"]]
        save_cookies(account, c["cookies"])
        GATEWAYS.pop(account, None)
        gw = gateway(account)
        sessions = gw.call("sessions.list").get("sessions", [])
        return {"vm_id": gw.vm_id, "sessions": len(sessions),
                "source": f"{c['browser']} · {c['profile']}"}
    if cmd == "status":
        gw = gateway(account)
        return {"account": account, "vm_id": gw.vm_id,
                "sessions": gw.call("sessions.list").get("sessions", [])}
    if cmd == "call":
        return gateway(account).call(req["method"], req.get("body"), req.get("query"))
    if cmd == "threads":
        sessions = gateway(account).call("sessions.list").get("sessions", [])
        return [{"id": s.get("session_id"), "title": s.get("title") or "(untitled)",
                 "pinned": bool(s.get("pinned"))} for s in sessions if not s.get("archived")]
    if cmd == "history":
        events = history_events(gateway(account), req.get("thread"), req.get("limit", 30))
        return [{"role": str(e.get("payload", {}).get("role") or e.get("event_name", "assistant")).replace("message.", ""),
                 "text": event_text(e)} for e in events if event_text(e)]
    if cmd == "send":
        return send(account, req["text"], req.get("thread"), req.get("wait", 180))
    if cmd == "new_session":
        gw = gateway(account)
        res = gw.call("session.start", {"method": "/api/session/start",
                                        "params": {"origin": "fresh", "lifecycle": "persistent"}})
        sid = res.get("session_id") or res.get("id") or ""
        if req.get("title") and sid:
            gw.call("session.rename", {"session_id": sid, "title": req["title"]})
        return {"session_id": sid}
    raise RuntimeError(f"unknown cmd {cmd}")


def _serve(req):
    try:
        result = {"id": req.get("id"), "ok": True, "result": handle(req)}
    except Exception as e:
        if req.get("cmd") not in ("candidates", "gemini_candidates"):
            GATEWAYS.pop(req.get("account", "muse-office"), None)
        result = {"id": req.get("id"), "ok": False, "error": str(e)}
    _emit(result)


def main():
    # One thread per request: a long chat send must not block panel loads.
    # Each gateway still serializes its own calls with its lock, and the
    # send poll loop releases it between history checks.
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        threading.Thread(target=_serve, args=(req,), daemon=True).start()


if __name__ == "__main__":
    main()
