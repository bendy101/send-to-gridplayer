#!/usr/bin/env python3
"""Loopback MPEG-TS server for GridPlayer (Linux/macOS twin of the Windows helper's mux mode).

usage: gridplayer-mux.py <playlist.m3u8> <slug>
Runs ffmpeg -c copy over the saved master (separate audio + video renditions),
and serves the muxed MPEG-TS on http://127.0.0.1:<port>/<slug>.ts to any number
of clients. Prints the port, then detaches and keeps serving until GridPlayer
has been gone for 3 minutes (8 h at most).
"""
import os, sys, shutil, socket, subprocess, threading, time, queue

def find_ffmpeg():
    extra = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/snap/bin"]
    return shutil.which("ffmpeg", path=os.pathsep.join([os.environ.get("PATH", "")] + extra))

class Mux:
    def __init__(self, ffmpeg, playlist):
        self.ffmpeg, self.playlist = ffmpeg, playlist
        self.lock = threading.Lock()
        self.clients = []
        self.proc = None
        self.no_client_since = time.time()

    def ensure(self):
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:
                return
            cmd = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
                   "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
                   "-fflags", "+genpts", "-live_start_index", "-2", "-i", self.playlist,
                   "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-f", "mpegts",
                   "-mpegts_flags", "+resend_headers", "-flush_packets", "1", "pipe:1"]
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
            self.proc = p
            self.no_client_since = time.time()
            threading.Thread(target=self.pump, args=(p,), daemon=True).start()

    def pump(self, p):
        try:
            while True:
                b = p.stdout.read1(65536) if hasattr(p.stdout, "read1") else p.stdout.read(65536)
                if not b:
                    break
                with self.lock:
                    for q in self.clients:
                        if q.qsize() > 1000:      # stuck client: drop it
                            q.put(None)
                        else:
                            q.put(b)
        except Exception:
            pass
        with self.lock:
            if self.proc is p:
                self.proc = None
            for q in self.clients:
                q.put(None)

    def maintain(self):
        with self.lock:
            if self.clients:
                self.no_client_since = time.time()
            elif self.proc is not None and time.time() - self.no_client_since > 20:
                try: self.proc.kill()
                except Exception: pass
                self.proc = None

    def kill(self):
        with self.lock:
            try:
                if self.proc is not None: self.proc.kill()
            except Exception: pass

def handle(conn, mux):
    try:
        conn.settimeout(4)
        data = b""
        while b"\r\n\r\n" not in data and len(data) < 16384:
            c = conn.recv(4096)
            if not c: break
            data += c
        first = data.split(b"\n", 1)[0].decode("latin1")
        is_head, is_get = first.startswith("HEAD "), first.startswith("GET ")
        if not (is_head or is_get):
            conn.sendall(b"HTTP/1.0 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
            return
        conn.sendall(b"HTTP/1.0 200 OK\r\nContent-Type: video/mp2t\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")
        if is_head:
            return
        conn.settimeout(15)
        q = queue.Queue()
        with mux.lock:
            mux.clients.append(q)
        try:
            mux.ensure()
            while True:
                b = q.get()
                if b is None:
                    break
                conn.sendall(b)
        finally:
            with mux.lock:
                if q in mux.clients: mux.clients.remove(q)
                if not mux.clients: mux.no_client_since = time.time()
    except Exception:
        pass
    finally:
        try: conn.close()
        except Exception: pass

def main():
    if len(sys.argv) < 3:
        sys.exit(2)
    playlist, slug = sys.argv[1], sys.argv[2]
    ff = find_ffmpeg()
    if not ff:
        sys.exit(3)
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    port = srv.getsockname()[1]
    sys.stdout.write(str(port) + "\n"); sys.stdout.flush()
    # detach so the launcher's $(...) returns
    if os.name == "posix":
        try:
            if os.fork() != 0:
                os._exit(0)
            os.setsid()
            dn = os.open(os.devnull, os.O_RDWR)
            for fd in (0, 1, 2): os.dup2(dn, fd)
        except Exception:
            pass
    mux = Mux(ff, playlist)
    srv.settimeout(0.5)
    started = last = time.time()
    seen = False
    while True:
        try:
            conn, _ = srv.accept()
            seen = True; last = time.time()
            threading.Thread(target=handle, args=(conn, mux), daemon=True).start()
        except socket.timeout:
            pass
        mux.maintain()
        with mux.lock:
            if mux.clients: last = time.time()
        if time.time() - started > 8 * 3600: break
        if time.time() - last > (180 if seen else 300): break
    mux.kill()

if __name__ == "__main__":
    main()
