#!/usr/bin/env python3
"""Generate ytdlp-sites.js from yt-dlp (and optionally Streamlink) URL patterns.

Usage (from the repo root, or any cwd — output lands next to background.js):

    python3 -m venv /tmp/gp-ytdlp-venv
    /tmp/gp-ytdlp-venv/bin/pip install -U yt-dlp streamlink
    /tmp/gp-ytdlp-venv/bin/python local/gen-ytdlp-sites.py

yt-dlp is required; Streamlink is optional (its plugin URL patterns are merged
in when the package is importable). Re-run when you want to pick up new sites
after a yt-dlp / Streamlink update.

The generated matcher is used by the extension so a supported video/room page
is sent to GridPlayer as-is (GridPlayer runs yt-dlp / Streamlink itself).
Catch-all extractors (Generic, Rtmp, http/hls/dash plugins, search pages,
YouTube's homepage "recommended" extractor, …) are skipped so a site's
homepage or listing does not count as a playable URL.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DEFAULT = ROOT / "ytdlp-sites.js"

SKIP_IE = {
    "GenericIE",
    "CommonMistakesIE",
    "TestURLIE",
    "ViewSourceIE",
    "RtmpIE",
    "YoutubeRecommendedIE",
    "YoutubeTruncatedURLIE",
    "YoutubeTruncatedIDIE",
}
SKIP_IE_NAME = {"generic"}
# Streamlink plugins that match almost any URL.
SKIP_STREAMLINK = {"http", "hls", "dash", "file"}

# Tokens too generic to use as a host index key.
SKIP_TOKENS = {
    "www", "com", "net", "org", "edu", "gov", "int", "mil", "info", "biz",
    "name", "pro", "xxx", "html", "http", "https", "www2", "www3", "mail",
    "cdn", "api", "app", "dev", "test", "web", "vid", "tv", "co", "uk", "de",
    "fr", "jp", "ru", "br", "it", "es", "nl", "pl", "au", "ca", "us", "io",
    "me", "cc", "live", "video", "watch", "player", "embed", "media", "news",
    "plus", "play", "tube", "online", "site", "page", "home", "blog", "shop",
}

CATCH_URLS = (
    "https://example.com/",
    "https://example.com/index.html",
    "https://this-is-not-a-real-site.invalid/foo",
    "http://localhost/foo",
)


def should_skip_ie(ie) -> bool:
    n = ie.__name__
    if n in SKIP_IE:
        return True
    name = str(getattr(ie, "IE_NAME", "") or "")
    if name in SKIP_IE_NAME:
        return True
    low = (n + " " + name).lower()
    if "recommended" in low:
        return True
    if n.endswith("SearchIE") or n.endswith("SearchURLIE") or ":search" in name:
        return True
    return False


def _walk_find_closing(s: str, open_idx: int) -> int:
    """Index of the ')' matching the '(' at open_idx. -1 if unbalanced."""
    depth = 0
    i = open_idx
    in_class = False
    escaped = False
    while i < len(s):
        c = s[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if c == "\\":
            escaped = True
            i += 1
            continue
        if not in_class and c == "[":
            in_class = True
            i += 1
            continue
        if in_class:
            if c == "]":
                in_class = False
            i += 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def expand_conditionals(pattern: str) -> str:
    """Rewrite Python-only (?(name)yes|no) to a JS-safe (?:yes|no) superset."""
    out = []
    i = 0
    in_class = False
    escaped = False
    while i < len(pattern):
        c = pattern[i]
        if escaped:
            out.append(c)
            escaped = False
            i += 1
            continue
        if c == "\\":
            out.append(c)
            escaped = True
            i += 1
            continue
        if not in_class and c == "[":
            in_class = True
            out.append(c)
            i += 1
            continue
        if in_class:
            if c == "]":
                in_class = False
            out.append(c)
            i += 1
            continue
        if pattern.startswith("(?(", i):
            close = _walk_find_closing(pattern, i)
            if close < 0:
                raise ValueError("unbalanced conditional")
            inner = pattern[i + 3 : close]  # after '(?('
            # condition: group name or number up to ')'
            cond_end = inner.find(")")
            if cond_end < 0:
                raise ValueError("bad conditional")
            body = inner[cond_end + 1 :]
            # split yes|no at top-level |
            yes, no, found_or = [], [], False
            d, j, ic, esc = 0, 0, False, False
            while j < len(body):
                ch = body[j]
                if esc:
                    (no if found_or else yes).append(ch)
                    esc = False
                    j += 1
                    continue
                if ch == "\\":
                    (no if found_or else yes).append(ch)
                    esc = True
                    j += 1
                    continue
                if not ic and ch == "[":
                    ic = True
                    (no if found_or else yes).append(ch)
                    j += 1
                    continue
                if ic:
                    if ch == "]":
                        ic = False
                    (no if found_or else yes).append(ch)
                    j += 1
                    continue
                if ch == "(":
                    d += 1
                elif ch == ")":
                    d -= 1
                if ch == "|" and d == 0 and not found_or:
                    found_or = True
                    j += 1
                    continue
                (no if found_or else yes).append(ch)
                j += 1
            yes_s, no_s = "".join(yes), "".join(no)
            # Recurse in case of nested conditionals (Vimeo).
            yes_s = expand_conditionals(yes_s)
            no_s = expand_conditionals(no_s) if found_or else ""
            if found_or:
                out.append(f"(?:{yes_s}|{no_s})")
            else:
                out.append(f"(?:{yes_s})?")
            i = close + 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def unwrap_flags(pattern: str) -> tuple[str, set[str]]:
    flags: set[str] = set()
    p = pattern
    while True:
        m = re.match(r"\(\?([aiLmsux]+)\)", p)
        if not m:
            break
        flags.update(m.group(1))
        p = p[m.end() :]
    m = re.match(r"\(\?([aiLmsux]+):", p)
    if m:
        close = _walk_find_closing(p, 0)
        if close == len(p) - 1:
            flags.update(m.group(1))
            p = p[m.end() : close]
    return p, flags


def unverbose(pattern: str) -> str:
    out = []
    i = 0
    in_class = False
    escaped = False
    while i < len(pattern):
        c = pattern[i]
        if escaped:
            out.append(c)
            escaped = False
            i += 1
            continue
        if c == "\\":
            out.append(c)
            escaped = True
            i += 1
            continue
        if c == "[" and not in_class:
            in_class = True
            out.append(c)
            i += 1
            continue
        if c == "]" and in_class:
            in_class = False
            out.append(c)
            i += 1
            continue
        if not in_class and c == "#":
            while i < len(pattern) and pattern[i] != "\n":
                i += 1
            continue
        if not in_class and c.isspace():
            i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def strip_hash_comments(pattern: str) -> str | None:
    tmp = []
    i = 0
    in_class = False
    escaped = False
    while i < len(pattern):
        c = pattern[i]
        if escaped:
            tmp.append(c)
            escaped = False
            i += 1
            continue
        if c == "\\":
            tmp.append(c)
            escaped = True
            i += 1
            continue
        if c == "[" and not in_class:
            in_class = True
            tmp.append(c)
            i += 1
            continue
        if c == "]" and in_class:
            in_class = False
            tmp.append(c)
            i += 1
            continue
        if not in_class and pattern.startswith("(?#", i):
            j = pattern.find(")", i + 3)
            if j == -1:
                return None
            i = j + 1
            continue
        tmp.append(c)
        i += 1
    return "".join(tmp)


def to_js_source(pattern: str, flags: set[str]) -> tuple[str | None, str]:
    p = strip_hash_comments(pattern)
    if p is None:
        return None, "hash-comment"
    p = re.sub(r"\(\?P<([A-Za-z_][A-Za-z0-9_]*)>", r"(?<\1>", p)
    p = re.sub(r"\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)", r"\\k<\1>", p)
    if "(?P<" in p or "(?P=" in p:
        return None, "named-group"
    out = []
    i = 0
    in_class = False
    escaped = False
    while i < len(p):
        c = p[i]
        if escaped:
            if not in_class and c == "A":
                out.pop()
                out.append("^")
            elif not in_class and c == "Z":
                out.pop()
                out.append("$")
            else:
                out.append(c)
            escaped = False
            i += 1
            continue
        if c == "\\":
            out.append(c)
            escaped = True
            i += 1
            continue
        if c == "[" and not in_class:
            in_class = True
            out.append(c)
            i += 1
            continue
        if c == "]" and in_class:
            in_class = False
            out.append(c)
            i += 1
            continue
        out.append(c)
        i += 1
    p = "".join(out)
    if re.search(r"\(\?\(", p):
        return None, "conditional"
    if re.search(r"\(\?>", p):
        return None, "atomic"
    if re.search(r"(?<!\\)(?:\*\+|\+\+|\?\+|\{\d+(?:,\d*)?\}\+)", p):
        return None, "possessive"
    js_flags = ""
    if "i" in flags:
        js_flags += "i"
    if "m" in flags:
        js_flags += "m"
    if "s" in flags:
        js_flags += "s"
    return p, js_flags


def convert_pattern(raw: str) -> tuple[str, str] | None:
    try:
        expanded = expand_conditionals(raw)
    except ValueError:
        expanded = raw
    body, fl = unwrap_flags(expanded)
    if "x" in fl:
        body = unverbose(body)
    fl.discard("x")
    fl.discard("u")
    fl.discard("L")
    fl.discard("a")
    src, flags_or_err = to_js_source(body, fl)
    if src is None:
        return None
    if src in (".", ".*", ".+", "^.*$", "^", "https?://.*", "https?://.+"):
        return None
    return src, flags_or_err


def looks_http_capable(src: str) -> bool:
    s = src.lower()
    return "http" in s or s.startswith("^//") or s.startswith("//") or "https?" in s


HOST_LIT = re.compile(
    r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.)+[A-Za-z]{2,24}"
)
# Distinctive label sitting next to a domain dot or a \d* site family (bongacams\d*).
TOKEN_LIT = re.compile(
    r"(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9-]{3,})(?:\\d\*|\\[.]|\\d)"
)


def index_keys_for(src: str) -> list[str]:
    keys: set[str] = set()
    for m in HOST_LIT.finditer(src):
        host = m.group(0).replace(r"\.", ".")
        keys.add(host.lower())
        # also last two labels
        parts = host.lower().split(".")
        if len(parts) > 2:
            keys.add(".".join(parts[-2:]))
    for m in TOKEN_LIT.finditer(src):
        tok = m.group(1).lower()
        if tok not in SKIP_TOKENS:
            keys.add("~" + tok)
    return sorted(keys)


def ie_test_urls(ie) -> list[str]:
    # Lazy extractor stubs warn (and can be incomplete) if _TESTS is read.
    if "lazy_extractors" in (getattr(ie, "__module__", "") or ""):
        return []
    tests = getattr(ie, "_TESTS", None) or getattr(ie, "_TEST", None) or []
    if isinstance(tests, dict):
        tests = [tests]
    out = []
    try:
        for t in tests:
            if isinstance(t, dict):
                u = t.get("url")
                if isinstance(u, str) and u.startswith("http"):
                    out.append(u)
                    if len(out) >= 5:
                        break
    except Exception:
        pass
    return out


def collect_ytdlp() -> tuple[list[dict], dict]:
    try:
        from yt_dlp.extractor import gen_extractor_classes
        from yt_dlp.version import __version__ as ytdlp_version
    except ImportError as e:
        sys.exit(
            "yt-dlp is not installed. Create a venv and pip install yt-dlp "
            "(see the docstring at the top of this script).\n" + str(e)
        )

    stats = Counter()
    rows: list[dict] = []
    seen = set()
    classes = list(gen_extractor_classes())
    stats["extractors"] = len(classes)
    stats["ytdlp_version"] = ytdlp_version

    for ie in classes:
        if should_skip_ie(ie):
            stats["skipped_ie"] += 1
            continue
        vu = getattr(ie, "_VALID_URL", None)
        if vu is False or vu is None:
            stats["no_url"] += 1
            continue
        urls = vu if isinstance(vu, (list, tuple)) else [vu]
        tests = ie_test_urls(ie)
        converted_for_ie: list[tuple[str, str]] = []
        for raw in urls:
            if not isinstance(raw, str) or not raw:
                stats["non_str"] += 1
                continue
            got = convert_pattern(raw)
            if not got:
                stats["convert_fail"] += 1
                continue
            src, flags = got
            if not looks_http_capable(src):
                stats["non_http"] += 1
                continue
            key = (src, flags)
            converted_for_ie.append(key)
            if key in seen:
                stats["deduped"] += 1
                continue
            seen.add(key)
            rows.append({
                "src": src,
                "flags": flags,
                "ie": ie.__name__,
                "keys": index_keys_for(src),
                "tests": tests,
            })
            stats["ok"] += 1

        # Conversion self-check: any suitable() http test URL must match at
        # least one converted pattern for this IE (Python re.match semantics).
        if converted_for_ie and tests:
            compiled = []
            for src, flags in converted_for_ie:
                pyf = 0
                if "i" in flags:
                    pyf |= re.I
                if "m" in flags:
                    pyf |= re.M
                if "s" in flags:
                    pyf |= re.S
                # JS named groups (?<n>...) are (?P<n>...) in Python.
                pysrc = re.sub(r"\(\?<([A-Za-z_][A-Za-z0-9_]*)>", r"(?P<\1>", src)
                try:
                    compiled.append(re.compile(pysrc, pyf))
                except re.error:
                    stats["py_compile_fail"] += 1
                    compiled.append(None)
            for u in tests:
                try:
                    suit = ie.suitable(u)
                except Exception:
                    continue
                if not suit:
                    continue
                if not any(c is not None and c.match(u) for c in compiled):
                    stats["selftest_miss"] += 1
                    if stats["selftest_miss"] <= 8:
                        print("self-test miss:", ie.__name__, u, file=sys.stderr)

    return rows, stats


def collect_streamlink(existing: set[tuple[str, str]]) -> tuple[list[dict], dict]:
    stats = Counter()
    try:
        from streamlink import __version__ as sl_version
        from streamlink.session import Streamlink
    except ImportError:
        stats["streamlink"] = "not-installed"
        return [], stats

    stats["streamlink_version"] = sl_version
    rows: list[dict] = []
    session = Streamlink()
    names = list(session.plugins.get_names())
    stats["plugins"] = len(names)
    for name, matchers in session.plugins.iter_matchers():
        if name in SKIP_STREAMLINK:
            stats["skipped_plugin"] += 1
            continue
        for matcher in matchers or []:
            pat = getattr(matcher, "pattern", None)
            if pat is None:
                continue
            raw = pat.pattern if hasattr(pat, "pattern") else str(pat)
            py_flags = getattr(pat, "flags", 0) or 0
            fl: set[str] = set()
            if py_flags & re.I:
                fl.add("i")
            if py_flags & re.M:
                fl.add("m")
            if py_flags & re.S:
                fl.add("s")
            got = convert_pattern(raw)
            if not got:
                # Streamlink patterns are usually already JS-friendly; try raw.
                src, flags = raw, "".join(sorted(fl))
                if "x" in (raw[:8] if raw else ""):
                    stats["convert_fail"] += 1
                    continue
            else:
                src, flags = got
                # Keep case-insensitivity from the compiled Python regex.
                if "i" in fl and "i" not in flags:
                    flags += "i"
            if not looks_http_capable(src):
                stats["non_http"] += 1
                continue
            key = (src, flags)
            if key in existing:
                stats["deduped"] += 1
                continue
            existing.add(key)
            rows.append({
                "src": src,
                "flags": flags,
                "ie": "streamlink:" + name,
                "keys": index_keys_for(src),
                "tests": [],
            })
            stats["ok"] += 1
    return rows, stats


JS_BANNER = """\
// Generated by local/gen-ytdlp-sites.py — do not edit by hand.
// yt-dlp %s | streamlink %s | %s
// %d patterns (%d with a host index, %d always-tried). Regenerate:
//   python3 local/gen-ytdlp-sites.py
(function (global) {
"""

JS_BODY = r'''
  var PATTERNS = %s;
  var FLAGS = %s;
  var HOST_INDEX = %s;
  var ALWAYS = %s;

  var compiled = null;

  function compileOne(i) {
    var src = PATTERNS[i];
    if (src.charAt(0) !== "^") src = "^(?:" + src + ")";
    return new RegExp(src, FLAGS[i] || "");
  }

  function compileAll() {
    if (compiled) return compiled;
    compiled = new Array(PATTERNS.length);
    for (var i = 0; i < PATTERNS.length; i++) {
      try { compiled[i] = compileOne(i); }
      catch (e) { compiled[i] = null; }
    }
    return compiled;
  }

  function hostKeys(host) {
    var keys = [];
    var labels = host.toLowerCase().split(".");
    var i, j, tok;
    for (i = 0; i < labels.length - 1; i++) {
      keys.push(labels.slice(i).join("."));
    }
    for (i = 0; i < labels.length; i++) {
      tok = labels[i];
      if (tok.length >= 4) keys.push("~" + tok);
    }
    return keys;
  }

  function indexesFor(host) {
    var seen = {};
    var out = ALWAYS.slice();
    var i, j, list, idx;
    var keys = hostKeys(host);
    for (i = 0; i < ALWAYS.length; i++) seen[ALWAYS[i]] = 1;
    for (i = 0; i < keys.length; i++) {
      list = HOST_INDEX[keys[i]];
      if (!list) continue;
      for (j = 0; j < list.length; j++) {
        idx = list[j];
        if (seen[idx]) continue;
        seen[idx] = 1;
        out.push(idx);
      }
    }
    return out;
  }

  function isYtdlpSupportedUrl(url) {
    if (!url || typeof url !== "string") return false;
    if (!/^https?:/i.test(url)) return false;
    var host;
    try { host = new URL(url).hostname; }
    catch (e) { return false; }
    var regs = compileAll();
    var idxs = indexesFor(host);
    var i, re;
    for (i = 0; i < idxs.length; i++) {
      re = regs[idxs[i]];
      if (re && re.test(url)) return true;
    }
    return false;
  }

  // Used by tests: force-compile and report how many regexes are valid.
  isYtdlpSupportedUrl._meta = {
    patternCount: PATTERNS.length,
    alwaysCount: ALWAYS.length,
    hostKeyCount: Object.keys(HOST_INDEX).length
  };

  global.isYtdlpSupportedUrl = isYtdlpSupportedUrl;
})(typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : this));
'''


def emit_js(rows: list[dict], ytdlp_ver: str, sl_ver: str, out: Path) -> dict:
    patterns = [r["src"] for r in rows]
    flags = [r["flags"] for r in rows]
    host_index: dict[str, list[int]] = {}
    always: list[int] = []
    for i, r in enumerate(rows):
        keys = r["keys"]
        if not keys:
            always.append(i)
            continue
        for k in keys:
            host_index.setdefault(k, []).append(i)

    info = {
        "patterns": len(patterns),
        "always": len(always),
        "host_keys": len(host_index),
    }

    date = _dt.date.today().isoformat()
    sl_label = sl_ver or "skipped"
    text = (
        JS_BANNER
        % (ytdlp_ver, sl_label, date, info["patterns"], info["patterns"] - info["always"], info["always"])
        + JS_BODY
        % (
            json.dumps(patterns, ensure_ascii=False, separators=(",", ":")),
            json.dumps(flags, ensure_ascii=False, separators=(",", ":")),
            json.dumps(host_index, ensure_ascii=False, separators=(",", ":")),
            json.dumps(always, separators=(",", ":")),
        )
    )
    out.write_text(text, encoding="utf-8")
    info["bytes"] = out.stat().st_size
    return info


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("-o", "--output", type=Path, default=OUT_DEFAULT)
    args = ap.parse_args()

    rows, yt_stats = collect_ytdlp()
    existing = {(r["src"], r["flags"]) for r in rows}
    sl_rows, sl_stats = collect_streamlink(existing)
    rows.extend(sl_rows)

    ytdlp_ver = str(yt_stats.get("ytdlp_version", "?"))
    sl_ver = sl_stats.get("streamlink_version", "")
    info = emit_js(rows, ytdlp_ver, sl_ver if sl_ver else "", args.output)

    print("yt-dlp", ytdlp_ver, dict(yt_stats))
    print("streamlink", sl_ver or "not installed", dict(sl_stats))
    print(
        "wrote",
        args.output,
        "patterns=%d always=%d host_keys=%d bytes=%d"
        % (info["patterns"], info["always"], info["host_keys"], info["bytes"]),
    )
    if yt_stats.get("selftest_miss"):
        print(
            "WARNING: %d yt-dlp test URL(s) did not match the converted pattern"
            % yt_stats["selftest_miss"],
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
