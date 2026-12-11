#!/usr/bin/env python3
"""Loopback HLS server for Stripchat / xhamsterlive streams (Linux/macOS twin of the Windows helper's Stripchat mode).

usage: gridplayer-stripchat.py <master-or-variant.m3u8 URL on doppiocdn.*>
Prints the loopback URL (http://127.0.0.1:<port>/stripchat/<room>.m3u8 or
/xhamsterlive/<room>.m3u8) of a master that lists every variant (best first), each served as a
decoded media playlist, with the source page as #EXT-X-SESSION-DATA. Then detaches and keeps
serving until GridPlayer has been gone for 3 minutes (8 h at most). Prints nothing on failure.

How the stream works: the master is public. Variant playlists need psch=v2&pkey=<a key from the master's
#EXT-X-MOUFLON:PSCH lines> and then list placeholder segment URLs (".../media.mp4"); the real URL is in the
preceding #EXT-X-MOUFLON:URI line, with its filename token obfuscated (reversed base64, XOR sha256(pdkey)).
The pkey -> pdkey pairs ship in the site's player JS and are listed below. The media itself is plain fMP4.
"""
import base64, hashlib, itertools, os, re, subprocess, sys, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
KEYS = {
    "Zokee2OhPh9kugh4": "Quean4cai9boJa5a", "Zeechoej4aleeshi": "ubahjae7goPoodi6",
    "Ook7quaiNgiyuhai": "EQueeGh2kaewa3ch", "Fq6m2TO2ZeBkRPm9": "xb6di1NF9EFXHUwb",
    "GrRncsoByZmsiT6L": "NigHYyOD9l4rvAEb", "1Dzcc6OjP73LKbtI": "Y64UVwX5RrIWnOLp",
    "N2oLovTIXb0o28Uj": "ABE7Sj8jh3oPM2ae", "NTK9aqcLmNFMWrpQ": "tOcYOap4Ty1l9Jzb",
    "7uUnbD0jMCB9GH32": "lzCQ6QBTnLpB0zMF", "Ohi7eTRBpkAuML0l": "kExe29N2sLFrHGqu",
    "OLzu7QlySkG2fVRn": "CsovScFH9VirSJ4Z",
}
DETECT = re.compile(r"^https?://[a-z0-9.-]*\.doppiocdn\d*\.[a-z]+/(hls/\d+/master/[^?#]*\.m3u8|[^/?#]+/\d+/[^?#]*\.m3u8)", re.I)
ROOM = re.compile(r"^https?://(?:www\.)?(?:[a-z0-9-]+\.)*(stripchat|xhamsterlive)\.[a-z.]+/([A-Za-z0-9_.%-]{2,80})/?$", re.I)

def site_from_url(url):
    m = re.search(r"(?:^|\.)(xhamsterlive|stripchat)\.", url or "", re.I)
    return "xhamsterlive" if m and m.group(1).lower() == "xhamsterlive" else "stripchat"

def room_from_url(url):
    m = ROOM.match((url or "").split("#")[0].rstrip("/"))
    if not m:
        return None
    try:
        from urllib.parse import unquote
        return unquote(m.group(2))
    except Exception:
        return m.group(2)

def path_segment(s):
    from urllib.parse import quote
    s = (s or "room").replace("/", "").replace("\\", "")[:80]
    return quote(s, safe="")

def set_source(page):
    if not page:
        return
    State.page = page.split("#")[0].rstrip("/")
    r = room_from_url(State.page)
    if r:
        State.room = r
    State.site = site_from_url(State.page)

def init_from_page(page):
    set_source(page)
    code, html = http_get(page)
    if code != 200 or not html:
        return False
    m = re.search(r'"streamName"\s*:\s*"(\d+)"', html)
    if not m:
        return False
    sid = m.group(1)
    hm = re.search(r'"hlsStreamHost"\s*:\s*"([a-z0-9.-]+)"', html, re.I)
    host = hm.group(1) if hm else "doppiocdn.media"
    master = "https://edge-hls.%s/hls/%s/master/%s_auto.m3u8" % (host, sid, sid)
    State.id = sid
    c, body = http_get(master)
    return c == 200 and parse_master(master, body)

def http_get(url):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/vnd.apple.mpegurl,*/*;q=0.8"})
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, None
    except Exception:
        return 0, None

def strip_params(url):
    base, _, q = url.partition("?")
    keep = [x for x in q.split("&") if x and x.split("=")[0].lower() not in ("psch", "pkey", "_hls_msn", "_hls_part", "_hls_skip")]
    keep = ["playlistType=standard" if x.lower() == "playlisttype=lowlatency" else x for x in keep]
    return base + ("?" + "&".join(keep) if keep else "")

class State:
    master = None; variants = []; pkey = next(iter(KEYS)); port = 0
    site = "stripchat"; room = None; page = None; id = None
    lock = threading.Lock()

def inf_from_url(url):
    m = re.search(r"_(\d+p)\.m3u8", url or "", re.I)
    if not m:
        return "#EXT-X-STREAM-INF:BANDWIDTH=5000000,NAME=\"source\""
    name = m.group(1)
    try:
        h = int(name[:-1])
    except ValueError:
        h = 0
    w = 1920 if h >= 1080 else 1280 if h >= 720 else 854 if h >= 480 else 426
    bw = 6000000 if h >= 1080 else 2500000 if h >= 720 else 1200000 if h >= 480 else 600000
    return "#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=%dx%d,CODECS=\"avc1.4d401f,mp4a.40.2\",NAME=\"%s\"" % (bw, w, h, name)

def parse_master(master_url, body):
    if not body or "#EXT-X-STREAM-INF" not in body:
        return False
    lines = body.replace("\r\n", "\n").split("\n")
    pkey, found = None, []
    for i, l in enumerate(lines):
        m = re.match(r"#EXT-X-MOUFLON:PSCH:v2:(\S+)", l)
        if m and pkey is None and m.group(1) in KEYS:
            pkey = m.group(1)
        if l.startswith("#EXT-X-STREAM-INF") and i + 1 < len(lines) and lines[i + 1].strip() and not lines[i + 1].startswith("#"):
            b = re.search(r"(?<![A-Za-z-])BANDWIDTH=(\d+)", l)
            bw = int(b.group(1)) if b else 0
            found.append((bw, l, strip_params(urljoin(master_url, lines[i + 1].strip()))))
    if not found:
        return False
    found.sort(key=lambda x: -x[0])
    with State.lock:
        State.variants = [{"inf": inf, "url": url} for _, inf, url in found]
        State.master = master_url
        if pkey:
            State.pkey = pkey
    return True

def build_master():
    with State.lock:
        vs = list(State.variants)
        port = State.port
    out = ["#EXTM3U"]
    # Custom marker so the Chrome extension can offer "Open source page" on this playlist's tab.
    if State.page and re.match(r"^https?://[^\s\x00-\x1f\x7f]+$", State.page, re.I):
        out.append("#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=" + State.page)
    out += ["#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"]
    if State.page:
        out.append("# source-url: " + State.page)
        val = State.page.replace("\\", "\\\\").replace('"', '\\"')
        out.append('#EXT-X-SESSION-DATA:DATA-ID="com.gridplayer.source-url",VALUE="%s"' % val)
    for i, v in enumerate(vs):
        out.append(v["inf"])
        out.append("http://127.0.0.1:%d/v%d.m3u8" % (port, i))
    return "\n".join(out) + "\n"

def decode_token(enc, pdkey):
    try:
        data = base64.b64decode(enc[::-1].rstrip("=") + "==")
        key = hashlib.sha256(pdkey.encode()).digest()
        r = bytes(a ^ b for a, b in zip(data, itertools.cycle(key))).decode("ascii")
        return r if re.fullmatch(r"[A-Za-z0-9]{6,}", r) else None
    except Exception:
        return None

def decode_url(uri, pkey):
    m = re.match(r"^(.*_)([A-Za-z0-9+/=]{16,})(_\d+\.[A-Za-z0-9]+(?:\?.*)?)$", uri)
    if not m:
        return uri
    plain = decode_token(m.group(2), KEYS[pkey]) if pkey in KEYS else None
    if plain is None:
        for pd in KEYS.values():
            plain = decode_token(m.group(2), pd)
            if plain:
                break
    return m.group(1) + plain + m.group(3) if plain else None

def rewrite_variant(body, base, pkey):
    out, pending, any_seg = [], None, False
    for l in body.replace("\r\n", "\n").split("\n"):
        l = l.rstrip()
        if l.startswith("#EXT-X-MOUFLON:URI:"):
            pending = decode_url(l[len("#EXT-X-MOUFLON:URI:"):], pkey)
            if pending is None:
                return None
            continue
        if not l or l.startswith("#EXT-X-MOUFLON") or l.startswith(("#EXT-X-PART", "#EXT-X-PRELOAD-HINT", "#EXT-X-SERVER-CONTROL", "#EXT-X-RENDITION-REPORT")):
            continue
        if l.startswith("#"):
            out.append(re.sub(r'URI="([^"]+)"', lambda m: 'URI="%s"' % urljoin(base, m.group(1)), l))
            continue
        if pending:
            out.append(pending); pending = None; any_seg = True
        elif not l.endswith("/media.mp4"):
            out.append(urljoin(base, l)); any_seg = True
    return "\n".join(out) + "\n" if any_seg else None

def variant_playlist(idx=0):
    for attempt in range(2):
        with State.lock:
            pk = State.pkey
            vu = State.variants[idx]["url"] if 0 <= idx < len(State.variants) else None
        if not vu:
            return None
        code, body = http_get(vu + ("&" if "?" in vu else "?") + "psch=v2&pkey=" + pk)
        if code == 200 and body and "#EXTM3U" in body:
            r = rewrite_variant(body, vu, pk)
            if r:
                return r
        if attempt == 0:
            mu = State.master
            if not mu:
                break
            c, b = http_get(mu)
            if not (c == 200 and parse_master(mu, b)):
                break
    return None

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *a): pass
    def _send(self, code, body=b""):
        self.send_response(code)
        self.send_header("Content-Type", "application/vnd.apple.mpegurl")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)
        H.last = time.time()
    def do_HEAD(self): self.do_GET()
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        m = re.match(r"/v(\d+)\.m3u8", path, re.I)
        if m or path.startswith("/v.m3u8"):
            v = variant_playlist(int(m.group(1)) if m else 0)
            return self._send(200, v.encode()) if v else self._send(404)
        self._send(200, build_master().encode())
H.last = time.time()

def gridplayer_running():
    try:
        return subprocess.run(["pgrep", "-if", "gridplayer"], stdout=subprocess.DEVNULL).returncode == 0
    except Exception:
        return True

def main():
    url = sys.argv[1] if len(sys.argv) > 1 else ""
    gsm = re.search(r"[?&]gp_source=([^&#]+)", url or "", re.I)
    if gsm:
        from urllib.parse import unquote
        try:
            set_source(unquote(gsm.group(1)))
        except Exception:
            pass
        url = re.sub(r"([?&])gp_source=[^&#]*&?", r"\1", url).rstrip("?&")
    if ROOM.match((url or "").split("#")[0].rstrip("/")):
        if not init_from_page(url.split("#")[0].rstrip("/")):
            return 1
    elif DETECT.match(url or ""):
        m = re.search(r"/(?:hls/)?(\d+)(?:/master)?/", url)
        State.id = m.group(1) if m else "room"
        if not State.room:
            State.room = State.id
        if re.search(r"/hls/\d+/master/", url):
            code, body = http_get(url)
            if not (code == 200 and parse_master(url, body)):
                return 1
        else:
            vu = strip_params(url)
            State.variants = [{"inf": inf_from_url(vu), "url": vu}]
            um = re.search(r"[?&]pkey=([^&#]+)", url)
            cands = ([um.group(1)] if um and um.group(1) in KEYS else []) + list(KEYS)
            for k in cands:
                State.pkey = k
                if variant_playlist(0):
                    break
            else:
                return 1
    else:
        return 1
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    State.port = srv.server_address[1]
    room = State.room or State.id or "room"
    out = "http://127.0.0.1:%d/%s/%s.m3u8" % (State.port, State.site, path_segment(room))
    # Carry the source page in the fragment so the extension can offer / auto-open it.
    if State.page and re.match(r"^https?://[^\s\x00-\x1f\x7f]+$", State.page, re.I):
        from urllib.parse import quote
        out += "#gp_source=" + quote(State.page, safe="")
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
        if time.time() - H.last > 180 and not gridplayer_running():
            break
    return 0

if __name__ == "__main__":
    sys.exit(main())
