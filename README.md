# Send to GridPlayer

An early prototype Chrome extension. Right-click a page, link, video or live stream and open it in [GridPlayer](https://github.com/vzhd1701/gridplayer).

Works on Windows, macOS (untested) and Linux. GridPlayer must already be installed.

## Companion app

Chrome extensions cannot start desktop programs. This extension opens a `gridplayer:` link, which the operating system hands to a small per-OS companion app. The companion strips the `gridplayer:` prefix and opens the URL in GridPlayer (adding it to a window that's already open, or starting one). For the few live-stream sites whose HLS playlists GridPlayer can't play directly (obfuscated segment names), it also runs a local helper that serves a clean in-memory playlist on `http://127.0.0.1`. Direct media files that only play with a watch-page Referer are served through a local proxy that adds that header.

| OS | Folder | One-time setup |
|----|--------|----------------|
| Windows | [`companion/windows`](companion/windows) | Double-click `GridPlayerOpen.exe` |
| macOS | [`companion/macos`](companion/macos) | `register-gridplayer-protocol.sh` |
| Linux | [`companion/linux`](companion/linux) | `register-gridplayer-protocol.sh` |

Shared Python helpers live in [`companion/shared`](companion/shared). Setup is once, with no admin or root password. After that, the companion starts only when you send a link.

If GridPlayer itself registered the `gridplayer:` protocol and accepted those links, the companion would only still be needed for those few playlist and Referer cases.

### Windows

1. [`GridPlayerOpen.exe`](companion/windows/GridPlayerOpen.exe) is already in [`companion/windows`](companion/windows) (also on the [latest release](https://github.com/bendy101/send-to-gridplayer/releases/latest)). To build it yourself instead, see [BUILD.md](companion/windows/BUILD.md):

   ```text
   C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe /nologo /target:winexe /out:GridPlayerOpen.exe GridPlayerOpen.cs
   ```

2. Put `GridPlayerOpen.exe` in a permanent folder (not Downloads or a temporary folder), then **double-click it**. It registers the `gridplayer:` protocol for your Windows user, pointing at its own location, and shows a message box saying whether that worked and whether GridPlayer was found. No admin rights and no PowerShell are needed. Running `GridPlayerOpen.exe --install` does the same.

Uninstall: run `GridPlayerOpen.exe --uninstall` (removes the current-user `gridplayer:` registration), then delete the exe. Uninstall does **not** change GridPlayer's shortcuts (see below).

#### YouTube videos that don't play ("Permission denied")

If a YouTube video, usually one uploaded in the last 2 days, fails in GridPlayer with `PermissionError: [Errno 13] Permission denied: '...\tmpXXXXXXXX.tmp'`, the cause is GridPlayer's start folder. yt-dlp, which GridPlayer uses to resolve links, tests some formats of new YouTube videos and writes a small temp file while doing so. If yt-dlp has no temp folder configured, that file goes in the folder GridPlayer was started in. The shortcuts GridPlayer installs start it in `C:\Program Files\GridPlayer`, which normal users can't write to, so the check fails. (Windows also starts URL-protocol handlers in `C:\Windows\System32`.) This is a known yt-dlp issue: [yt-dlp #7894](https://github.com/yt-dlp/yt-dlp/issues/7894).

What the setup does about it (helper 1.9.1.0):

- When the helper itself starts GridPlayer, it starts it in `%TEMP%\GridPlayer`.
- The same double-click / `--install` setup looks for GridPlayer shortcuts (`.lnk` files that point to `GridPlayer.exe`) in the all-users Start menu, the Public desktop, your Start menu, your desktop and your taskbar pins. It sets their **Start in** to the literal text `%TEMP%`. Windows expands `%TEMP%` when the shortcut is opened, so each user gets their own temp folder.
  - Your own shortcuts (your Start menu, desktop and taskbar pins) are changed silently.
  - The shared shortcuts (all-users Start menu, Public desktop) need admin rights. If they need changing, the setup asks **"Fix GridPlayer's shared shortcuts? Windows will ask for admin"**. If you choose Yes, Windows shows the admin prompt and the setup runs itself elevated with `--fix-shortcuts`, which changes only those shared shortcuts. If you choose No, or cancel the admin prompt, they stay as they are and the message box explains the manual fix.
- The setup message box lists which shortcuts were fixed, which already had `%TEMP%`, and which were not changed.

Manual fix: right-click the GridPlayer shortcut > **Properties** > **Shortcut** tab > set **Start in** to `%TEMP%` > OK. Do this for the Start menu and desktop shortcuts (and a taskbar pin, if you have one). Shared shortcuts may ask for admin when you save. Then close GridPlayer completely and start it again from that shortcut. A GridPlayer that is already running keeps the start folder it was opened with.

If you move `GridPlayerOpen.exe` later, double-click it again in its new location.

The setup used to be a PowerShell script (`register-gridplayer-protocol.ps1`), which many users could not run because of the PowerShell execution policy. Since helper 1.9.0.0 the setup is built into `GridPlayerOpen.exe`.

### macOS (untested)

Needs `/Applications/GridPlayer.app`. Python 3 is needed for the playlist helper and the Referer proxy.

```bash
bash companion/macos/register-gridplayer-protocol.sh
```

Uninstall: `bash companion/macos/unregister-gridplayer-protocol.sh`

### Linux

GridPlayer is found in this order: `gridplayer` on PATH, Flatpak (`com.vzhd1701.gridplayer`), Snap (`gridplayer`), or the first `GridPlayer*.AppImage` in `~/Applications`, `~/.local/bin`, `~/Downloads`, or `/opt`. Python 3 is needed for the playlist helper and the Referer proxy.

```bash
bash companion/linux/register-gridplayer-protocol.sh
```

Uninstall: `bash companion/linux/unregister-gridplayer-protocol.sh`

### Load the extension

Then, on every OS:

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select this repo folder (the one that contains `manifest.json`).
2. Restart Chrome and reload the extension.
3. Right-click a page, link, video or stream and choose **Open in GridPlayer**. The first time, Chrome asks "Open GridPlayerOpen?" — tick **Always allow**.

The URL is also copied to the clipboard, so you can paste it into GridPlayer even without the companion.

## What it sends

- Sites already supported by GridPlayer's yt-dlp or Streamlink resolvers (YouTube, Twitch and many others) are sent as the page URL, so GridPlayer can resolve them and show its quality menu. On those sites the page URL wins even if you right-click the player or a raw media link on the same page.
- A few sites whose playlists use obfuscated segment names are handled by the companion, which serves a rebuilt playlist listing every quality, best first. Those playlists are not written to disk.
- Direct media files that only play when the request includes the watch-page Referer are served through a local proxy on `http://127.0.0.1`, which adds the Referer for GridPlayer. The Windows helper logs to `%TEMP%\GridPlayer\ref-proxy.log`.

The yt-dlp / Streamlink site list ships as `ytdlp-sites.js`, generated by [`tools/gen-ytdlp-sites.py`](tools/gen-ytdlp-sites.py). More technical notes are in [`companion/README.md`](companion/README.md).

## What's new in 1.11.19

- **Helper 1.9.9.0**: the helper no longer drops room pages of the live-cam site whose special bridge mode is off. Since helper 1.9.6.0 it logged "room page received, nothing launched" and did not start GridPlayer; now it passes the room page on to GridPlayer unchanged, as before, so GridPlayer's own yt-dlp plays it. Replace your existing `GridPlayerOpen.exe` with the 1.9.9.0 build. The Linux and macOS helper script gets the same change.

## What's new in 1.11.18

- **Options page**: the extension's options now open in their own tab (also from **Extension options** on `chrome://extensions`). Changes are saved automatically and a short "Saved" message confirms it. Settings:
  - **Automatically redirect extension stream links to their source page** (on by default).
  - **Look for a stream in a hidden background tab** (on by default): for links to pages GridPlayer does not support itself, briefly open the page in a hidden tab to find its video stream.
  - **Special bridge mode for a live-cam site** (off by default): when off, that site's room links are sent as the plain room page, like other sites GridPlayer handles itself. Turn it on to use the older lookup, playlist and Chrome bridge system again. Changing it takes effect right away.
- **Live-cam site room links**: the special bridge mode is now off by default, so room links (including a room's thumbnail on a listing page) are sent as the plain room page URL. Helper 1.9.9.0 is needed for these room pages to open (see 1.11.19).

## What's new in 1.11.17

- **X/Twitter**: right-clicking near a video on X/Twitter now sends the tweet's own link (`https://x.com/<user>/status/<id>`), which GridPlayer plays, instead of a direct video segment link that did not work.

## What's new in 1.11.16

- **All stream qualities**: the extension now passes the whole stream playlist to the Windows helper (1.9.8.0), which serves every quality and audio track from `http://127.0.0.1:<port>/…`, so the player lists all qualities again instead of only one. Qualities that are not played are not downloaded. `GRIDPLAYER_MUX=1` still combines the best quality only.

## What's new in 1.11.15

- **Browser fetch bridge** for streams whose server only answers the browser itself: the Windows helper (1.9.7.0) serves the stream to GridPlayer from `http://127.0.0.1:<port>/…` as before, but each playlist and segment is fetched by the extension (an offscreen page, new `offscreen` permission) and handed to the helper over loopback. The helper and extension pair up with a random per-launch key on a port in 47811–47830. Low-latency playlist tags are removed, so GridPlayer sees a regular HLS stream. `GRIDPLAYER_MUX=1` muxes video and audio with ffmpeg if separate tracks play badly; `GRIDPLAYER_CB_BRIDGE=0` turns the bridge off. Each fetch is logged in `cb.log`. Linux and macOS helpers keep the 1.11.14 behaviour for now.

## What's new in 1.11.14

- **Single-use stream playlists are fetched once, from the extension's background**, so the link is not used up by a request whose answer the browser hides. If that fails, a new link is requested once and tried once. If that fails too, a notice shows the reason and nothing is sent. The page address is no longer sent as a fallback.
- **Helper 1.9.6.0**: no page-address fallback; on failure it logs to `cb.log` and does not start GridPlayer. For the stream picked in Chrome, the helper now fetches the stream parts itself and serves them from `http://127.0.0.1:<port>/cb/…` (`GRIDPLAYER_CB_PROXY=0` turns this off).

## What's new in 1.11.13

- **Stream playlists are fetched inside Chrome** for sites whose playlist link works only once: the extension fetches it itself, picks the best video and audio parts, and the helper (1.9.5.0) builds a local playlist from them and serves it from `http://127.0.0.1:<port>/…`. If that fails, the old way (the helper fetches it once) is tried, then the page address.
- **Diagnostics**: the helper writes `cb.log` next to `ref-proxy.log` (in `%TEMP%\GridPlayer` on Windows, `$TMPDIR/GridPlayer` on Linux and macOS), and the extension keeps its last 20 lookups in `chrome.storage.local` under `cbDiag`. Tokens are shortened in both.

## What's new in 1.11.10

- **Auto-redirect to source page** (on by default): when a tab opens one of the extension's stream links, it now goes straight to the page the stream came from. To turn this off, right-click the extension icon and choose **Options**, or open the extension's options from `chrome://extensions`. With it off, the right-click **Open Source Page** item still works.
- **Helper 1.9.3.0**: the local addresses the helper gives GridPlayer (like `http://127.0.0.1:<port>/…`) now carry the source page address at the end (`#gp_source=…`) whenever it is known, so **Open Source Page** and auto-redirect also work for these when opened in a Chrome tab, without reading the playlist.
- **Helper 1.9.4.0**: single-use stream playlists (with a `token=`) are fetched once by the helper and then served from a local address (`http://127.0.0.1:<port>/…`), so GridPlayer never uses up the token. If that one fetch fails, GridPlayer gets the page address instead. Linux/macOS get the same through `gridplayer-cbmaster.py`. If the picture looks small, try `GRIDPLAYER_MUX=1` (needs ffmpeg).

## What's new in 1.11.9

- **Open Source Page for direct stream links**: when the extension sends a stream link it found on a page rather than the page itself, it now adds the page address to the end of that link (`#gp_source=…`). If that stream link is later opened in a Chrome tab, the extension's right-click item changes to **Open Source Page**, and clicking it goes to the page the stream came from, in the same tab. Page links, such as YouTube and Twitch, are sent exactly as before. The copied link never includes the added part.

## What's new in 1.11.8

- **Open Source Page**: if you open one of the live-stream playlists the helper makes (an address like `http://127.0.0.1:<port>/…/name.m3u8`) in a Chrome tab, the extension's right-click item changes from **Open in GridPlayer** to **Open Source Page**. Click it to go to the page the stream came from, in the same tab. The helper (Windows 1.9.2.0, and the Linux/macOS helper script) now adds the source address to those playlists as a comment line that players ignore. Playlists the helper didn't create are never touched.

## What's new in 1.11.7

- Windows helper 1.9.1.0: the double-click / `--install` setup now also sets GridPlayer's shortcuts' **Start in** to `%TEMP%`, so YouTube videos that yt-dlp has to test (usually recent uploads) no longer fail with "Permission denied" when GridPlayer is started from the Start menu or desktop. Your own shortcuts are changed silently. For the shared shortcuts (all-users Start menu, Public desktop) the setup asks first and then runs itself elevated with `--fix-shortcuts`, which changes only those. `--uninstall` leaves the shortcuts as they are.
- Windows helper 1.9.1.0: when the helper starts GridPlayer, it now starts it in `%TEMP%\GridPlayer` instead of the folder it inherited. Chrome starts protocol handlers in `C:\Windows\System32`, which normal users can't write to, and yt-dlp's check of newly uploaded YouTube videos then fails with "Permission denied" on a temp file there. The VBScript and PowerShell fallback launchers do the same. If GridPlayer is already running, it keeps the working folder it was started with.

## What's new in 1.11.6

- Windows setup no longer uses a PowerShell script. Download `GridPlayerOpen.exe`, put it somewhere permanent and double-click it: it registers the `gridplayer:` protocol for your user and shows a message box with the result. `GridPlayerOpen.exe --uninstall` removes the registration. The extension itself is unchanged.

## What's new in 1.11.5

- Added a stream fallback for sites that yt-dlp can't currently resolve: instead of the page URL, the extension sends the HLS stream playlist that the video page itself provides. This works on the video page and on a right-clicked link to such a video. Other supported sites are unchanged.

## What's new in 1.11.4

Since 1.10.0:

- The yt-dlp site list now loads when the extension starts, so a supported page is actually sent as the page URL (earlier versions could fail to load the list and send a sniffed stream instead).
- On supported sites, the page URL wins over a player or download link on that same page.
- Direct media that needs a watch-page Referer is played through a local proxy. The Windows helper logs to `%TEMP%\GridPlayer\ref-proxy.log`.

The Windows companion is 1.8.1.0.

## Refreshing the yt-dlp site list

```bash
python3 -m venv /tmp/gp-ytdlp-venv
/tmp/gp-ytdlp-venv/bin/pip install -U yt-dlp streamlink
/tmp/gp-ytdlp-venv/bin/python tools/gen-ytdlp-sites.py
node tools/test-ytdlp-sites.js
```

Streamlink is optional; its plugin URL patterns are merged in when the package is installed.

## Licence

[MIT](LICENSE). Copyright (c) 2026 Benedict Harris.
