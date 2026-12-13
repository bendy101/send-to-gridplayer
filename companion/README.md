# Companion apps

Install steps are in the top-level [README](../README.md#companion-app). This folder holds the per-OS handlers that register the `gridplayer:` URL scheme so a right-click can open GridPlayer.

| Folder | What it is |
|--------|------------|
| [windows](windows) | `GridPlayerOpen.exe` (1.9.5.0) and its source. Double-click the exe to register the `gridplayer:` protocol, `GridPlayerOpen.exe --uninstall` to remove it. Also a PowerShell/VBScript fallback launcher |
| [macos](macos) | AppleScript launcher and register/unregister scripts (untested) |
| [linux](linux) | Shell launcher, `.desktop` registration, and unregister script |
| [shared](shared) | Cross-platform Python helpers (`gridplayer-referer.py`, `gridplayer-stripchat.py`, `gridplayer-cbmaster.py`, `gridplayer-mux.py`), copied by the macOS and Linux register scripts |

The extension always copies the URL to the clipboard, so the companion is optional except for the sites the playlist helper covers and for media that needs a Referer.

## What the companion does

- **Plain links:** sites yt-dlp or Streamlink already support are passed to GridPlayer unchanged, so its own resolver plays them and shows its quality menu.
- **Playlist helper:** one live-stream platform (handled in `windows/GridPlayerOpen.cs` and `shared/gridplayer-stripchat.py`) serves public HLS with obfuscated segment names, which GridPlayer can't play directly. The helper fetches the master playlist, decodes the segment URLs and serves a clean playlist on `http://127.0.0.1:<port>/…`, listing every quality, highest bandwidth first, so GridPlayer's quality menu works. Segments still come straight from the site's CDN, and nothing is written to disk. If the site rotates its playlist keys, the key list in those two files needs updating.
- **Referer proxy:** some direct media files only play when the request includes the watch-page Referer. GridPlayer does not send one, so the companion serves the file on `http://127.0.0.1:<port>/ref/…` and adds the header (and forwards Range) when fetching from the origin. On Linux/macOS this is `shared/gridplayer-referer.py`. The Windows helper writes a short log to `%TEMP%\GridPlayer\ref-proxy.log`.

## Opt-in options

These are off by default:

- `GRIDPLAYER_MUX=1`: remux separate audio and video renditions with `ffmpeg -c copy` (ffmpeg on PATH) and serve them as one `.ts` stream. On Linux/macOS this uses `shared/gridplayer-mux.py`.
- `GRIDPLAYER_FILE_MODE=1`: write a local playlist file instead of serving one.
- `GRIDPLAYER_EXTRA_ARGS`: extra GridPlayer arguments (e.g. `--user-data-dir`) for testing.

## yt-dlp / Streamlink site list

The host/URL table is generated from each extractor's `_VALID_URL` (Generic and other catch-alls are skipped) and ships as `ytdlp-sites.js` at the repo root. To refresh it after a yt-dlp update:

```
python3 -m venv /tmp/gp-ytdlp-venv
/tmp/gp-ytdlp-venv/bin/pip install -U yt-dlp streamlink
/tmp/gp-ytdlp-venv/bin/python tools/gen-ytdlp-sites.py
node tools/test-ytdlp-sites.js
```

Streamlink is optional; its plugin URL patterns are merged in when the package is installed.
