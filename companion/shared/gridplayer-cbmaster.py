#!/usr/bin/env python3
"""Loopback server for Chaturbate / mmcdn streams (Linux/macOS twin of the Windows helper).

usage: gridplayer-cbmaster.py <url>   where <url> is one of
  1. a video chunklist  https://edge....mmcdn.com/.../chunklist_..._llhls.m3u8?session=...
       #gp_audio=<audio chunklist>&gp_source=<room page>&gp_diag=<text>&gp_bw=..&gp_res=..&gp_codecs=..&gp_fps=..
     (the extension fetched the master inside Chrome and picked the variant): a one-variant master is built
     locally, with no upstream fetch at all.
  2. a single-use token master  .../llhls.m3u8?token=...[#gp_source=<room page>]: it is fetched ONCE, cut to the
     best variant (+ audio) and cached.
  3. a room page with #gp_diag=<text>: just logged and cleaned.
The master text is served on http://127.0.0.1:<port>/<room>.m3u8, and that URL is printed with
#gp_source=<room page> appended. Never calls chaturbate.com. On failure (token-master fetch failed, invalid pair, a room page) it prints
NOTHING and exits 3: the room page never plays in GridPlayer, so the launcher must not start it.
For a chunklist pair the chunklists and segments are fetched through this server (paths /cb/<n>/...),
like the loopback proxies for other sites; GRIDPLAYER_CB_PROXY=0 serves the direct CDN URLs instead.
Exit status 3 = "handled, do not launch GridPlayer". Then it detaches and keeps serving until GridPlayer
has been gone for 3 minutes (8 h at most). gp_diag is logged to ${TMPDIR:-/tmp}/GridPlayer/cb.log and never
passed on. Prints nothing if the URL is none of these.
"""
import os, re, ssl, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, unquote, urljoin, urlparse
from urllib.request import Request, urlopen

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
RESERVED = set("livesession live session stream streams origin edge v1 playlist chunklist index master llhls hls "
               "media video audio default token tokens api static thumb ri".split())
CLEAN = re.compile(r"^https?://[^\s\x00-\x1f\x7f]+$", re.I)

def mmcdn_slug(url):
    try:
        u = urlparse(url)
    except Exception:
        return None
    host = (u.hostname or "").lower()
    if not (host == "mmcdn.com" or host.endswith(".mmcdn.com")):
        return None
    m = re.search(r"/origin\.([A-Za-z0-9_]{2,40})\.[A-Za-z0-9]{8,}(?:/|$)", u.path, re.I)
    if not m or m.group(1).lower() in RESERVED:
        return None
    return m.group(1)

def split_source(url):
    """(url without gp_source, decoded gp_source or None)."""
    h = url.find("#")
    if h < 0:
        return url, None
    base, frag = url[:h], url[h + 1:]
    m = re.search(r"(?:^|&)gp_source=([^&]*)", frag, re.I)
    if not m:
        return url, None
    try:
        src = unquote(m.group(1))
    except Exception:
        src = None
    if src is not None and not CLEAN.match(src):
        src = None
    rest = re.sub(r"(?:^|&)gp_source=[^&]*", "", frag, flags=re.I).strip("&")
    return (base + "#" + rest if rest else base), src

def log_path():
    d = os.path.join(os.environ.get("TMPDIR", tempfile.gettempdir()), "GridPlayer")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, "cb.log")

def redact(s):
    s = re.sub(r"((?:token|session)(?:=|%3D))([^&#\s]{0,20})[^&#\s]*", r"\1\2...", s or "", flags=re.I)
    return s[:260] + "..." if len(s) > 260 else s

def cb_log(msg):
    try:
        p = log_path()
        if os.path.exists(p) and os.path.getsize(p) > 512 * 1024:
            os.remove(p)
        with open(p, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
    except Exception:
        pass

def take_param(url, key):
    """(url without key in its fragment, decoded value or None)."""
    h = url.find("#")
    if h < 0:
        return url, None
    base, frag = url[:h], url[h + 1:]
    m = re.search(r"(?:^|&)" + re.escape(key) + r"=([^&]*)", frag, re.I)
    if not m:
        return url, None
    try:
        val = unquote(m.group(1))
    except Exception:
        val = m.group(1)
    rest = re.sub(r"(?:^|&)" + re.escape(key) + r"=[^&]*", "", frag, flags=re.I).strip("&")
    return (base + "#" + rest if rest else base), val

def clean_mmcdn(u):
    if not u or not re.match(r"^https?://[^\s\x00-\x1f\x7f\"']+$", u, re.I):
        return False
    host = (urlparse(u).hostname or "").lower()
    return host == "mmcdn.com" or host.endswith(".mmcdn.com")

def build_pair_master(video, audio, bw, res, codecs, fps):
    if not clean_mmcdn(video) or (audio and not clean_mmcdn(audio)):
        return None
    if not (bw and re.match(r"^\d{1,12}$", bw) and int(bw) > 0):
        bw = "5000000"
    out = ["#EXTM3U", "#EXT-X-VERSION:6"]
    if audio:
        out.append('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio",DEFAULT=YES,AUTOSELECT=YES,URI="%s"' % audio)
    inf = "#EXT-X-STREAM-INF:BANDWIDTH=" + bw
    if res and re.match(r"^\d{2,5}x\d{2,5}$", res):
        inf += ",RESOLUTION=" + res
    if fps and re.match(r"^\d{1,3}(\.\d{1,3})?$", fps):
        inf += ",FRAME-RATE=" + fps
    if codecs and re.match(r"^[A-Za-z0-9.,]{3,80}$", codecs):
        inf += ',CODECS="%s"' % codecs
    if audio:
        inf += ',AUDIO="audio"'
    out += [inf, video]
    return "\n".join(out) + "\n"

def probe(what, url):
    """Log-only GET of a chunklist: browser-like headers, then a bare player UA."""
    for label, hdrs in (("browser-headers", {"User-Agent": UA, "Referer": "https://chaturbate.com/", "Origin": "https://chaturbate.com"}),
                        ("player-UA", {"User-Agent": "VLC/3.0.20 LibVLC/3.0.20"})):
        try:
            with urlopen(Request(url, headers=hdrs), timeout=8, context=ssl.create_default_context()) as r:
                cb_log("probe %s %s: %s first=[%s]" % (what, label, r.status, r.read(48).decode("utf-8", "replace").replace("\n", " ")))
        except Exception as e:
            body = ""
            try:
                body = e.read(120).decode("utf-8", "replace").replace("\n", " ")  # HTTPError
            except Exception:
                pass
            cb_log("probe %s %s: %s %s%s" % (what, label, getattr(e, "code", type(e).__name__), getattr(e, "reason", ""),
                                             " body=[%s]" % redact(body) if body else ""))

def room_page(slug, src):
    if src:
        return src
    if slug and re.match(r"^[A-Za-z0-9_]{2,40}$", slug) and slug.lower() not in RESERVED:
        return "https://chaturbate.com/%s/" % slug
    return None

def http_get(url, timeout=10):
    req = Request(url, headers={"User-Agent": UA, "Referer": "https://chaturbate.com/",
                                "Origin": "https://chaturbate.com",
                                "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, */*"})
    with urlopen(req, timeout=timeout, context=ssl.create_default_context()) as r:
        return r.read().decode("utf-8", "replace")

def absolutize(url, body):
    out = []
    for line in body.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line.startswith("#"):
            line = re.sub(r'URI="([^"]+)"', lambda m: 'URI="' + urljoin(url, m.group(1)) + '"', line)
        elif line.strip():
            line = urljoin(url, line.strip())
        out.append(line)
    return "\n".join(out) + "\n"

def best_variant(text):
    try:
        lines = text.split("\n")
        best, best_bw = -1, -1
        for i in range(len(lines) - 1):
            if lines[i].upper().startswith("#EXT-X-STREAM-INF"):
                m = re.search(r"(?<![A-Za-z-])BANDWIDTH=(\d+)", lines[i], re.I)
                bw = int(m.group(1)) if m else 0
                nxt = lines[i + 1].strip()
                if bw > best_bw and nxt and not nxt.startswith("#"):
                    best, best_bw = i, bw
        if best < 0:
            return text
        out = ["#EXTM3U"]
        out += [l for l in lines if l.upper().startswith(("#EXT-X-VERSION", "#EXT-X-INDEPENDENT-SEGMENTS"))]
        gm = re.search(r'AUDIO="([^"]*)"', lines[best], re.I)
        if gm:
            pick = None
            for l in lines:
                if l.upper().startswith("#EXT-X-MEDIA") and re.search(r"TYPE=AUDIO", l, re.I) \
                        and re.search(r'GROUP-ID="' + re.escape(gm.group(1)) + '"', l, re.I):
                    if pick is None or (re.search(r"DEFAULT=YES", l, re.I) and not re.search(r"DEFAULT=YES", pick, re.I)):
                        pick = l
            if pick is None:
                return text
            out.append(pick)
        out += [lines[best], lines[best + 1].strip()]
        return "\n".join(out) + "\n"
    except Exception:
        return text

def with_marker(text, page):
    if not page or not CLEAN.match(page) or "#EXT-X-SEND-TO-GRIDPLAYER:" in text:
        return text
    lines = text.split("\n")
    if lines and lines[0].startswith("#EXTM3U"):
        lines.insert(1, "#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=" + page)
    return "\n".join(lines)

class State:
    proxy = False
    master = ""
    last = time.time()

class Proxy:
    port = 0
    by_id = {}
    ids = {}
    logged = 0
    lock = threading.Lock()

def proxy_local(absu):
    with Proxy.lock:
        i = Proxy.ids.get(absu)
        if i is None:
            i = str(len(Proxy.ids) + 1)
            Proxy.ids[absu] = i
            Proxy.by_id[i] = absu
    name = re.sub(r"[^A-Za-z0-9_.-]", "_", urlparse(absu).path.rsplit("/", 1)[-1] or "media")
    return "http://127.0.0.1:%d/cb/%s/%s" % (Proxy.port, i, name)

def proxy_rewrite(text, base):
    out = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line.startswith("#"):
            line = re.sub(r'URI="([^"]+)"', lambda m: 'URI="' + proxy_local(urljoin(base, m.group(1)) if base else m.group(1)) + '"', line)
        elif line.strip():
            line = proxy_local(urljoin(base, line.strip()) if base else line.strip())
        out.append(line)
    return "\n".join(out)

def proxy_fetch(upstream, rng, method):
    hdrs = {"User-Agent": UA, "Referer": "https://chaturbate.com/", "Origin": "https://chaturbate.com", "Accept": "*/*"}
    if rng:
        hdrs["Range"] = rng
    req = Request(upstream, headers=hdrs, method=method)
    try:
        return urlopen(req, timeout=15, context=ssl.create_default_context())
    except Exception as e:
        if hasattr(e, "code"):
            return e          # HTTPError: pass the upstream status through
        raise

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *a): pass
    def do_HEAD(self): self.do_GET()
    def do_GET(self):
        m = re.match(r"^/cb/(\d+)/", self.path)
        if m and Proxy.port:
            return self.proxy(m.group(1))
        body = State.master.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.apple.mpegurl")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        State.last = time.time()

    def proxy(self, i):
        State.last = time.time()
        upstream = Proxy.by_id.get(i)
        if not upstream:
            self.send_response(404); self.send_header("Content-Length", "0"); self.end_headers(); return
        is_head = self.command == "HEAD"
        try:
            r = proxy_fetch(upstream, self.headers.get("Range"), "HEAD" if is_head else "GET")
            code = r.code if hasattr(r, "code") else r.status
            is_pl = ".m3u8" in urlparse(upstream).path.lower()
            if code >= 400 or is_pl or Proxy.logged < 6:
                Proxy.logged += 1
                cb_log("proxy %s %s -> %s" % ("HEAD" if is_head else "GET", redact(upstream), code))
            if is_pl and 200 <= code < 300 and not is_head:
                body = proxy_rewrite(r.read().decode("utf-8", "replace"), r.geturl() or upstream).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(code)
            for h in ("Content-Type", "Content-Length", "Content-Range"):
                v = r.headers.get(h) if r.headers else None
                if v:
                    self.send_header(h, v)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if not is_head:
                while True:
                    chunk = r.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except Exception as e:
            cb_log("proxy error %s: %s" % (type(e).__name__, e))
            try:
                self.send_response(502); self.send_header("Content-Length", "0"); self.end_headers()
            except Exception:
                pass

def gridplayer_running():
    try:
        return subprocess.run(["pgrep", "-if", "gridplayer"], stdout=subprocess.DEVNULL).returncode == 0
    except Exception:
        return True

def serve(text, slug, page):
    State.master = text
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    port = srv.server_address[1]
    if State.proxy:
        Proxy.port = port
        State.master = proxy_rewrite(text, None)
        cb_log("proxy: chunklists and segments are fetched through 127.0.0.1 (GRIDPLAYER_CB_PROXY=0 turns this off)")
    out = "http://127.0.0.1:%d/%s.m3u8" % (port, quote(slug or "stream", safe=""))
    if page:
        out += "#gp_source=" + quote(page, safe="")
    print(out, flush=True)
    return srv

def detach(srv, after=None):
    if os.fork() != 0:
        os._exit(0)
    os.setsid()
    dn = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(dn, fd)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    if after:
        threading.Thread(target=after, daemon=True).start()
    start = time.time()
    while time.time() - start < 8 * 3600:
        time.sleep(5)
        if time.time() - State.last > 180 and not gridplayer_running():
            break

def main():
    raw = sys.argv[1] if len(sys.argv) > 1 else ""
    raw, diag = take_param(raw, "gp_diag")
    host = (urlparse(raw.split("#")[0]).hostname or "").lower()
    is_mmcdn = host == "mmcdn.com" or host.endswith(".mmcdn.com")
    has_pair = bool(re.search(r"#(?:.*&)?gp_(?:audio|bw)=", raw))
    is_token = ".m3u8" in raw.lower() and bool(re.search(r"[?&]token=", raw.split("#")[0], re.I))
    kind = ("chunklist pair" if is_mmcdn and has_pair and not is_token else
            "token master" if is_mmcdn and is_token else
            "room page" if re.match(r"^https?://([a-z0-9-]+\.)*(chaturbate\.(com|eu|global)|uncams\.com)/", raw, re.I) else
            "mmcdn url" if is_mmcdn else None)
    if kind or diag:
        cb_log("incoming type=%s url=%s%s" % (kind or "other", redact(raw), " ext-diag=[%s]" % redact(diag) if diag else ""))

    if is_mmcdn and has_pair and not is_token:
        url, audio = take_param(raw, "gp_audio")
        url, bw = take_param(url, "gp_bw")
        url, res = take_param(url, "gp_res")
        url, codecs = take_param(url, "gp_codecs")
        url, fps = take_param(url, "gp_fps")
        url, _bridge = take_param(url, "gp_bridge")
        url, _master = take_param(url, "gp_master")   # all-quality master: Windows helper only (1.9.8.0)   # Chrome bridge: Windows helper only (1.9.7.0)
        url, src = split_source(url)
        slug = mmcdn_slug(url)
        if not slug and src:
            m = re.match(r"^https?://[^/]+/([A-Za-z0-9_]{2,40})/?(?:[?#].*)?$", src)
            slug = m.group(1) if m else None
        page = room_page(slug, src)
        text = build_pair_master(url, audio, bw, res, codecs, fps)
        if not text:
            cb_log("pair: invalid input, nothing launched")
            return 3
        cb_log("pair: built one-variant master video=%s audio=%s bw=%s res=%s codecs=%s fps=%s" %
               (redact(url), redact(audio) if audio else "(none)", bw, res, codecs, fps))
        State.proxy = os.environ.get("GRIDPLAYER_CB_PROXY", "1") != "0"
        srv = serve(with_marker(text, page), slug, page)
        detach(srv, lambda: (probe("video", url), audio and probe("audio", audio)))
        return 0

    url, src = split_source(raw)
    if not (url.startswith("http") and ".m3u8" in url.lower() and re.search(r"[?&]token=", url, re.I)):
        if kind == "room page":
            # Room pages play in GridPlayer's own yt-dlp again: pass on (without gp_diag).
            cb_log("room page received, passing to GridPlayer")
            print(raw, flush=True)
            return 0
        if diag:
            print(raw, flush=True)   # other URLs that only carried gp_diag: pass on without it
            return 0
        return 1
    slug = mmcdn_slug(url)
    if not slug:
        return 1
    page = room_page(slug, src)
    try:
        body = http_get(url)
        cb_log("token master GET %s -> 200" % redact(url))
        if "#EXT-X-STREAM-INF" not in body.upper():
            raise ValueError("no variants, first=[%s]" % redact(body[:120].replace("\n", " ")))
        text = with_marker(best_variant(absolutize(url, body)), page)
    except Exception as e:
        body = ""
        try:
            body = e.read(120).decode("utf-8", "replace").replace("\n", " ")
        except Exception:
            pass
        cb_log("token master GET %s failed: %s %s%s; nothing launched (no room-page fallback)" %
               (redact(url), getattr(e, "code", type(e).__name__), getattr(e, "reason", e),
                " body=[%s]" % redact(body) if body else ""))
        return 3
    detach(serve(text, slug, page))
    return 0

if __name__ == "__main__":
    sys.exit(main())
