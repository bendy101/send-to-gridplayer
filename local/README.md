# GridPlayer local helpers (optional)

See the top-level [README](../README.md) for install steps.

The extension always copies the stream URL to the clipboard. These helpers add
one-click open by registering the `gridplayer:` URL scheme on your OS.
GridPlayer itself must already be installed.

Chaturbate room URLs (`https://chaturbate.com/<room>/`, including uncams.com /
chaturbate.eu / .global rooms, which share the slug) are handed to GridPlayer as-is.
Its built-in yt-dlp resolver plays them with audio and shows a quality menu. No
helper rewrite or Python is used on that path.

The older Chaturbate token-master rewrite (single-use `llhls.m3u8?token=...`,
saved under `%TEMP%\GridPlayer` or `${TMPDIR:-/tmp}/GridPlayer`) is kept in the
helpers but is unused unless you set `GRIDPLAYER_CB_REWRITE=1`.

The saved playlist is cut down to the single best (highest-bandwidth) variant and
its audio rendition. With the full multi-variant master VLC starts on the 360p
variant, then switches to 1080p and re-creates its video output, which GridPlayer
draws at the wrong size (a small picture in the corner of the tile).
The timeline of such a stream shows about 0:06: that is the live window, not a clip.


## Windows
Run `register-gridplayer-protocol.ps1` (PowerShell). Undo: `unregister-gridplayer-protocol.ps1`.

## macOS
Needs `/Applications/GridPlayer.app`.
```
bash macos/register-gridplayer-protocol.sh
```
Undo: `bash macos/unregister-gridplayer-protocol.sh`

## Linux
GridPlayer is found in this order: `gridplayer` on PATH -> Flatpak (`com.vzhd1701.gridplayer`) -> Snap (`gridplayer`) -> first executable `GridPlayer*.AppImage` in `~/Applications`, `~/.local/bin`, `~/Downloads`, `/opt`.
```
bash linux/register-gridplayer-protocol.sh
```
Undo: `bash linux/unregister-gridplayer-protocol.sh`

## Then
1. Restart Chrome and reload the extension on `chrome://extensions`.
2. First use: Chrome asks "Open GridPlayerOpen?" - tick **Always allow** once.

## Windows helper 1.5.1: loopback playlist (ffmpeg mux opt-in)
GridPlayer plays the mmcdn master (separate audio + video renditions, 1080p60 LL-HLS) at a quarter of
the tile and ~2 fps, while a video-only chunklist plays fine. So when `ffmpeg.exe` is on PATH, the helper runs `ffmpeg -c copy` over the rewritten master (no
re-encoding) and serves the muxed MPEG-TS on `http://127.0.0.1:<port>/<room>.ts`; GridPlayer gets that URL.
ffmpeg runs only while GridPlayer is connected (it is stopped 20 s after the last client leaves, and
restarted with a fresh token when GridPlayer reconnects). The helper stays running (hidden) until GridPlayer
has been closed and idle for 3 minutes (8 h at most).
By default the helper serves that rewritten master on `http://127.0.0.1:<port>/<room>.m3u8` (the 1.4.0
path). An optional ffmpeg mux (`GRIDPLAYER_MUX=1`, needs `ffmpeg.exe` on PATH) remuxes the separate audio + video renditions with `-c copy`
and serves `http://127.0.0.1:<port>/<room>.ts` instead. That mux is off by default: GridPlayer's
resolver (yt-dlp) can hang on "getting link" while it tries to download an unbounded MPEG-TS as a
webpage. `GRIDPLAYER_FILE_MODE=1` goes back to the local file. `GRIDPLAYER_EXTRA_ARGS` adds arguments
(e.g. `--user-data-dir`) for testing.

Linux/macOS: the same default (playlist file, or a loopback `.m3u8` is not used there yet). Set
`GRIDPLAYER_MUX=1` to use `gridplayer-mux.py` (needs python3 + ffmpeg; re-run the register script so it
is copied next to the launcher).


## Windows helper 1.6.0 / extension 1.8.0: Stripchat + xhamsterlive
Both sites are one platform. The HLS master (`https://edge-hls.doppiocdn.<tld>/hls/<id>/master/<id>_auto.m3u8`,
`<id>` = `streamName` in the room page's `__PRELOADED_STATE__`) is public, with muxed 1080p/720p/480p/240p
variants. Plain GridPlayer cannot play it: variant playlists need `psch=v2&pkey=<key from the master's
#EXT-X-MOUFLON:PSCH lines>`, and then every segment URL is a placeholder (`.../media.mp4`) while the real URL
sits in a preceding `#EXT-X-MOUFLON:URI:` line whose filename token is obfuscated (reversed base64, XOR with
sha256 of a per-pkey key that ships in the site's player JS). The media itself is plain fMP4 (no DRM).
The helper (and `gridplayer-stripchat.py` on Linux/macOS, copied by the register scripts) fetches the master, picks
the best variant, and serves a master + decoded media playlist on `http://127.0.0.1:<port>/stripchat-<id>.m3u8`;
segments are fetched by GridPlayer straight from the CDN. If the site rotates its pkey/pdkey pairs, the key list
in `GridPlayerOpen.cs` / `gridplayer-stripchat.py` needs updating (the pairs are public; the helper also tries
every known key on an unknown pkey).
The extension resolves `stripchat.com/<room>` and `xhamsterlive.com/<room>` (page, link or thumbnail, right-click or
selected URL) from the room page and reports private/offline rooms.


## Extension 1.9.0 / Windows helper 1.7.0.0: Chaturbate room URLs + Stripchat qualities
The extension now sends Chaturbate-family rooms as `https://chaturbate.com/<room>/`
via the `gridplayer:` protocol (no token fetch). The helper passes that URL
straight through to GridPlayer. The previous token rewrite remains in the code,
gated by `GRIDPLAYER_CB_REWRITE=1`.

For Stripchat / xhamsterlive, the extension hands the helper the room page
(`https://stripchat.com/<room>` or `https://xhamsterlive.com/<room>`). The helper
resolves the HLS master and serves a loopback URL named after the site and room,
e.g. `http://127.0.0.1:<port>/stripchat/SherryAgins.m3u8` (or `/xhamsterlive/<room>.m3u8`),
so the name shows in GridPlayer and in saved playlists. Room names are URL-encoded
when they contain odd characters. The served master lists every variant from the
site master (typically 1080p / 720p / 480p / 240p, or whatever the room offers),
highest BANDWIDTH first, with the original BANDWIDTH, RESOLUTION, CODECS and NAME
tags so GridPlayer's quality menu can show them. Each `/v0.m3u8`, `/v1.m3u8`, …
is the same Mouflon-decoded media playlist as before. The master also carries
`# source-url: https://stripchat.com/<room>` and
`#EXT-X-SESSION-DATA:DATA-ID="com.gridplayer.source-url",VALUE="…"`.
`gridplayer-stripchat.py` does the same on Linux/macOS.

## Extension 1.10.0: send yt-dlp / Streamlink page URLs as-is
For any site yt-dlp (or Streamlink) already supports — BongaCams, Cam4, CamSoda, YouTube, Twitch, and the rest — the extension now hands GridPlayer the page or thumbnail link and does not sniff the stream or open a background tab. GridPlayer resolves the URL itself and shows its quality menu. Stripchat / xhamsterlive still use the helper (yt-dlp lists Stripchat but MOUFLON breaks playback). Chaturbate rooms are still sent as `https://chaturbate.com/<room>/`.

The host/URL table is generated from each extractor's `_VALID_URL` (Generic and other catch-alls are skipped, so a site's homepage or listing does not count). It ships as `ytdlp-sites.js` and is lazy-loaded by the service worker on first use. To refresh the table after a yt-dlp update:

```
python3 -m venv /tmp/gp-ytdlp-venv
/tmp/gp-ytdlp-venv/bin/pip install -U yt-dlp streamlink
/tmp/gp-ytdlp-venv/bin/python local/gen-ytdlp-sites.py
node local/test-ytdlp-sites.js
```

Streamlink is optional; its plugin URL patterns are merged in when the package is installed.
