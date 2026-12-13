#!/usr/bin/env python3
"""Loopback server for a Chaturbate / mmcdn token master playlist (Linux/macOS twin of the Windows helper's token-master mode).

usage: gridplayer-cbmaster.py <https://edge....mmcdn.com/.../llhls.m3u8?token=...[#gp_source=<room page>]>

The master's token is single-use, so GridPlayer must never fetch it. This fetches it ONCE, makes the
URIs absolute, cuts it down to the best variant (+ its audio rendition) and serves that cached text on
http://127.0.0.1:<port>/<room>.m3u8, printing that URL with #gp_source=<room page> appended. Never calls
chaturbate.com. If the one fetch fails, it prints the room page URL instead (GridPlayer's own resolver
plays that). Then it detaches and keeps serving until GridPlayer has been gone for 3 minutes (8 h at most).
Prints nothing if the URL is not a token master.
"""
import os, re, ssl, subprocess, sys, threading, time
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
    master = ""
    last = time.time()

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *a): pass
    def do_HEAD(self): self.do_GET()
    def do_GET(self):
        body = State.master.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.apple.mpegurl")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        State.last = time.time()

def gridplayer_running():
    try:
        return subprocess.run(["pgrep", "-if", "gridplayer"], stdout=subprocess.DEVNULL).returncode == 0
    except Exception:
        return True

def main():
    raw = sys.argv[1] if len(sys.argv) > 1 else ""
    url, src = split_source(raw)
    if not url.startswith("http") or ".m3u8" not in url.lower() or not re.search(r"[?&]token=", url, re.I):
        return 1
    slug = mmcdn_slug(url)
    if not slug:
        return 1
    page = room_page(slug, src)
    try:
        body = http_get(url)
        if "#EXT-X-STREAM-INF" not in body.upper():
            raise ValueError("no variants")
        text = with_marker(best_variant(absolutize(url, body)), page)
    except Exception:
        # The single fetch failed (e.g. 403): give GridPlayer the room page instead.
        if page:
            print(page, flush=True)
        return 0
    State.master = text
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    port = srv.server_address[1]
    out = "http://127.0.0.1:%d/%s.m3u8" % (port, quote(slug, safe=""))
    if page:
        out += "#gp_source=" + quote(page, safe="")
    print(out, flush=True)
    if os.fork() != 0:
        os._exit(0)
    os.setsid()
    dn = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(dn, fd)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    start = time.time()
    while time.time() - start < 8 * 3600:
        time.sleep(5)
        if time.time() - State.last > 180 and not gridplayer_running():
            break
    return 0

if __name__ == "__main__":
    sys.exit(main())
