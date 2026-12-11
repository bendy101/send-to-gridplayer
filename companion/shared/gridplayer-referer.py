#!/usr/bin/env python3
"""Loopback HTTP proxy that fetches a media URL with a Referer header (Linux/macOS).

Usage: gridplayer-referer.py <media-url>
The media URL may carry #gp_referer=<urlencoded origin> (or &gp_referer= in the
fragment). Prints the loopback URL (http://127.0.0.1:<port>/ref/<filename>)
then detaches and keeps serving until idle for 3 minutes (8 h at most).
Prints nothing on failure. GRIDPLAYER_DRY_RUN=1 prints the media URL, the
Referer, and would-be loopback path, then exits.

Some video hosts return 404 unless the request has the watch-page Referer.
GridPlayer/yt-dlp does not send one, so the helper serves the file locally
and adds the header on the way to the origin. Range requests are forwarded.
"""
from __future__ import annotations

import os
import posixpath
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, unquote, urlparse
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
GP_REF = re.compile(r"(?:^|[?#&])gp_referer=([^&]*)")


def split_referer(url: str) -> tuple[str, str | None]:
    if not url:
        return url, None
    m = GP_REF.search(url)
    if not m:
        return url, None
    try:
        referer = unquote(m.group(1))
    except Exception:
        referer = m.group(1)
    # Strip the marker from the query or fragment so it is never sent upstream.
    media = GP_REF.sub("", url)
    media = media.replace("?&", "?").replace("&&", "&")
    if media.endswith("?") or media.endswith("#") or media.endswith("&"):
        media = media[:-1]
    # leftover empty hash
    if media.endswith("#"):
        media = media[:-1]
    return media, referer or None


GP_SRC = re.compile(r"(?:^|&)gp_source=([^&]*)", re.I)
_BAD = re.compile(r"[\s\x00-\x1f\x7f]")


def gp_source_of(url: str) -> str | None:
    """Decoded #gp_source=<page> from the fragment, if it is a clean http(s) URL."""
    h = (url or "").find("#")
    if h < 0:
        return None
    m = GP_SRC.search(url[h + 1:])
    if not m:
        return None
    try:
        v = unquote(m.group(1))
    except Exception:
        return None
    if re.match(r"^https?://", v, re.I) and not _BAD.search(v):
        return v
    return None


def strip_gp_source(media: str, raw: str = "") -> str:
    h = media.find("#")
    if h < 0:
        # split_referer() consumes the "#" when the fragment starts with
        # gp_referer=, so a following &gp_source= is left without "#".
        m = re.search(r"&gp_source=", media, re.I)
        if not m or "#" not in (raw or ""):
            return media
        media = media[:m.start()] + "#" + media[m.start() + 1:]
        h = m.start()
    frag = GP_SRC.sub("", media[h + 1:]).strip("&")
    return media[:h] + ("#" + frag if frag else "")


def append_gp_source(target: str, source: str | None) -> str:
    if not source:
        return target
    return target + ("&" if "#" in target else "#") + "gp_source=" + quote(source, safe="")


def file_name(url: str) -> str:
    try:
        name = posixpath.basename(urlparse(url).path)
    except Exception:
        name = ""
    name = unquote(name) or "video.mp4"
    name = name.replace("/", "").replace("\\", "")
    if len(name) > 120:
        name = name[-120:]
    return name or "video.mp4"


def origin_req(method: str, url: str, referer: str | None, range_h: str | None):
    headers = {
        "User-Agent": UA,
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    if referer:
        headers["Referer"] = referer
    if range_h:
        headers["Range"] = range_h
    req = Request(url, headers=headers, method=method)
    return urlopen(req, timeout=30)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt, *args):
        return

    def _proxy(self, method: str):
        range_h = self.headers.get("Range")
        try:
            up = origin_req(method, State.url, State.referer, range_h)
        except HTTPError as e:
            body = e.read() if method != "HEAD" else b""
            self.send_response(e.code)
            ct = e.headers.get("Content-Type") or "text/plain"
            self.send_header("Content-Type", ct)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            if method != "HEAD" and body:
                self.wfile.write(body)
            return
        except Exception:
            self.send_error(502, "origin fetch failed")
            return
        try:
            self.send_response(up.status)
            # Forward the headers GridPlayer/mpv needs for a seekable file.
            for key in (
                "Content-Type",
                "Content-Length",
                "Content-Range",
                "Accept-Ranges",
                "Last-Modified",
                "ETag",
            ):
                val = up.headers.get(key)
                if val:
                    self.send_header(key, val)
            if not up.headers.get("Accept-Ranges"):
                self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            State.last = time.time()
            if method == "HEAD":
                return
            while True:
                chunk = up.read(64 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
                State.last = time.time()
        finally:
            try:
                up.close()
            except Exception:
                pass

    def do_GET(self):
        self._proxy("GET")

    def do_HEAD(self):
        self._proxy("HEAD")


class State:
    url = ""
    referer = None
    last = time.time()
    port = 0


def loopback_path(url: str) -> str:
    return "ref/" + quote(file_name(url), safe="._-")


def main() -> int:
    if len(sys.argv) < 2:
        return 1
    raw = sys.argv[1]
    source = gp_source_of(raw)
    media, referer = split_referer(raw)
    media = strip_gp_source(media, raw)
    if not media.startswith("http"):
        return 1
    State.url = media
    State.referer = referer
    path = loopback_path(media)
    if os.environ.get("GRIDPLAYER_DRY_RUN") == "1" or "--dry-run" in sys.argv:
        print(append_gp_source("http://127.0.0.1:0/%s" % path, source))
        print("media=" + media)
        if referer:
            print("referer=" + referer)
        return 0
    if not referer:
        # Nothing to add; caller should just use the URL as-is.
        return 1
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    State.port = httpd.server_address[1]
    out = append_gp_source("http://127.0.0.1:%d/%s" % (State.port, path), source)
    print(out, flush=True)
    if hasattr(os, "fork"):
        if os.fork() != 0:
            return 0
        try:
            os.setsid()
        except Exception:
            pass
        # Don't leave stdin/stdout attached to the parent launcher.
        try:
            devnull = os.open(os.devnull, os.O_RDWR)
            os.dup2(devnull, 0)
            os.dup2(devnull, 1)
            os.dup2(devnull, 2)
            if devnull > 2:
                os.close(devnull)
        except Exception:
            pass
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    started = time.time()
    while True:
        time.sleep(2)
        idle = time.time() - State.last
        age = time.time() - started
        if age > 8 * 3600:
            break
        if idle > 180:
            break
    try:
        httpd.shutdown()
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
