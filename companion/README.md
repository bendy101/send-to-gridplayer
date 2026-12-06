# Companion apps

Install steps are in the top-level [README](../README.md#companion-app). This folder holds the per-OS handlers that register the `gridplayer:` URL scheme so a right-click can open GridPlayer.

| Folder | What it is |
|--------|------------|
| [windows](windows) | `GridPlayerOpen.exe` source, the protocol register/unregister scripts, and a PowerShell/VBScript fallback |
| [macos](macos) | AppleScript launcher and register/unregister scripts (untested) |
| [linux](linux) | Shell launcher, `.desktop` registration, and unregister script |
| [shared](shared) | Cross-platform Python helpers (`gridplayer-stripchat.py`, `gridplayer-mux.py`), copied by the macOS and Linux register scripts |

The extension always copies the URL to the clipboard, so the companion is optional except for Stripchat and xHamsterLive.

Chaturbate room URLs (`https://chaturbate.com/<room>/`, including uncams.com / chaturbate.eu / .global rooms, which share the slug) are handed to GridPlayer as-is. Its built-in yt-dlp resolver plays them with audio and shows a quality menu. No helper rewrite or Python is used on that path.

The older Chaturbate token-master rewrite (single-use `llhls.m3u8?token=...`, saved under `%TEMP%\GridPlayer` or `${TMPDIR:-/tmp}/GridPlayer`) is kept in the helpers but is unused unless you set `GRIDPLAYER_CB_REWRITE=1`.

The saved playlist on that unused path is cut down to the single best (highest-bandwidth) variant and its audio rendition. With the full multi-variant master VLC starts on the 360p variant, then switches to 1080p and re-creates its video output, which GridPlayer draws at the wrong size (a small picture in the corner of the tile). The timeline of such a stream shows about 0:06: that is the live window, not a clip.

## Windows helper 1.5.1: loopback playlist (ffmpeg mux opt-in)

This mux is off by default and unused for current Chaturbate room URLs. When `GRIDPLAYER_MUX=1` and `ffmpeg.exe` is on PATH, the helper remuxes separate audio + video renditions with `ffmpeg -c copy` and serves `http://127.0.0.1:<port>/<room>.ts`. GridPlayer's resolver can hang on "getting link" if it tries to download an unbounded MPEG-TS as a webpage, which is why this stays opt-in. `GRIDPLAYER_FILE_MODE=1` goes back to a local playlist file. `GRIDPLAYER_EXTRA_ARGS` adds arguments (e.g. `--user-data-dir`) for testing.

On Linux/macOS, set `GRIDPLAYER_MUX=1` to use `shared/gridplayer-mux.py` (needs python3 + ffmpeg; re-run the register script so it is copied next to the launcher).

## Windows helper 1.6.0 / extension 1.8.0: Stripchat + xhamsterlive

Both sites are one platform. The HLS master (`https://edge-hls.doppiocdn.<tld>/hls/<id>/master/<id>_auto.m3u8`, `<id>` = `streamName` in the room page's `__PRELOADED_STATE__`) is public, with muxed 1080p/720p/480p/240p variants. Plain GridPlayer cannot play it: variant playlists need `psch=v2&pkey=<key from the master's #EXT-X-MOUFLON:PSCH lines>`, and then every segment URL is a placeholder (`.../media.mp4`) while the real URL sits in a preceding `#EXT-X-MOUFLON:URI:` line whose filename token is obfuscated (reversed base64, XOR with sha256 of a per-pkey key that ships in the site's player JS). The media itself is plain fMP4 (no DRM).

The helper (C# on Windows; `shared/gridplayer-stripchat.py` on Linux/macOS, copied by the register scripts) fetches the master and serves a decoded playlist on `http://127.0.0.1:<port>/…`. Segments are fetched by GridPlayer straight from the CDN. If the site rotates its pkey/pdkey pairs, the key list in `windows/GridPlayerOpen.cs` / `shared/gridplayer-stripchat.py` needs updating (the pairs are public; the helper also tries every known key on an unknown pkey). The extension resolves `stripchat.com/<room>` and `xhamsterlive.com/<room>` (page, link or thumbnail) from the room page and reports private/offline rooms.

## Extension 1.9.0 / Windows helper 1.7.0.0: Chaturbate room URLs + Stripchat qualities

The extension sends Chaturbate-family rooms as `https://chaturbate.com/<room>/` via the `gridplayer:` protocol (no token fetch). The helper passes that URL straight through to GridPlayer. The previous token rewrite remains in the code, gated by `GRIDPLAYER_CB_REWRITE=1`.

For Stripchat / xhamsterlive, the extension hands the helper the room page. The helper resolves the HLS master and serves a loopback URL named after the site and room, e.g. `http://127.0.0.1:<port>/stripchat/SherryAgins.m3u8` (or `/xhamsterlive/<room>.m3u8`). The served master lists every variant, highest BANDWIDTH first, with the original BANDWIDTH, RESOLUTION, CODECS and NAME tags so GridPlayer's quality menu can show them. Each `/v0.m3u8`, `/v1.m3u8`, … is the Mouflon-decoded media playlist. The master also carries `# source-url: https://stripchat.com/<room>` and `#EXT-X-SESSION-DATA:DATA-ID="com.gridplayer.source-url",VALUE="…"`.

## Extension 1.10.0: send yt-dlp / Streamlink page URLs as-is

For any site yt-dlp (or Streamlink) already supports — BongaCams, Cam4, CamSoda, YouTube, Twitch, and the rest — the extension hands GridPlayer the page or thumbnail link and does not sniff the stream or open a background tab. Stripchat / xhamsterlive still use the helper (yt-dlp lists Stripchat but MOUFLON breaks playback). Chaturbate rooms are still sent as `https://chaturbate.com/<room>/`.

The host/URL table is generated from each extractor's `_VALID_URL` (Generic and other catch-alls are skipped). It ships as `ytdlp-sites.js` at the repo root. To refresh it after a yt-dlp update:

```
python3 -m venv /tmp/gp-ytdlp-venv
/tmp/gp-ytdlp-venv/bin/pip install -U yt-dlp streamlink
/tmp/gp-ytdlp-venv/bin/python tools/gen-ytdlp-sites.py
node tools/test-ytdlp-sites.js
```

Streamlink is optional; its plugin URL patterns are merged in when the package is installed.
