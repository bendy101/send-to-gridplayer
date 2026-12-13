#!/usr/bin/env bash
# Opens a gridplayer:<url-encoded URL> link in GridPlayer.
# Chaturbate room URLs (https://chaturbate.com/<room>/) are passed through to
# GridPlayer as-is: its yt-dlp resolver plays them and shows a quality menu.
# No Python is needed for that path.
# The old single-use token-master rewrite (llhls.m3u8?token=..., optionally
# minting a fresh token via Chaturbate) is unused unless GRIDPLAYER_CB_REWRITE=1.
# An optional ffmpeg mux (GRIDPLAYER_MUX=1) remuxes separate audio + video
# renditions with gridplayer-mux.py into one MPEG-TS stream on
# http://127.0.0.1:<port>/<slug>.ts. Off by default: GridPlayer's resolver can
# hang downloading an unbounded MPEG-TS as if it were a webpage.
set -euo pipefail

dry=0
raw=""
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    *) [ -z "$raw" ] && raw="$a" ;;
  esac
done
[ "${GRIDPLAYER_DRY_RUN:-}" = 1 ] && dry=1

[ -n "$raw" ] || { echo "usage: gridplayer-url.sh [--dry-run] gridplayer:<encoded-url>" >&2; exit 2; }

# strip scheme (case-insensitive) and optional //
shopt -s nocasematch
if [[ "$raw" == gridplayer:* ]]; then raw="${raw:11}"; fi
shopt -u nocasematch
raw="${raw#//}"

if command -v python3 >/dev/null 2>&1; then
  url="$(python3 -c 'import sys,urllib.parse;sys.stdout.write(urllib.parse.unquote(sys.argv[1]))' "$raw")"
else
  url="$(printf '%b' "${raw//%/\\x}")"
fi

fail() {
  msg="$1"
  echo "$msg" >&2
  if command -v notify-send >/dev/null 2>&1; then notify-send "GridPlayer" "$msg" || true; fi
  exit 1
}

# Fetch a token master (refreshing if needed) and write a local playlist with
# absolute URIs. Prints the file path on success; otherwise prints nothing.
rewrite_token_master() {
  local src="$1"
  local path=""
  if command -v python3 >/dev/null 2>&1; then
    path="$(python3 - "$src" <<'PY' || true
import os, re, sys, ssl, json, tempfile
from urllib.parse import urljoin, urlparse, urlencode
from urllib.request import Request, urlopen

RESERVED = {
    "livesession", "live", "session", "stream", "streams", "origin", "edge",
    "v1", "playlist", "chunklist", "index", "master", "llhls", "hls",
    "media", "video", "audio", "default", "token", "tokens", "api",
    "static", "thumb", "ri",
}

def mmcdn_slug(url):
    try:
        u = urlparse(url)
    except Exception:
        return None
    host = (u.hostname or "").lower()
    if not (host == "mmcdn.com" or host.endswith(".mmcdn.com")):
        return None
    m = re.search(r"/origin\.([A-Za-z0-9_]{2,40})\.[A-Za-z0-9]{8,}(?:/|$)", u.path, re.I)
    if not m:
        return None
    slug = m.group(1)
    if slug.lower() in RESERVED:
        return None
    return slug

def file_slug(slug):
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", slug or "")[:60] or "stream"
    return "stream" if safe.lower() in RESERVED else safe

def http_get(url, timeout=10):
    ctx = ssl.create_default_context()
    req = Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urlopen(req, timeout=timeout, context=ctx) as r:
        return r.read().decode("utf-8", "replace")

def refresh(slug):
    body = urlencode({"room_slug": slug}).encode()
    req = Request(
        "https://chaturbate.com/get_edge_hls_url_ajax/",
        data=body,
        headers={
            "User-Agent": "Mozilla/5.0",
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        },
    )
    ctx = ssl.create_default_context()
    with urlopen(req, timeout=10, context=ctx) as r:
        data = json.loads(r.read().decode("utf-8", "replace"))
    u = data.get("url") or ""
    if data.get("success") and isinstance(u, str) and u.startswith("http"):
        return u
    return None

def rewrite(url, body):
    lines = []
    for line in body.splitlines():
        if line.startswith("#"):
            line = re.sub(r'URI="([^"]+)"', lambda m: 'URI="' + urljoin(url, m.group(1)) + '"', line)
        elif line.strip():
            line = urljoin(url, line.strip())
        lines.append(line)
    return best_variant("\n".join(lines) + "\n")

def best_variant(text):
    # keep only the highest-BANDWIDTH variant and its audio rendition: with
    # several, VLC starts small then switches up and re-creates its video output
    try:
        lines = text.split("\n")
        best = -1
        best_bw = -1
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

def save(slug, text):
    d = os.path.join(os.environ.get("TMPDIR", tempfile.gettempdir()), "GridPlayer")
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, file_slug(slug) + ".m3u8")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    return path

def try_one(url, slug):
    try:
        body = http_get(url)
    except Exception:
        return None
    if "#EXT-X-STREAM-INF" not in body.upper():
        return None
    return save(slug, rewrite(url, body))

url = sys.argv[1]
if not url.startswith("http"):
    sys.exit(0)
if ".m3u8" not in url.lower() or not re.search(r"[?&]token=", url, re.I):
    sys.exit(0)
slug = mmcdn_slug(url)
path = try_one(url, slug)
if not path and slug:
    try:
        fresh = refresh(slug)
    except Exception:
        fresh = None
    if fresh:
        path = try_one(fresh, slug)
if path:
    sys.stdout.write(path)
PY
)"
  elif command -v curl >/dev/null 2>&1 && command -v perl >/dev/null 2>&1; then
    path="$(perl - "$src" <<'PL' || true
use strict;
use warnings;
my $url = $ARGV[0];
exit 0 unless $url =~ m{^https?://}i && $url =~ /[.]m3u8/i && $url =~ /[?&]token=/i;
my %reserved = map { $_ => 1 } qw(
  livesession live session stream streams origin edge v1 playlist chunklist
  index master llhls hls media video audio default token tokens api static thumb ri
);
sub mmcdn_slug {
  my ($u) = @_;
  my $host = $u; $host =~ s{^https?://}{}; $host =~ s{[:/?].*}{};
  return unless $host =~ /(^|\.)mmcdn\.com$/i;
  my $path = $u; $path =~ s{^https?://[^/]+}{}; $path =~ s{[?#].*}{};
  return unless $path =~ m{/origin\.([A-Za-z0-9_]{2,40})\.[A-Za-z0-9]{8,}(?:/|$)}i;
  my $slug = $1;
  return if $reserved{lc $slug};
  return $slug;
}
sub file_slug {
  my $s = shift || "";
  $s =~ s/[^A-Za-z0-9_.-]/_/g;
  $s = substr($s, 0, 60);
  return ($s && !$reserved{lc $s}) ? $s : "stream";
}
sub absu {
  my ($base, $rel) = @_;
  return $rel if $rel =~ m{^(?:data:|[a-z][a-z0-9+\-.]*:)}i;
  if ($rel =~ m{^//}) { $base =~ m{^([a-z][a-z0-9+\-.]*:)}i; return ($1 || "https:") . $rel; }
  if ($rel =~ m{^/})  { $base =~ m{^([a-z][a-z0-9+\-.]*://[^/?#]+)}i; return ($1 || "") . $rel; }
  (my $dir = $base) =~ s{[?#].*}{}; $dir =~ s{/[^/]*$}{/};
  return $dir . $rel;
}
sub rewrite {
  my ($base, $body) = @_;
  my $out = "";
  for my $line (split /\r?\n/, $body) {
    if ($line =~ /^#/) {
      $line =~ s{URI="([^"]+)"}{"URI=\"" . absu($base, $1) . "\""}eg;
    } elsif ($line =~ /\S/) {
      $line = absu($base, $line);
    }
    $out .= "$line\n";
  }
  return best_variant($out);
}
sub best_variant {
  my ($text) = @_;
  my @l = split /\n/, $text;
  my ($best, $bw_best) = (-1, -1);
  for my $i (0 .. $#l - 1) {
    next unless $l[$i] =~ /^#EXT-X-STREAM-INF/i;
    my $bw = ($l[$i] =~ /(?<![A-Za-z-])BANDWIDTH=(\d+)/i) ? $1 : 0;
    my $n = $l[$i + 1]; $n =~ s/^\s+|\s+$//g;
    if ($bw > $bw_best && length($n) && $n !~ /^#/) { ($best, $bw_best) = ($i, $bw); }
  }
  return $text if $best < 0;
  my @out = ("#EXTM3U");
  push @out, grep { /^#EXT-X-(VERSION|INDEPENDENT-SEGMENTS)/i } @l;
  if ($l[$best] =~ /AUDIO="([^"]*)"/i) {
    my $g = quotemeta($1);
    my $pick;
    for my $x (@l) {
      next unless $x =~ /^#EXT-X-MEDIA/i && $x =~ /TYPE=AUDIO/i && $x =~ /GROUP-ID="$g"/i;
      $pick = $x if !defined $pick || ($x =~ /DEFAULT=YES/i && $pick !~ /DEFAULT=YES/i);
    }
    return $text unless defined $pick;
    push @out, $pick;
  }
  my $v = $l[$best + 1]; $v =~ s/^\s+|\s+$//g;
  push @out, $l[$best], $v;
  return join("\n", @out) . "\n";
}
sub save {
  my ($slug, $text) = @_;
  my $dir = ($ENV{TMPDIR} || "/tmp") . "/GridPlayer";
  mkdir $dir unless -d $dir;
  my $path = $dir . "/" . file_slug($slug) . ".m3u8";
  open my $fh, ">:utf8", $path or return;
  print $fh $text;
  close $fh;
  return $path;
}
sub try_one {
  my ($u, $slug) = @_;
  my $body = `curl -fsSL --max-time 10 -A Mozilla/5.0 \Q$u\E`;
  return if $?;
  return unless $body =~ /#EXT-X-STREAM-INF/i;
  return save($slug, rewrite($u, $body));
}
sub refresh {
  my ($slug) = @_;
  my $json = `curl -fsSL --max-time 10 -A Mozilla/5.0 -H 'X-Requested-With: XMLHttpRequest' -H 'Accept: application/json' --data-urlencode room_slug=$slug https://chaturbate.com/get_edge_hls_url_ajax/`;
  return if $?;
  return if $json =~ /"success"\s*:\s*false/;
  return unless $json =~ /"url"\s*:\s*"((?:\\.|[^"])*)"/;
  my $u = $1;
  $u =~ s{\\/}{/}g;
  return unless $u =~ m{^https?://}i;
  return $u;
}
my $slug = mmcdn_slug($url);
my $path = try_one($url, $slug);
if (!$path && $slug) {
  my $fresh = refresh($slug);
  $path = try_one($fresh, $slug) if $fresh;
}
print $path if $path;
PL
)"
  fi
  if [ -n "${path:-}" ] && [ -f "$path" ]; then
    printf '%s' "$path"
  fi
}

rewritten=""
if [ "${GRIDPLAYER_CB_REWRITE:-0}" = 1 ]; then
  rewritten="$(rewrite_token_master "$url" || true)"
fi
playlist=""
if [ -n "${rewritten:-}" ]; then
  url="$rewritten"
  playlist="$rewritten"
fi

if [ "$dry" = 1 ]; then
  echo "$url"
  mkdir -p "${TMPDIR:-/tmp}/GridPlayer"
  printf '%s' "$url" > "${TMPDIR:-/tmp}/GridPlayer/dry-run.txt"
  exit 0
fi

# Direct media that carries #gp_referer=: proxy it on loopback so GridPlayer
# can play hosts that 404 without the watch-page Referer.
if [ -z "$playlist" ] && command -v python3 >/dev/null 2>&1 && [[ "$url" == *gp_referer=* ]]; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  refpy="$here/gridplayer-referer.py"
  [ -f "$refpy" ] || refpy="$here/../shared/gridplayer-referer.py"
  if [ -f "$refpy" ]; then
    ref="$(python3 "$refpy" "$url" 2>/dev/null | head -n1 || true)"
    case "$ref" in http://127.0.0.1:*) url="$ref" ;; esac
  fi
fi

# Stripchat / xhamsterlive (Mouflon-protected HLS): serve a decoded playlist on loopback.
if [ -z "$playlist" ] && command -v python3 >/dev/null 2>&1 \
   && [[ "$url" =~ (^https?://[a-z0-9.-]+\.doppiocdn[0-9]*\.[a-z]+/)|((stripchat|xhamsterlive)\.) ]]; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  scpy="$here/gridplayer-stripchat.py"
  [ -f "$scpy" ] || scpy="$here/../shared/gridplayer-stripchat.py"
  if [ -f "$scpy" ]; then
    sc="$(python3 "$scpy" "$url" 2>/dev/null | head -n1 || true)"
    case "$sc" in http://127.0.0.1:*) url="$sc" ;; esac
  fi
fi

# Chaturbate / mmcdn (see gridplayer-cbmaster.py): a video+audio chunklist pair picked in Chrome (#gp_audio=)
# or a single-use token master (llhls.m3u8?token=) gets a one-variant master served from loopback, never
# touching the token or chaturbate.com; #gp_diag= (extension diagnostics) is logged to
# ${TMPDIR:-/tmp}/GridPlayer/cb.log and removed. On failure, or for a room page, nothing is launched
# (the room page never plays in GridPlayer).
if [ -z "$playlist" ] && [ "${GRIDPLAYER_CB_REWRITE:-1}" != 0 ] && command -v python3 >/dev/null 2>&1 \
   && { [[ "$url" == *gp_diag=* ]] \
        || [[ "$url" =~ ^https?://[a-z0-9.-]*mmcdn\.com/.*\.m3u8\?([^#]*&)?token= ]] \
        || [[ "$url" =~ ^https?://[a-z0-9.-]*mmcdn\.com/.*\.m3u8.*#(.*&)?gp_(audio|bw)= ]] \
        || [[ "$url" =~ ^https?://([a-z0-9-]+\.)*(chaturbate\.(com|eu|global)|uncams\.com)/[A-Za-z0-9_]{2,40}/?([?#].*)?$ ]]; }; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  cbpy="$here/gridplayer-cbmaster.py"
  [ -f "$cbpy" ] || cbpy="$here/../shared/gridplayer-cbmaster.py"
  if [ -f "$cbpy" ]; then
    cbrc=0
    cb="$(python3 "$cbpy" "$url" 2>/dev/null)"; cbrc=$?
    cb="${cb%%$'\n'*}"
    # exit 3: handled, but nothing may be launched (failure or a room page; see cb.log)
    if [ "$cbrc" = 3 ]; then exit 0; fi
    case "$cb" in http://127.0.0.1:*|https://*) url="$cb" ;; esac
  fi
fi

# Mux the separate audio + video renditions into one TS stream (see header).
if [ -n "$playlist" ] && [ "${GRIDPLAYER_MUX:-0}" = 1 ] && command -v python3 >/dev/null 2>&1 \
   && grep -qiE '^#EXT-X-MEDIA:.*TYPE=AUDIO.*URI=' "$playlist" 2>/dev/null; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  muxpy="$here/gridplayer-mux.py"
  [ -f "$muxpy" ] || muxpy="$here/../shared/gridplayer-mux.py"
  if [ -f "$muxpy" ]; then
    slug="$(basename "$playlist" .m3u8)"
    port="$(python3 "$muxpy" "$playlist" "$slug" 2>/dev/null | head -n1 || true)"
    case "$port" in
      ''|*[!0-9]*) ;;
      *) url="http://127.0.0.1:$port/$slug.ts" ;;
    esac
  fi
fi

if command -v gridplayer >/dev/null 2>&1; then
  exec gridplayer "$url"
fi
if command -v flatpak >/dev/null 2>&1 && flatpak info com.vzhd1701.gridplayer >/dev/null 2>&1; then
  exec flatpak run com.vzhd1701.gridplayer "$url"
fi
if command -v snap >/dev/null 2>&1 && snap list gridplayer >/dev/null 2>&1; then
  exec snap run gridplayer "$url"
fi
for dir in "$HOME/Applications" "$HOME/.local/bin" "$HOME/Downloads" /opt; do
  [ -d "$dir" ] || continue
  while IFS= read -r f; do
    if [ -x "$f" ]; then exec "$f" "$url"; fi
  done < <(find "$dir" -maxdepth 2 -type f -iname 'GridPlayer*.AppImage' 2>/dev/null | sort)
done

fail "GridPlayer not found (tried: gridplayer on PATH, Flatpak, Snap, AppImage in ~/Applications, ~/.local/bin, ~/Downloads, /opt)."
