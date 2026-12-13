-- Handles gridplayer:<url-encoded stream URL> and opens it in GridPlayer.
-- Chaturbate room URLs (https://chaturbate.com/<room>/) are passed through to
-- GridPlayer as-is (its yt-dlp resolver plays them; no Python needed).
-- The old single-use token-master rewrite is unused unless GRIDPLAYER_CB_REWRITE=1.
on open location this_URL
	set raw to this_URL as text
	if (raw starts with "gridplayer:") or (raw starts with "GridPlayer:") or (raw starts with "GRIDPLAYER:") then
		set raw to text 12 thru -1 of raw
	else
		-- case-insensitive fallback for any odd casing
		ignoring case
			if raw starts with "gridplayer:" then set raw to text 12 thru -1 of raw
		end ignoring
	end if
	-- tolerate gridplayer://<encoded>
	if raw starts with "//" then set raw to text 3 thru -1 of raw

	-- URL-decode (perl ships with macOS; python3 as fallback)
	set decoded to ""
	try
		set decoded to do shell script "printf '%s' " & quoted form of raw & " | /usr/bin/perl -pe 's/%([0-9A-Fa-f]{2})/chr(hex($1))/eg'"
	end try
	if decoded is "" then
		try
			set decoded to do shell script "/usr/bin/python3 -c 'import sys,urllib.parse;sys.stdout.write(urllib.parse.unquote(sys.argv[1]))' " & quoted form of raw
		end try
	end if
	if decoded is "" then set decoded to raw

	set target to decoded
	set rewritten to ""
	try
		set en to do shell script "printf %s \"${GRIDPLAYER_CB_REWRITE:-0}\""
		if en is "1" then set rewritten to my rewriteTokenMaster(decoded)
	end try
	if rewritten is not "" then
		set target to rewritten
		-- Separate audio + video renditions play at a quarter size / ~2 fps in GridPlayer:
		-- mux them with ffmpeg into one MPEG-TS stream on loopback when possible.
		set muxUrl to my startMux(rewritten)
		if muxUrl is not "" then set target to muxUrl
	end if

	if rewritten is "" then
		set refUrl to my startRefererProxy(decoded)
		if refUrl is not "" then set target to refUrl
		if refUrl is "" then
			set scUrl to my startStripchat(decoded)
			if scUrl is not "" then set target to scUrl
			if scUrl is "" then
				-- Chaturbate token master: fetched once, cached copy served on loopback (or the room page if the fetch fails).
				set cbUrl to my startCbMaster(decoded)
				if cbUrl is "__CB_STOP__" then return
				if cbUrl is not "" then set target to cbUrl
			end if
		end if
	end if

	try
		do shell script "/usr/bin/open -na '/Applications/GridPlayer.app' --args " & quoted form of target
	on error
		try
			do shell script "/usr/bin/open -na GridPlayer --args " & quoted form of target
		on error errMsg
			display alert "GridPlayer not found" message "Install GridPlayer.app into /Applications (https://github.com/vzhd1701/gridplayer)." & return & return & errMsg
		end try
	end try
end open location


on startRefererProxy(src)
	-- Direct media with #gp_referer=: loopback proxy from gridplayer-referer.py, or "".
	try
		set cmd to "case " & quoted form of src & " in *gp_referer=*) ;; *) exit 0 ;; esac; M=\"$HOME/Library/Application Support/GridPlayerProto/gridplayer-referer.py\"; [ -f \"$M\" ] || exit 0; PY=$(command -v python3 || echo /usr/bin/python3); $PY \"$M\" " & quoted form of src & " 2>/dev/null | head -n1"
		return do shell script cmd
	on error
		return ""
	end try
end startRefererProxy

on startStripchat(src)
	-- Stripchat / xhamsterlive (Mouflon-protected HLS): loopback playlist from gridplayer-stripchat.py, or "".
	try
		set cmd to "case " & quoted form of src & " in *.doppiocdn*|*.stripchat.*|*.xhamsterlive.*) ;; *) exit 0 ;; esac; M=\"$HOME/Library/Application Support/GridPlayerProto/gridplayer-stripchat.py\"; [ -f \"$M\" ] || exit 0; PY=$(command -v python3 || echo /usr/bin/python3); $PY \"$M\" " & quoted form of src & " 2>/dev/null | head -n1"
		return do shell script cmd
	on error
		return ""
	end try
end startStripchat

on startCbMaster(src)
	-- Chaturbate: chunklist pair (#gp_audio=) or single-use token master -> loopback master from gridplayer-cbmaster.py;
	-- #gp_diag= is logged and removed; or "".
	try
		if (do shell script "printf %s \"${GRIDPLAYER_CB_REWRITE:-1}\"") is "0" then return ""
		set cmd to "case " & quoted form of src & " in *mmcdn.com/*.m3u8*token=*|*mmcdn.com/*.m3u8*gp_audio=*|*mmcdn.com/*.m3u8*gp_bw=*|*gp_diag=*|*chaturbate.com/*|*chaturbate.eu/*|*chaturbate.global/*|*uncams.com/*) ;; *) exit 0 ;; esac; M=\"$HOME/Library/Application Support/GridPlayerProto/gridplayer-cbmaster.py\"; [ -f \"$M\" ] || exit 0; PY=$(command -v python3 || echo /usr/bin/python3); o=$($PY \"$M\" " & quoted form of src & " 2>/dev/null); rc=$?; o=${o%%$'\n'*}; if [ \"$rc\" = 3 ]; then echo __CB_STOP__; else printf '%s' \"$o\"; fi"
		return do shell script cmd
	on error
		return ""
	end try
end startCbMaster

on startMux(pl)
	-- Returns http://127.0.0.1:<port>/<slug>.ts from gridplayer-mux.py, or "" (then the playlist file is used).
	try
		set q to quoted form of pl
		set cmd to "[ \"${GRIDPLAYER_MUX:-0}\" = 1 ] || exit 0; grep -qiE '^#EXT-X-MEDIA:.*TYPE=AUDIO.*URI=' " & q & " || exit 0; M=\"$HOME/Library/Application Support/GridPlayerProto/gridplayer-mux.py\"; [ -f \"$M\" ] || exit 0; PY=$(command -v python3 || echo /usr/bin/python3); S=$(basename " & q & " .m3u8); P=$($PY \"$M\" " & q & " \"$S\" 2>/dev/null | head -n1); case \"$P\" in ''|*[!0-9]*) ;; *) printf 'http://127.0.0.1:%s/%s.ts' \"$P\" \"$S\" ;; esac"
		return do shell script cmd
	on error
		return ""
	end try
end startMux

on rewriteTokenMaster(src)
	-- Returns a local playlist path, or "" on failure so the caller uses the URL.
	-- Python is quoted with only single quotes so this AppleScript compiles cleanly.
	set py to "import os,re,sys,ssl,json,tempfile
from urllib.parse import urljoin,urlparse,urlencode
from urllib.request import Request,urlopen
RESERVED=set('livesession live session stream streams origin edge v1 playlist chunklist index master llhls hls media video audio default token tokens api static thumb ri'.split())
def mmcdn_slug(url):
    try:
        u=urlparse(url)
    except Exception:
        return None
    host=(u.hostname or '').lower()
    if not (host=='mmcdn.com' or host.endswith('.mmcdn.com')):
        return None
    m=re.search(r'/origin\.([A-Za-z0-9_]{2,40})\.[A-Za-z0-9]{8,}(?:/|$)', u.path, re.I)
    if not m: return None
    slug=m.group(1)
    if slug.lower() in RESERVED: return None
    return slug
def file_slug(slug):
    safe=re.sub(r'[^A-Za-z0-9_.-]','_', slug or '')[:60] or 'stream'
    return 'stream' if safe.lower() in RESERVED else safe
def http_get(url, timeout=10):
    ctx=ssl.create_default_context()
    req=Request(url,headers={'User-Agent':'Mozilla/5.0'})
    with urlopen(req,timeout=timeout,context=ctx) as r:
        return r.read().decode('utf-8','replace')
def refresh(slug):
    body=urlencode({'room_slug':slug}).encode()
    req=Request('https://chaturbate.com/get_edge_hls_url_ajax/',data=body,headers={'User-Agent':'Mozilla/5.0','X-Requested-With':'XMLHttpRequest','Accept':'application/json','Content-Type':'application/x-www-form-urlencoded'})
    ctx=ssl.create_default_context()
    with urlopen(req,timeout=10,context=ctx) as r:
        data=json.loads(r.read().decode('utf-8','replace'))
    u=data.get('url') or ''
    if data.get('success') and isinstance(u,str) and u.startswith('http'):
        return u
    return None
def rewrite(url,body):
    dq=chr(34)
    lines=[]
    for line in body.splitlines():
        if line.startswith('#'):
            line=re.sub(r'URI='+dq+r'([^'+dq+r']+)'+dq, lambda m: 'URI='+dq+urljoin(url,m.group(1))+dq, line)
        elif line.strip():
            line=urljoin(url,line.strip())
        lines.append(line)
    return best_variant(chr(10).join(lines)+chr(10))
def best_variant(text):
    dq=chr(34)
    try:
        lines=text.split(chr(10))
        best=-1
        best_bw=-1
        for i in range(len(lines)-1):
            if lines[i].upper().startswith('#EXT-X-STREAM-INF'):
                m=re.search('(?<![A-Za-z-])BANDWIDTH=([0-9]+)', lines[i], re.I)
                bw=int(m.group(1)) if m else 0
                nxt=lines[i+1].strip()
                if bw>best_bw and nxt and not nxt.startswith('#'):
                    best=i
                    best_bw=bw
        if best<0:
            return text
        out=['#EXTM3U']
        out+=[l for l in lines if l.upper().startswith(('#EXT-X-VERSION','#EXT-X-INDEPENDENT-SEGMENTS'))]
        gm=re.search('AUDIO='+dq+'([^'+dq+']*)'+dq, lines[best], re.I)
        if gm:
            pick=None
            for l in lines:
                if l.upper().startswith('#EXT-X-MEDIA') and re.search('TYPE=AUDIO', l, re.I) and re.search('GROUP-ID='+dq+re.escape(gm.group(1))+dq, l, re.I):
                    if pick is None or (re.search('DEFAULT=YES', l, re.I) and not re.search('DEFAULT=YES', pick, re.I)):
                        pick=l
            if pick is None:
                return text
            out.append(pick)
        out+=[lines[best], lines[best+1].strip()]
        return chr(10).join(out)+chr(10)
    except Exception:
        return text
def save(slug,text):
    d=os.path.join(os.environ.get('TMPDIR',tempfile.gettempdir()),'GridPlayer')
    os.makedirs(d,exist_ok=True)
    path=os.path.join(d,file_slug(slug)+'.m3u8')
    open(path,'w',encoding='utf-8',newline=chr(10)).write(text)
    return path
def try_one(url,slug):
    try:
        body=http_get(url)
    except Exception:
        return None
    if '#EXT-X-STREAM-INF' not in body.upper():
        return None
    return save(slug,rewrite(url,body))
url=os.environ['GPURL']
if not (url.startswith('http://') or url.startswith('https://')): sys.exit(0)
if '.m3u8' not in url.lower(): sys.exit(0)
if '?token=' not in url and '&token=' not in url: sys.exit(0)
slug=mmcdn_slug(url)
path=try_one(url,slug)
if not path and slug:
    try:
        fresh=refresh(slug)
    except Exception:
        fresh=None
    if fresh:
        path=try_one(fresh,slug)
if path:
    sys.stdout.write(path)
"
	try
		set out to do shell script "export GPURL=" & quoted form of src & "; PY=$(command -v python3 2>/dev/null || command -v /usr/bin/python3); if [ -n ""$PY"" ]; then exec ""$PY"" -c " & quoted form of py & "; fi"
		return out
	end try
	-- The perl fallback is built without AppleScript-double-quotes (see below).
	try
		set out to do shell script "export GPURL=" & quoted form of src & "; /usr/bin/perl -e " & quoted form of my perlRewrite()
		return out
	end try
	return ""
end rewriteTokenMaster

-- Kept as a handler so the perl source is one AppleScript string with no `"` characters.
on perlRewrite()
	return "use strict; use warnings;
my $url = $ENV{GPURL} || q();
exit 0 unless $url =~ m{^https?://}i && $url =~ /[.]m3u8/i && $url =~ /[?&]token=/i;
my %reserved = map { $_ => 1 } qw(livesession live session stream streams origin edge v1 playlist chunklist index master llhls hls media video audio default token tokens api static thumb ri);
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
  my $s = shift || q();
  $s =~ s/[^A-Za-z0-9_.-]/_/g;
  $s = substr($s, 0, 60);
  return ($s && !$reserved{lc $s}) ? $s : q(stream);
}
sub absu {
  my ($base, $rel) = @_;
  return $rel if $rel =~ m{^(?:data:|[a-z][a-z0-9+.-]*:)}i;
  if ($rel =~ m{^//}) { $base =~ m{^([a-z][a-z0-9+.-]*:)}i; return ($1 || q(https:)) . $rel; }
  if ($rel =~ m{^/})  { $base =~ m{^([a-z][a-z0-9+.-]*://[^/?#]+)}i; return ($1 || q()) . $rel; }
  (my $dir = $base) =~ s{[?#].*}{}; $dir =~ s{/[^/]*$}{/};
  return $dir . $rel;
}
sub rewrite {
  my ($base, $body) = @_;
  my $out = q();
  for my $line (split /\r?\n/, $body) {
    if ($line =~ /^#/) { $line =~ s{URI=\x22([^\x22]+)\x22}{'URI=' . chr(34) . absu($base,$1) . chr(34)}eg; }
    elsif ($line =~ /\S/) { $line = absu($base, $line); }
    $out .= $line . chr(10);
  }
  return best_variant($out);
}
sub best_variant {
  my ($text) = @_;
  my $dq = chr(34);
  my @l = split(chr(10), $text);
  my ($best, $bw_best) = (-1, -1);
  for my $i (0 .. $#l - 1) {
    next unless $l[$i] =~ /^#EXT-X-STREAM-INF/i;
    my $bw = ($l[$i] =~ /(?<![A-Za-z-])BANDWIDTH=([0-9]+)/i) ? $1 : 0;
    my $n = $l[$i + 1]; $n =~ s/^[[:space:]]+|[[:space:]]+$//g;
    if ($bw > $bw_best && length($n) && $n !~ /^#/) { ($best, $bw_best) = ($i, $bw); }
  }
  return $text if $best < 0;
  my @out = (q(#EXTM3U));
  push @out, grep { /^#EXT-X-(VERSION|INDEPENDENT-SEGMENTS)/i } @l;
  if ($l[$best] =~ /AUDIO=$dq([^$dq]*)$dq/i) {
    my $g = quotemeta($1);
    my $pick;
    for my $x (@l) {
      next unless $x =~ /^#EXT-X-MEDIA/i && $x =~ /TYPE=AUDIO/i && $x =~ /GROUP-ID=$dq$g$dq/i;
      $pick = $x if !defined $pick || ($x =~ /DEFAULT=YES/i && $pick !~ /DEFAULT=YES/i);
    }
    return $text unless defined $pick;
    push @out, $pick;
  }
  my $v = $l[$best + 1]; $v =~ s/^[[:space:]]+|[[:space:]]+$//g;
  push @out, $l[$best], $v;
  return join(chr(10), @out) . chr(10);
}
sub save {
  my ($slug, $text) = @_;
  my $dir = ($ENV{TMPDIR} || q(/tmp)) . q(/GridPlayer);
  mkdir $dir unless -d $dir;
  my $path = $dir . q(/) . file_slug($slug) . q(.m3u8);
  open my $fh, q(>:utf8), $path or return;
  print $fh $text; close $fh;
  return $path;
}
sub try_one {
  my ($u, $slug) = @_;
  my $body = qx{curl -fsSL --max-time 10 -A Mozilla/5.0 \Q$u\E};
  return if $?;
  return unless $body =~ /#EXT-X-STREAM-INF/i;
  return save($slug, rewrite($u, $body));
}
sub refresh {
  my ($slug) = @_;
  my $json = qx{curl -fsSL --max-time 10 -A Mozilla/5.0 -H X-Requested-With:XMLHttpRequest -H Accept:application/json --data-urlencode room_slug=$slug https://chaturbate.com/get_edge_hls_url_ajax/};
  return if $?;
  return if $json =~ /\x22success\x22\s*:\s*false/;
  return unless $json =~ /\x22url\x22\s*:\s*\x22((?:\\.|[^\x22])*)\x22/;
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
"

end perlRewrite
