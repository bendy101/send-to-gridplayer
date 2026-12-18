using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using System.Threading;
using System.Collections.Generic;
using Microsoft.Win32;
using System.ComponentModel;
using System.Security.Principal;
using System.Runtime.InteropServices;

[assembly: AssemblyTitle("GridPlayerOpen")]
[assembly: AssemblyProduct("GridPlayerOpen")]
[assembly: AssemblyDescription("Launches GridPlayer with a media URL")]
[assembly: AssemblyCompany("Benedict Harris")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Benedict Harris")]
[assembly: AssemblyVersion("1.9.9.0")]
[assembly: AssemblyFileVersion("1.9.9.0")]

internal static class Program
{
    const string PlayerPath = @"C:\Program Files\GridPlayer\GridPlayer.exe";
    const string Prefix = "gridplayer:";
    const string AjaxUrl = "https://chaturbate.com/get_edge_hls_url_ajax/";

    // Never use these as a playlist file name (generic path segments, not room slugs).
    static readonly string[] ReservedSlugs = {
        "livesession", "live", "session", "stream", "streams", "origin", "edge",
        "v1", "playlist", "chunklist", "index", "master", "llhls", "hls",
        "media", "video", "audio", "default", "token", "tokens", "api",
        "static", "thumb", "ri"
    };

    [STAThread]
    static int Main(string[] args)
    {
        bool dryRun = string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_DRY_RUN"), "1", StringComparison.Ordinal);
        string raw = null;
        SetupAction setup = SetupAction.None;
        bool anyArg = false;
        bool reportNext = false;
        if (args != null)
        {
            foreach (string a in args)
            {
                if (a == null) continue;
                anyArg = true;
                if (string.Equals(a, "--dry-run", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "/dry-run", StringComparison.OrdinalIgnoreCase))
                {
                    dryRun = true;
                    continue;
                }
                if (IsSetupFlag(a, "install"))
                {
                    if (setup == SetupAction.None) setup = SetupAction.Install;
                    continue;
                }
                if (IsSetupFlag(a, "uninstall"))
                {
                    setup = SetupAction.Uninstall;
                    continue;
                }
                if (IsSetupFlag(a, "fix-shortcuts"))
                {
                    setup = SetupAction.FixSharedShortcuts;
                    continue;
                }
                if (IsSetupFlag(a, "report") && setup == SetupAction.FixSharedShortcuts)
                {
                    // Next argument: file the elevated run writes its result to.
                    reportNext = true;
                    continue;
                }
                if (reportNext)
                {
                    shortcutReportFile = a;
                    reportNext = false;
                    continue;
                }
                if (raw == null) raw = a;
            }
        }
        // A gridplayer: link (protocol launch) always wins, so link handling is unchanged.
        // With no link: --uninstall removes the protocol, --install or a plain
        // double-click (no arguments at all) registers it.
        if (string.IsNullOrEmpty(raw))
        {
            if (setup == SetupAction.FixSharedShortcuts) return RunFixSharedShortcuts();
            if (setup == SetupAction.None && !anyArg) setup = SetupAction.Install;
            if (setup != SetupAction.None) return RunSetup(setup);
            return 0;
        }

        if (raw.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase))
            raw = raw.Substring(Prefix.Length);

        string url;
        try
        {
            url = Uri.UnescapeDataString(raw);
        }
        catch
        {
            return 1;
        }
        if (string.IsNullOrEmpty(url))
            return 1;

        // gp_diag=<short text> from the extension (what its Chaturbate lookup
        // did): logged to cb.log and never passed on to GridPlayer.
        string cbDiag = TakeFragParam(ref url, "gp_diag");
        CbLogIncoming(url, cbDiag);

        // 1.9.9.0: Chaturbate room pages play in GridPlayer's own yt-dlp again.
        // With the extension's special mode off, the room page is passed on to
        // GridPlayer unchanged (as before helper 1.9.6.0) instead of being dropped.
        if (IsChaturbateRoomUrl(url))
        {
            CbLog("room page received, passing to GridPlayer: " + CbRedact(url));
        }

        string target = url;
        string masterSlug = null;
        bool haveMaster = false;
        // Chaturbate / mmcdn token master (llhls.m3u8?token=...): the token is
        // single-use, so GridPlayer must never fetch it. Fetch it exactly once
        // here, cut it down to the best variant (+ audio) and serve that cached
        // text on loopback. Never calls chaturbate.com. The room page comes from
        // the incoming #gp_source= (stripped before fetching). If the one fetch
        // fails (403), GridPlayer is given the room page instead (its own
        // resolver), or the original URL if no room page is known.
        // GRIDPLAYER_CB_REWRITE=0 turns this off (pass the URL through as-is).
        string cbSource;
        string cbUrl = StripGpSource(url, out cbSource);
        bool cbPairIn = IsMmcdnHost(cbUrl) && !IsTokenMaster(cbUrl) &&
            (HasFragParam(cbUrl, "gp_audio") || HasFragParam(cbUrl, "gp_bw"));
        if (cbPairIn && !dryRun &&
            !string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_CB_REWRITE"), "0", StringComparison.Ordinal))
        {
            // 1.9.5.0: the extension fetched the master inside Chrome and sent the
            // chosen video chunklist + audio chunklist. Build the one-variant
            // master locally: no upstream fetch at all, chaturbate.com untouched.
            string pAudio = TakeFragParam(ref cbUrl, "gp_audio");
            string pBw = TakeFragParam(ref cbUrl, "gp_bw");
            string pRes = TakeFragParam(ref cbUrl, "gp_res");
            string pCodecs = TakeFragParam(ref cbUrl, "gp_codecs");
            string pFps = TakeFragParam(ref cbUrl, "gp_fps");
            string pBridge = TakeFragParam(ref cbUrl, "gp_bridge");
            string pMaster = TakeFragParam(ref cbUrl, "gp_master");   // 1.9.8.0: whole master, base64url
            if (!string.IsNullOrEmpty(pBridge) && Regex.IsMatch(pBridge, "^[a-f0-9]{32}$") &&
                !string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_CB_BRIDGE"), "0", StringComparison.Ordinal))
            {
                BridgeKey = pBridge;
                BridgeOn = true;
            }
            CbSourcePage = cbSource;
            string pSlug = MmcdnSlug(cbUrl);
            if (string.IsNullOrEmpty(pSlug)) pSlug = SlugFromRoomPage(cbSource);
            if (string.IsNullOrEmpty(pSlug)) pSlug = "stream";
            string pText = BuildPairMaster(cbUrl, pAudio, pBw, pRes, pCodecs, pFps);
            string mText = null;
            string mInfo = "";
            if (pText != null && !string.IsNullOrEmpty(pMaster))
            {
                mText = BuildAllVariantMaster(pMaster, out mInfo);
                if (mText != null) pText = mText;
            }
            if (pText != null)
            {
                string pLocal = StoreMaster(pSlug, InsertSourceMarker(pText, CbRoomPage(pSlug)));
                if (pLocal != null)
                {
                    target = pLocal;
                    masterSlug = pSlug;
                    haveMaster = true;
                    if (mText != null)
                        CbLog("pair: built all-quality master " + mInfo + " (best video=" + CbRedact(cbUrl) +
                              ", audio=" + (string.IsNullOrEmpty(pAudio) ? "(none)" : CbRedact(pAudio)) + ")");
                    else
                    {
                    if (!string.IsNullOrEmpty(pMaster)) CbLog("pair: gp_master not usable (" + mInfo + "), using the best quality only");
                    CbLog("pair: built one-variant master video=" + CbRedact(cbUrl) +
                          " audio=" + (string.IsNullOrEmpty(pAudio) ? "(none)" : CbRedact(pAudio)) +
                          " bw=" + pBw + " res=" + pRes + " codecs=" + pCodecs + " fps=" + pFps);
                    }
                    string pv = cbUrl, pa = pAudio;
                    if (!BridgeOn)
                        ThreadPool.QueueUserWorkItem(delegate { CbProbe("video", pv); if (!string.IsNullOrEmpty(pa)) CbProbe("audio", pa); });
                }
            }
            if (!haveMaster)
            {
                CbLog("pair: invalid input, nothing launched");
                return 1;
            }
            CbProxyOn = BridgeOn ||
                !string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_CB_PROXY"), "0", StringComparison.Ordinal);
        }
        else if (!dryRun && IsTokenMaster(cbUrl) && MmcdnSlug(cbUrl) != null &&
            !string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_CB_REWRITE"), "0", StringComparison.Ordinal))
        {
            string slug = MmcdnSlug(cbUrl);
            CbSourcePage = cbSource;
            string local = TryRewriteTokenMaster(cbUrl, slug);
            if (!string.IsNullOrEmpty(local))
            {
                target = local;
                masterSlug = slug;
                haveMaster = true;
                CbLog("token master: fetched once, serving cached copy on loopback");
            }
            else
            {
                // 1.9.6.0: the room page never plays in GridPlayer, so no fallback:
                // log and exit without launching anything.
                CbLog("token master: fetch failed, nothing launched (no room-page fallback)");
                return 1;
            }
        }

        string refMedia, refReferer;
        bool wantRef = RefParse(url, out refMedia, out refReferer);
        if (wantRef)
        {
            url = refMedia;
            target = refMedia;
        }

        bool sc = false;
        if (!haveMaster && !dryRun && ScDetect(url))
            sc = ScInit(url);

        if (dryRun)
        {
            try
            {
                string dir = Path.Combine(Path.GetTempPath(), "GridPlayer");
                Directory.CreateDirectory(dir);
                var dry = new StringBuilder();
                dry.Append(target);
                if (wantRef)
                {
                    dry.Append("\nreferer=").Append(refReferer);
                    dry.Append("\nproxy=1");
                }
                File.WriteAllText(Path.Combine(dir, "dry-run.txt"), dry.ToString(), new UTF8Encoding(false));
            }
            catch { }
            return 0;
        }

        // A playlist file is treated by GridPlayer as a finite video (here ~6 s long,
        // looped, with its stall recovery reloading it): choppy, wrong size. A
        // http:// URL goes through its stream resolver instead, as live, the same as
        // any other stream. So serve the already-fetched playlist on 127.0.0.1.
        //
        // Even so, GridPlayer renders the master's separate audio + video renditions
        // at a quarter of the tile and ~2 fps, while a video-only chunklist plays
        // fine. So when ffmpeg is available, mux the two renditions into one
        // MPEG-TS stream (-c copy, no re-encoding) and serve that on loopback.
        TcpListener listener = null;
        bool mux = false;
        if (sc)
        {
            try
            {
                listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                ScPort = ((IPEndPoint)listener.LocalEndpoint).Port;
                ScMode = true;
                target = AppendGpSource("http://127.0.0.1:" + ScPort + "/" + ScLoopbackPath(), ScPageUrl);
            }
            catch
            {
                listener = null;
                ScMode = false;
            }
        }
        else if (wantRef)
        {
            try
            {
                listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                int rport = ((IPEndPoint)listener.LocalEndpoint).Port;
                RefMode = true;
                RefUrl = refMedia;
                RefReferer = refReferer;
                target = AppendGpSource("http://127.0.0.1:" + rport + "/" + RefLoopbackPath(), RefSourcePage);
                RefLog("listen " + target + " origin=" + RefUrl + " referer=" + RefReferer);
            }
            catch (Exception ex)
            {
                listener = null;
                RefMode = false;
                target = AppendGpSource(target, RefSourcePage);   // proxy failed: keep the page on the direct URL
                RefLog("listen failed: " + ex.GetType().Name + ": " + ex.Message);
            }
        }
        else if (haveMaster && LastMaster != null &&
            !string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_FILE_MODE"), "1", StringComparison.Ordinal))
        {
            try
            {
                // Mux is opt-in: GridPlayer's resolver (yt-dlp) can hang forever
                // downloading an unbounded MPEG-TS as if it were a webpage.
                FfmpegPath = string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_MUX"), "1", StringComparison.Ordinal)
                    ? FindFfmpeg() : null;
                mux = FfmpegPath != null && MasterIsDemuxed(LastMaster);
                listener = BridgeOn ? BridgeListen() : null;
                if (listener == null)
                {
                    if (BridgeOn) CbLog("bridge: no free port in " + BridgePortFirst + "-" + BridgePortLast + ", the extension cannot connect");
                    listener = new TcpListener(IPAddress.Loopback, 0);
                    listener.Start();
                }
                int port = ((IPEndPoint)listener.LocalEndpoint).Port;
                string cbSlug = !string.IsNullOrEmpty(masterSlug) ? masterSlug : MmcdnSlug(url);
                target = AppendGpSource("http://127.0.0.1:" + port + "/" + SafeFileSlug(cbSlug) + (mux ? ".ts" : ".m3u8"),
                                        CbRoomPage(cbSlug));
                if (CbProxyOn && (!mux || BridgeOn))
                {
                    CbProxyPort = port;
                    string pm = CbProxyRewrite(LastMaster, null);
                    lock (MasterLock) { LastMaster = pm; }
                    if (BridgeOn)
                        CbLog("bridge: listening on 127.0.0.1:" + port + "; chunklists and segments are fetched by Chrome (extension bridge)" +
                              (mux ? ", muxed by ffmpeg" : ""));
                    else
                        CbLog("proxy: chunklists and segments are fetched through 127.0.0.1 (GRIDPLAYER_CB_PROXY=0 turns this off)");
                }
                CbLog("serving " + target + (mux ? " (ffmpeg mux)" : ""));
            }
            catch
            {
                listener = null;
                mux = false;
            }
        }

        // GRIDPLAYER_LISTEN_ONLY=1 serves the loopback proxy without launching
        // GridPlayer (safe to test while a user window is already open).
        bool listenOnly = string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_LISTEN_ONLY"), "1", StringComparison.Ordinal);
        if (!listenOnly)
        {
            var psi = new ProcessStartInfo();
            psi.FileName = PlayerPath;
            string extra = Environment.GetEnvironmentVariable("GRIDPLAYER_EXTRA_ARGS");   // e.g. --user-data-dir <dir> (testing)
            psi.Arguments = (string.IsNullOrEmpty(extra) ? "" : extra + " ") + "\"" + target.Replace("\"", "\\\"") + "\"";
            psi.UseShellExecute = false;
            // GridPlayer inherits our working folder. Chrome starts protocol
            // handlers in C:\Windows\System32, which normal users can't write
            // to, and yt-dlp's format check for newly uploaded YouTube videos
            // writes a temp file in the working folder -> PermissionError.
            string workDir = WritableWorkDir();
            if (workDir != null) psi.WorkingDirectory = workDir;
            try
            {
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                RefLog("GridPlayer start failed: " + ex.Message);
                if (listener != null) listener.Stop();
                return 1;
            }
        }
        else if (listener == null)
        {
            RefLog("LISTEN_ONLY but no loopback listener");
            return 1;
        }
        if (listener != null)
        {
            MuxMode = mux;
            ServeMaster(listener, masterSlug);
        }
        KillMux();
        return 0;
    }

    static readonly object MasterLock = new object();
    static string LastMaster;
    static DateTime LastMasterAt = DateTime.UtcNow;

    // Serve the rewritten master on loopback until GridPlayer has been gone and
    // idle for a while. The master is rebuilt with a fresh token when asked again
    // after a while (GridPlayer reloads a stalled stream by asking again).
    static void ServeMaster(TcpListener listener, string slug)
    {
        DateTime started = DateTime.UtcNow;
        DateTime lastRequest = DateTime.UtcNow;
        try
        {
            while (true)
            {
                if (listener.Pending())
                {
                    TcpClient c = listener.AcceptTcpClient();
                    if (!BridgeOn) lastRequest = DateTime.UtcNow;
                    ThreadPool.QueueUserWorkItem(delegate { HandleClient(c, slug); });
                    continue;
                }
                Thread.Sleep(150);
                // With the bridge, Chrome's polls must not keep the helper alive:
                // only GridPlayer's own requests count.
                if (BridgeOn && LastPlayerActivity > lastRequest) lastRequest = LastPlayerActivity;
                double idle = (DateTime.UtcNow - lastRequest).TotalSeconds;
                if (MuxClients() > 0) idle = 0;
                MuxMaintain();
                double age = (DateTime.UtcNow - started).TotalHours;
                if (age > 8) break;
                if (idle > 180 && Process.GetProcessesByName("GridPlayer").Length == 0) break;
            }
        }
        catch { }
        finally
        {
            try { listener.Stop(); } catch { }
        }
    }

    static void HandleClient(TcpClient c, string slug)
    {
        try
        {
            using (c)
            {
                c.ReceiveTimeout = RefMode ? 20000 : 4000;
                c.SendTimeout = RefMode ? 0 : 4000;
                NetworkStream ns = c.GetStream();
                var buf = new byte[4096];
                var raw = new MemoryStream();
                int headEnd = -1;
                while (raw.Length < 16384 && headEnd < 0)
                {
                    int n = ns.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    raw.Write(buf, 0, n);
                    headEnd = FindHeadEnd(raw.GetBuffer(), (int)raw.Length);
                }
                byte[] rawBytes = raw.ToArray();
                int hLen = headEnd >= 0 ? headEnd + 4 : rawBytes.Length;
                var head = new StringBuilder(Encoding.ASCII.GetString(rawBytes, 0, hLen));
                byte[] extra = new byte[rawBytes.Length - hLen];
                Buffer.BlockCopy(rawBytes, hLen, extra, 0, extra.Length);
                string first = head.ToString().Split('\n')[0];
                bool isHead = first.StartsWith("HEAD ", StringComparison.OrdinalIgnoreCase);
                bool isGet = first.StartsWith("GET ", StringComparison.OrdinalIgnoreCase);
                if (BridgeOn && first.IndexOf(" /bridge/", StringComparison.Ordinal) >= 0)
                {
                    try { c.SendTimeout = 10000; c.ReceiveTimeout = 15000; } catch { }
                    BridgeHandle(ns, first, head.ToString(), extra);
                    return;
                }
                if (BridgeOn) LastPlayerActivity = DateTime.UtcNow;
                if (RefMode)
                {
                    if (RefMode) { try { c.SendTimeout = 0; c.ReceiveTimeout = 0; } catch { } }
                    RefHandle(ns, head.ToString(), isHead, isGet);
                    return;
                }
                if (ScMode)
                {
                    ScHandle(ns, first, isHead, isGet);
                    return;
                }
                if (CbProxyOn && first.IndexOf(" /cb/", StringComparison.Ordinal) >= 0)
                {
                    CbProxyHandle(ns, first, isHead, isGet, head.ToString());
                    return;
                }
                if (MuxMode)
                {
                    ServeMux(c, ns, slug, isHead, isGet);
                    return;
                }
                byte[] body = new byte[0];
                string status = "200 OK";
                if (!isGet && !isHead) status = "405 Method Not Allowed";
                else body = Encoding.UTF8.GetBytes(CurrentMaster(slug));
                string hdr = "HTTP/1.1 " + status + "\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: " +
                             body.Length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
                byte[] h = Encoding.ASCII.GetBytes(hdr);
                ns.Write(h, 0, h.Length);
                if (!isHead && body.Length > 0) ns.Write(body, 0, body.Length);
                ns.Flush();
            }
        }
        catch { }
    }

    static string CurrentMaster(string slug)
    {
        lock (MasterLock)
        {
            // The master is fetched once (the token is single-use) and served
            // from this cache for every request. Re-minting a token through
            // chaturbate.com (rate-limited) only happens if explicitly enabled.
            if (!string.IsNullOrEmpty(slug) &&
                string.Equals(Environment.GetEnvironmentVariable("GRIDPLAYER_CB_REFRESH"), "1", StringComparison.Ordinal) &&
                (DateTime.UtcNow - LastMasterAt).TotalSeconds > 25)
            {
                string keep = LastMaster;
                try
                {
                    string fresh = RefreshChaturbateToken(slug);
                    if (!string.IsNullOrEmpty(fresh) && TryRewriteTokenMaster(fresh, slug) != null)
                        LastMasterAt = DateTime.UtcNow;     // LastMaster updated by the call
                    else
                        LastMaster = keep;
                }
                catch { LastMaster = keep; }
            }
            return LastMaster ?? "";
        }
    }




    // ---- Referer-gated direct media (e.g. an mp4 that 404s without the
    // watch-page Referer). The extension appends #gp_referer=<url> to the
    // media URL; this proxy fetches from the origin with that header and
    // streams the body (including Range) to GridPlayer on loopback. ----
    static bool RefMode;
    static string RefUrl;
    static string RefReferer;
    static string RefSourcePage;   // #gp_source=<page> from the incoming fragment, if any
    static string CbSourcePage;    // room page for a Chaturbate/mmcdn master, if known

    // Remove gp_source from a URL's fragment and return the decoded value in
    // `source` (null if absent or not a plain http(s) URL).
    static string StripGpSource(string url, out string source)
    {
        source = null;
        if (string.IsNullOrEmpty(url)) return url;
        int hash = url.IndexOf('#');
        if (hash < 0) return url;
        string baseUrl = url.Substring(0, hash);
        string frag = url.Substring(hash + 1);
        Match m = Regex.Match(frag, @"(?:^|&)gp_source=([^&]*)", RegexOptions.IgnoreCase);
        if (!m.Success) return url;
        string v;
        try { v = Uri.UnescapeDataString(m.Groups[1].Value); }
        catch { v = m.Groups[1].Value; }
        if (SourceMarkerLine(v).Length > 0) source = v;
        string newFrag = Regex.Replace(frag, @"(?:^|&)gp_source=[^&]*", "", RegexOptions.IgnoreCase).Trim('&');
        return newFrag.Length > 0 ? baseUrl + "#" + newFrag : baseUrl;
    }

    // Room page to advertise for a Chaturbate master: the one passed in, else
    // https://chaturbate.com/<slug>/.
    static string CbRoomPage(string slug)
    {
        if (SourceMarkerLine(CbSourcePage).Length > 0) return CbSourcePage;
        return ChaturbatePageUrl(slug);
    }

    static bool CbProxyOn;
    static int CbProxyPort;
    static readonly object CbProxyLock = new object();
    static readonly Dictionary<string, string> CbProxyById = new Dictionary<string, string>();
    static readonly Dictionary<string, string> CbProxyIds = new Dictionary<string, string>();
    static int CbProxyNext = 1;
    static int CbProxyLogged;

    // chaturbate.com/<room>/ (and the sibling hosts), or null-check only.
    static bool IsChaturbateRoomUrl(string url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        Match m = Regex.Match(url, @"^https?://(?:[a-z0-9-]+\.)*(?:chaturbate\.(?:com|eu|global)|uncams\.com)/([A-Za-z0-9_]{2,40})/?(?:[?#].*)?$", RegexOptions.IgnoreCase);
        if (!m.Success) return false;
        foreach (string bad in ReservedSlugs)
            if (string.Equals(m.Groups[1].Value, bad, StringComparison.OrdinalIgnoreCase)) return false;
        return true;
    }

    static string CbProxyLocal(string abs)
    {
        string id;
        lock (CbProxyLock)
        {
            if (!CbProxyIds.TryGetValue(abs, out id))
            {
                id = CbProxyNext.ToString();
                CbProxyNext++;
                CbProxyIds[abs] = id;
                CbProxyById[id] = abs;
            }
        }
        string name = "media";
        try
        {
            string path = new Uri(abs).AbsolutePath;
            int slash = path.LastIndexOf('/');
            if (slash >= 0 && slash < path.Length - 1) name = path.Substring(slash + 1);
        }
        catch { }
        name = Regex.Replace(name, @"[^A-Za-z0-9_.-]", "_");
        return "http://127.0.0.1:" + CbProxyPort + "/cb/" + id + "/" + name;
    }

    // Rewrite every URI of an HLS playlist (master or chunklist) to a loopback
    // URL served by this helper. `baseUrl` is the playlist's own URL (null for
    // the already-absolute master).
    static string CbProxyRewrite(string text, string baseUrl)
    {
        var sb = new StringBuilder();
        if (!string.IsNullOrEmpty(baseUrl)) text = StripLlHls(text);
        string[] lines = text.Replace("\r\n", "\n").Replace("\r", "\n").Split('\n');
        Uri baseUri = null;
        if (!string.IsNullOrEmpty(baseUrl)) { try { baseUri = new Uri(baseUrl); } catch { } }
        foreach (string line in lines)
        {
            string l = line;
            if (l.StartsWith("#"))
            {
                l = Regex.Replace(l, @"URI=""([^""]+)""", delegate(Match m)
                {
                    string abs = baseUri != null ? MakeAbsolute(baseUri, m.Groups[1].Value) : m.Groups[1].Value;
                    return "URI=\"" + CbProxyLocal(abs) + "\"";
                });
            }
            else if (l.Trim().Length > 0)
            {
                string abs = baseUri != null ? MakeAbsolute(baseUri, l.Trim()) : l.Trim();
                l = CbProxyLocal(abs);
            }
            sb.Append(l).Append('\n');
        }
        return sb.ToString();
    }

    // GET /cb/<id>/<name>: fetch the mapped mmcdn URL with the loopback
    // client's Range header, and pass status, headers and body back. Playlists
    // are rewritten so their URIs point back here too.
    static void CbProxyHandle(NetworkStream ns, string first, bool isHead, bool isGet, string head)
    {
        string upstream = null;
        try
        {
            if (!isHead && !isGet)
            {
                byte[] deny = Encoding.ASCII.GetBytes("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                ns.Write(deny, 0, deny.Length);
                return;
            }
            string[] parts = first.Split(' ');
            string path = parts.Length > 1 ? parts[1] : "";
            Match m = Regex.Match(path, @"^/cb/(\d+)/");
            if (m.Success)
                lock (CbProxyLock) CbProxyById.TryGetValue(m.Groups[1].Value, out upstream);
            if (upstream == null)
            {
                byte[] nf = Encoding.ASCII.GetBytes("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                ns.Write(nf, 0, nf.Length);
                return;
            }
            string range = RefHeader(head, "Range");
            if (BridgeOn)
            {
                BridgeServe(ns, upstream, range, isHead);
                return;
            }
            EnsureTls();
            var req = (HttpWebRequest)WebRequest.Create(upstream);
            req.Method = isHead ? "HEAD" : "GET";
            req.Timeout = 15000;
            req.ReadWriteTimeout = 600000;
            req.AllowAutoRedirect = true;
            req.AutomaticDecompression = DecompressionMethods.None;
            req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
            req.Referer = "https://chaturbate.com/";
            req.Headers["Origin"] = "https://chaturbate.com";
            req.Accept = "*/*";
            RefApplyRange(req, range);
            HttpWebResponse resp = null;
            try
            {
                try { resp = (HttpWebResponse)req.GetResponse(); }
                catch (WebException ex)
                {
                    resp = ex.Response as HttpWebResponse;
                    if (resp == null)
                    {
                        CbLog("proxy " + CbRedact(upstream) + " failed: " + ex.Status + " " + ex.Message);
                        throw;
                    }
                }
                int code = (int)resp.StatusCode;
                bool isPlaylist = upstream.IndexOf(".m3u8", StringComparison.OrdinalIgnoreCase) >= 0;
                if (code >= 400 || isPlaylist || CbProxyLogged < 6)
                {
                    CbProxyLogged++;
                    string snip = "";
                    CbLog("proxy " + (isHead ? "HEAD " : "GET ") + CbRedact(upstream) + " -> " + code + " " + (resp.StatusDescription ?? "") + snip);
                }
                if (isPlaylist && code >= 200 && code < 300 && !isHead)
                {
                    string text;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) text = sr.ReadToEnd();
                    byte[] body = Encoding.UTF8.GetBytes(CbProxyRewrite(text, resp.ResponseUri != null ? resp.ResponseUri.AbsoluteUri : upstream));
                    string hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: " + body.Length +
                                 "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
                    ns.Write(Encoding.ASCII.GetBytes(hdr), 0, hdr.Length);
                    ns.Write(body, 0, body.Length);
                    ns.Flush();
                    return;
                }
                var oh = new StringBuilder();
                oh.Append("HTTP/1.1 ").Append(code).Append(" ").Append(string.IsNullOrEmpty(resp.StatusDescription) ? "OK" : resp.StatusDescription).Append("\r\n");
                if (!string.IsNullOrEmpty(resp.ContentType)) oh.Append("Content-Type: ").Append(resp.ContentType).Append("\r\n");
                if (resp.ContentLength >= 0) oh.Append("Content-Length: ").Append(resp.ContentLength).Append("\r\n");
                string cr = resp.Headers["Content-Range"];
                if (!string.IsNullOrEmpty(cr)) oh.Append("Content-Range: ").Append(cr).Append("\r\n");
                oh.Append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
                ns.Write(Encoding.ASCII.GetBytes(oh.ToString()), 0, Encoding.ASCII.GetByteCount(oh.ToString()));
                if (!isHead)
                {
                    Stream src = resp.GetResponseStream();
                    if (src != null)
                    {
                        var buf = new byte[65536];
                        int n;
                        while ((n = src.Read(buf, 0, buf.Length)) > 0) ns.Write(buf, 0, n);
                    }
                }
                ns.Flush();
            }
            finally
            {
                if (resp != null) try { resp.Close(); } catch { }
            }
        }
        catch (Exception ex)
        {
            if (upstream == null || true) CbLog("proxy error " + ex.GetType().Name + ": " + ex.Message);
            try
            {
                byte[] err = Encoding.ASCII.GetBytes("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                ns.Write(err, 0, err.Length);
            }
            catch { }
        }
    }

    // ---- 1.9.7.0: "Chrome as fetcher" bridge ----
    // The CDN only answers Chrome's own network stack, so the helper does not
    // fetch chunklists/segments itself: the extension's offscreen document
    // long-polls GET /bridge/next?key=K on this listener, fetches the URL it is
    // given with Chrome's fetch(), and POSTs the answer to
    // /bridge/result/<id>?key=K (status in X-GP-Status, type in
    // X-GP-Content-Type, raw bytes as the body). The listener uses the first
    // free port in 47811-47830 so the extension can find it; the 32-hex key
    // (gp_bridge= in the incoming fragment) picks the right helper instance.
    const int BridgePortFirst = 47811;
    const int BridgePortLast = 47830;
    static bool BridgeOn;
    static string BridgeKey;
    static DateTime LastPlayerActivity = DateTime.MinValue;
    static readonly object BridgeLock = new object();
    static readonly Queue<BridgeJob> BridgeQueue = new Queue<BridgeJob>();
    static readonly Dictionary<int, BridgeJob> BridgeInflight = new Dictionary<int, BridgeJob>();
    static int BridgeNextId = 1;
    static DateTime BridgeLastPoll = DateTime.MinValue;
    static bool BridgeSeen;
    static bool BridgeGoneLogged;
    static int BridgePollers;

    class BridgeJob
    {
        public int Id;
        public string Url;
        public string Range;
        public DateTime Created;
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public int Status;
        public string ContentType;
        public string ContentRange;
        public string FinalUrl;
        public string Error;
        public byte[] Body;
    }

    static TcpListener BridgeListen()
    {
        for (int p = BridgePortFirst; p <= BridgePortLast; p++)
        {
            try
            {
                var l = new TcpListener(IPAddress.Loopback, p);
                l.ExclusiveAddressUse = true;
                l.Start();
                return l;
            }
            catch { }
        }
        return null;
    }

    static int FindHeadEnd(byte[] b, int len)
    {
        for (int i = 0; i + 3 < len; i++)
            if (b[i] == 13 && b[i + 1] == 10 && b[i + 2] == 13 && b[i + 3] == 10) return i;
        return -1;
    }

    static bool BridgeUrlAllowed(string url)
    {
        try
        {
            var u = new Uri(url);
            if (u.Scheme != "https") return false;
            string h = u.Host.ToLowerInvariant();
            return h.EndsWith(".live.mmcdn.com");
        }
        catch { return false; }
    }

    static string JsonStr(string s)
    {
        if (s == null) return "null";
        var sb = new StringBuilder("\"");
        foreach (char ch in s)
        {
            if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
            else if (ch < 32) sb.Append("\\u").Append(((int)ch).ToString("x4"));
            else sb.Append(ch);
        }
        return sb.Append('"').ToString();
    }

    static void SendSimple(NetworkStream ns, string status, string ctype, byte[] body)
    {
        if (body == null) body = new byte[0];
        string hdr = "HTTP/1.1 " + status + "\r\n" +
                     (string.IsNullOrEmpty(ctype) ? "" : "Content-Type: " + ctype + "\r\n") +
                     "Content-Length: " + body.Length + "\r\nCache-Control: no-store\r\n" +
                     "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                     "Connection: close\r\n\r\n";
        byte[] h = Encoding.ASCII.GetBytes(hdr);
        ns.Write(h, 0, h.Length);
        if (body.Length > 0) ns.Write(body, 0, body.Length);
        ns.Flush();
    }

    // /bridge/hello, /bridge/next, /bridge/result/<id> (all need ?key=).
    static void BridgeHandle(NetworkStream ns, string first, string head, byte[] extra)
    {
        string[] parts = first.Split(' ');
        string method = parts.Length > 0 ? parts[0].ToUpperInvariant() : "";
        string path = parts.Length > 1 ? parts[1] : "";
        if (method == "OPTIONS") { SendSimple(ns, "204 No Content", null, null); return; }
        Match km = Regex.Match(path, @"[?&]key=([a-f0-9]{32})(?:&|$)");
        if (!km.Success || km.Groups[1].Value != BridgeKey)
        {
            SendSimple(ns, "403 Forbidden", "text/plain", Encoding.ASCII.GetBytes("wrong key"));
            return;
        }
        if (path.StartsWith("/bridge/hello", StringComparison.Ordinal))
        {
            lock (BridgeLock) { BridgeLastPoll = DateTime.UtcNow; }
            SendSimple(ns, "200 OK", "text/plain", Encoding.ASCII.GetBytes("gridplayer-bridge 1"));
            return;
        }
        if (path.StartsWith("/bridge/next", StringComparison.Ordinal))
        {
            BridgeJob job = null;
            lock (BridgeLock)
            {
                if (!BridgeSeen) { BridgeSeen = true; CbLog("bridge: Chrome connected"); }
                if (BridgeGoneLogged) { BridgeGoneLogged = false; CbLog("bridge: Chrome reconnected"); }
                BridgePollers++;
                DateTime until = DateTime.UtcNow.AddSeconds(20);
                try
                {
                    while (true)
                    {
                        BridgeLastPoll = DateTime.UtcNow;
                        while (BridgeQueue.Count > 0)
                        {
                            BridgeJob j = BridgeQueue.Dequeue();
                            if ((DateTime.UtcNow - j.Created).TotalSeconds > 12) continue;   // caller gave up
                            job = j;
                            BridgeInflight[j.Id] = j;
                            break;
                        }
                        if (job != null) break;
                        int left = (int)(until - DateTime.UtcNow).TotalMilliseconds;
                        if (left <= 0) break;
                        Monitor.Wait(BridgeLock, Math.Min(left, 5000));
                    }
                }
                finally { BridgePollers--; BridgeLastPoll = DateTime.UtcNow; }
            }
            if (job == null) { SendSimple(ns, "204 No Content", null, null); return; }
            string json = "{\"id\":" + job.Id + ",\"url\":" + JsonStr(job.Url) + ",\"range\":" + JsonStr(job.Range) + "}";
            try { SendSimple(ns, "200 OK", "application/json", Encoding.UTF8.GetBytes(json)); }
            catch
            {
                // poller vanished: put the job back
                lock (BridgeLock) { BridgeInflight.Remove(job.Id); BridgeQueue.Enqueue(job); Monitor.PulseAll(BridgeLock); }
            }
            return;
        }
        Match rm = Regex.Match(path, @"^/bridge/result/(\d+)");
        if (method == "POST" && rm.Success)
        {
            int id = int.Parse(rm.Groups[1].Value);
            long len = 0;
            string cl = RefHeader(head, "Content-Length");
            if (!string.IsNullOrEmpty(cl)) long.TryParse(cl, out len);
            if (len < 0 || len > 64L * 1024 * 1024) { SendSimple(ns, "413 Payload Too Large", null, null); return; }
            var body = new byte[len];
            int got = Math.Min(extra.Length, (int)len);
            Buffer.BlockCopy(extra, 0, body, 0, got);
            while (got < len)
            {
                int n = ns.Read(body, got, (int)len - got);
                if (n <= 0) break;
                got += n;
            }
            BridgeJob job;
            lock (BridgeLock)
            {
                BridgeLastPoll = DateTime.UtcNow;
                if (BridgeInflight.TryGetValue(id, out job)) BridgeInflight.Remove(id);
            }
            if (job != null)
            {
                int st;
                int.TryParse(RefHeader(head, "X-GP-Status") ?? "0", out st);
                job.Status = st;
                job.ContentType = RefHeader(head, "X-GP-Content-Type");
                job.ContentRange = RefHeader(head, "X-GP-Content-Range");
                job.FinalUrl = RefHeader(head, "X-GP-Url");
                job.Error = RefHeader(head, "X-GP-Error");
                if (got < len) { byte[] cut = new byte[got]; Buffer.BlockCopy(body, 0, cut, 0, got); body = cut; }
                job.Body = body;
                job.Done.Set();
            }
            SendSimple(ns, "204 No Content", null, null);
            return;
        }
        SendSimple(ns, "404 Not Found", null, null);
    }

    // Ask Chrome to fetch `url`; null on timeout / no bridge.
    static BridgeJob BridgeFetch(string url, string range, out string why)
    {
        why = null;
        var job = new BridgeJob();
        lock (BridgeLock)
        {
            bool alive = BridgePollers > 0 || (DateTime.UtcNow - BridgeLastPoll).TotalSeconds < 30;
            if (BridgeSeen && !alive)
            {
                if (!BridgeGoneLogged) { BridgeGoneLogged = true; CbLog("bridge: Chrome is gone (no poll for 30 s); answering 503"); }
                why = "bridge gone";
                return null;
            }
            job.Id = BridgeNextId++;
            job.Url = url;
            job.Range = range;
            job.Created = DateTime.UtcNow;
            BridgeQueue.Enqueue(job);
            Monitor.PulseAll(BridgeLock);
        }
        // Before Chrome has connected at all, give it a while (it is scanning ports).
        int wait = BridgeSeen ? 12000 : 20000;
        if (!job.Done.WaitOne(wait, false))
        {
            lock (BridgeLock) { BridgeInflight.Remove(job.Id); job.Created = DateTime.MinValue; }
            why = BridgeSeen ? "timeout" : "Chrome never connected";
            return null;
        }
        return job;
    }

    static int BridgeLogged;

    // Serve one /cb/<n>/ request through the bridge.
    static void BridgeServe(NetworkStream ns, string upstream, string range, bool isHead)
    {
        if (!BridgeUrlAllowed(upstream))
        {
            CbLog("bridge: refused non-CDN url " + CbRedact(upstream));
            SendSimple(ns, "403 Forbidden", null, null);
            return;
        }
        DateTime t0 = DateTime.UtcNow;
        string why;
        BridgeJob job = BridgeFetch(upstream, range, out why);
        int ms = (int)(DateTime.UtcNow - t0).TotalMilliseconds;
        if (job == null)
        {
            CbLog("bridge GET " + CbRedact(upstream) + " -> " + (why == "bridge gone" ? "503" : "504") + " (" + why + ", " + ms + " ms)");
            SendSimple(ns, why == "bridge gone" ? "503 Service Unavailable" : "504 Gateway Timeout", null, null);
            return;
        }
        bool isPlaylist = upstream.IndexOf(".m3u8", StringComparison.OrdinalIgnoreCase) >= 0;
        int bytes = job.Body != null ? job.Body.Length : 0;
        if (job.Status >= 400 || job.Status == 0 || isPlaylist || BridgeLogged < 10)
        {
            BridgeLogged++;
            string snip = "";
            if ((job.Status >= 400 || job.Status == 0) && bytes > 0)
                snip = " body=[" + CbRedact(Encoding.UTF8.GetString(job.Body, 0, Math.Min(bytes, 100)).Replace("\n", " ")) + "]";
            CbLog("bridge GET " + CbRedact(upstream) + (string.IsNullOrEmpty(range) ? "" : " range=" + range) +
                  " -> " + job.Status + ", " + bytes + " bytes, " + ms + " ms" +
                  (string.IsNullOrEmpty(job.Error) ? "" : " error=" + job.Error) + snip);
        }
        if (job.Status == 0) { SendSimple(ns, "502 Bad Gateway", null, null); return; }
        if (isPlaylist && job.Status >= 200 && job.Status < 300)
        {
            string text = Encoding.UTF8.GetString(job.Body ?? new byte[0]);
            string baseUrl = BridgeUrlAllowed(job.FinalUrl) ? job.FinalUrl : upstream;
            byte[] pl = Encoding.UTF8.GetBytes(CbProxyRewrite(text, baseUrl));
            SendSimple(ns, "200 OK", "application/vnd.apple.mpegurl", isHead ? null : pl);
            return;
        }
        var oh = new StringBuilder();
        oh.Append("HTTP/1.1 ").Append(job.Status).Append(job.Status == 206 ? " Partial Content" : job.Status < 300 ? " OK" : " Error").Append("\r\n");
        if (!string.IsNullOrEmpty(job.ContentType)) oh.Append("Content-Type: ").Append(job.ContentType).Append("\r\n");
        oh.Append("Content-Length: ").Append(bytes).Append("\r\n");
        if (!string.IsNullOrEmpty(job.ContentRange)) oh.Append("Content-Range: ").Append(job.ContentRange).Append("\r\n");
        oh.Append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
        byte[] hb = Encoding.ASCII.GetBytes(oh.ToString());
        ns.Write(hb, 0, hb.Length);
        if (!isHead && bytes > 0) ns.Write(job.Body, 0, bytes);
        ns.Flush();
    }

    // LL-HLS -> plain HLS for VLC: drop partial segments, preload hints,
    // blocking-reload server control and rendition reports. Full segments and
    // #EXT-X-MAP stay (their URIs are rewritten by the caller).
    static string StripLlHls(string text)
    {
        if (string.IsNullOrEmpty(text)) return text;
        var sb = new StringBuilder();
        foreach (string line in text.Replace("\r\n", "\n").Replace("\r", "\n").Split('\n'))
        {
            if (Regex.IsMatch(line, @"^#EXT-X-(PART|PART-INF|PRELOAD-HINT|SERVER-CONTROL|RENDITION-REPORT|SKIP)\b", RegexOptions.IgnoreCase))
                continue;
            sb.Append(line).Append('\n');
        }
        return sb.ToString().TrimEnd('\n') + "\n";
    }

    static bool HasFragParam(string url, string key)
    {
        if (string.IsNullOrEmpty(url)) return false;
        int hash = url.IndexOf('#');
        if (hash < 0) return false;
        return Regex.IsMatch(url.Substring(hash + 1), @"(?:^|&)" + Regex.Escape(key) + "=", RegexOptions.IgnoreCase);
    }

    // Remove key=<value> from the URL's fragment (dropping an empty '#') and
    // return the decoded value, or null if the key is absent.
    static string TakeFragParam(ref string url, string key)
    {
        if (string.IsNullOrEmpty(url)) return null;
        int hash = url.IndexOf('#');
        if (hash < 0) return null;
        string baseUrl = url.Substring(0, hash);
        string frag = url.Substring(hash + 1);
        string pat = @"(?:^|&)" + Regex.Escape(key) + "=";
        Match m = Regex.Match(frag, pat + "([^&]*)", RegexOptions.IgnoreCase);
        if (!m.Success) return null;
        string v;
        try { v = Uri.UnescapeDataString(m.Groups[1].Value); }
        catch { v = m.Groups[1].Value; }
        string nf = Regex.Replace(frag, pat + "[^&]*", "", RegexOptions.IgnoreCase).Trim('&');
        url = nf.Length > 0 ? baseUrl + "#" + nf : baseUrl;
        return v;
    }

    // Room name from https://chaturbate.com/<room>/ (any host), or null.
    static string SlugFromRoomPage(string page)
    {
        if (string.IsNullOrEmpty(page)) return null;
        Match m = Regex.Match(page, @"^https?://[^/]+/([A-Za-z0-9_]{2,40})/?(?:[?#].*)?$", RegexOptions.IgnoreCase);
        return m.Success ? m.Groups[1].Value : null;
    }

    static bool CleanMmcdnUrl(string u)
    {
        if (string.IsNullOrEmpty(u)) return false;
        if (!Regex.IsMatch(u, @"^https?://[^\s\x00-\x1f\x7f""']+$", RegexOptions.IgnoreCase)) return false;
        return IsMmcdnHost(u);
    }

    // One-variant master from the chunklists the extension picked. Returns
    // null if anything is not what the extension would have sent.
    static string BuildPairMaster(string video, string audio, string bw, string res, string codecs, string fps)
    {
        if (!CleanMmcdnUrl(video)) return null;
        bool hasAudio = !string.IsNullOrEmpty(audio);
        if (hasAudio && !CleanMmcdnUrl(audio)) return null;
        long bwn;
        if (string.IsNullOrEmpty(bw) || !long.TryParse(bw, out bwn) || bwn <= 0) bw = "5000000";
        var sb = new StringBuilder();
        sb.Append("#EXTM3U\n#EXT-X-VERSION:6\n");
        if (hasAudio)
            sb.Append("#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"audio\",DEFAULT=YES,AUTOSELECT=YES,URI=\"").Append(audio).Append("\"\n");
        sb.Append("#EXT-X-STREAM-INF:BANDWIDTH=").Append(bw);
        if (!string.IsNullOrEmpty(res) && Regex.IsMatch(res, @"^\d{2,5}x\d{2,5}$")) sb.Append(",RESOLUTION=").Append(res);
        if (!string.IsNullOrEmpty(fps) && Regex.IsMatch(fps, @"^\d{1,3}(\.\d{1,3})?$")) sb.Append(",FRAME-RATE=").Append(fps);
        if (!string.IsNullOrEmpty(codecs) && Regex.IsMatch(codecs, @"^[A-Za-z0-9.,]{3,80}$")) sb.Append(",CODECS=\"").Append(codecs).Append("\"");
        if (hasAudio) sb.Append(",AUDIO=\"audio\"");
        sb.Append("\n").Append(video).Append("\n");
        return sb.ToString();
    }

    static bool FullMasterStored;

    static string B64UrlDecode(string s)
    {
        if (string.IsNullOrEmpty(s) || s.Length > 40000) return null;
        s = s.Replace('-', '+').Replace('_', '/');
        while (s.Length % 4 != 0) s += "=";
        try { return Encoding.UTF8.GetString(Convert.FromBase64String(s)); }
        catch { return null; }
    }

    // 1.9.8.0: rebuild the master with EVERY variant and audio rendition from
    // the master text the extension fetched (gp_master, base64url), keeping the
    // original order and attributes so GridPlayer's quality list matches.
    // Low-latency tags are dropped. Returns null (and a reason in info) if the
    // text is not a master whose URIs are all absolute mmcdn URLs.
    static string BuildAllVariantMaster(string b64, out string info)
    {
        info = "";
        string text = B64UrlDecode(b64);
        if (text == null) { info = "bad base64"; return null; }
        text = text.TrimStart('\uFEFF').Replace("\r\n", "\n").Replace("\r", "\n");
        if (!text.TrimStart().StartsWith("#EXTM3U", StringComparison.Ordinal)) { info = "not a playlist"; return null; }
        var sb = new StringBuilder();
        int variants = 0, audios = 0;
        string[] lines = text.Split('\n');
        bool expectUri = false;
        for (int i = 0; i < lines.Length; i++)
        {
            string l = lines[i].TrimEnd();
            if (l.Trim().Length == 0) continue;
            if (Regex.IsMatch(l, @"^#EXT-X-(PART|PART-INF|PRELOAD-HINT|SERVER-CONTROL|RENDITION-REPORT|SKIP)\b", RegexOptions.IgnoreCase))
                continue;
            if (l.StartsWith("#", StringComparison.Ordinal))
            {
                bool bad = false;
                l = Regex.Replace(l, @"URI=""([^""]+)""", delegate(Match m)
                {
                    if (!CleanMmcdnUrl(m.Groups[1].Value) ||
                        m.Groups[1].Value.IndexOf("://", StringComparison.Ordinal) < 0) { bad = true; }
                    return m.Value;
                });
                if (bad) { info = "non-mmcdn URI"; return null; }
                if (Regex.IsMatch(l, @"^#EXT-X-MEDIA:", RegexOptions.IgnoreCase) &&
                    Regex.IsMatch(l, @"TYPE=AUDIO", RegexOptions.IgnoreCase)) audios++;
                if (Regex.IsMatch(l, @"^#EXT-X-STREAM-INF", RegexOptions.IgnoreCase)) expectUri = true;
                sb.Append(l).Append('\n');
                continue;
            }
            if (!expectUri) continue;   // stray line
            expectUri = false;
            string u = l.Trim();
            if (!CleanMmcdnUrl(u) || u.IndexOf("://", StringComparison.Ordinal) < 0) { info = "non-mmcdn variant"; return null; }
            variants++;
            sb.Append(u).Append('\n');
        }
        if (variants == 0) { info = "no variants"; return null; }
        info = variants + " variants, " + audios + " audio renditions";
        return sb.ToString();
    }

    // MUX mode: keep only the highest-BANDWIDTH variant (and the audio
    // renditions) so ffmpeg muxes the best quality, as with the one-variant master.
    static string BestVariantMaster(string master)
    {
        if (string.IsNullOrEmpty(master)) return master;
        string[] lines = master.Replace("\r\n", "\n").Split('\n');
        long bestBw = -1;
        int bestIdx = -1;
        for (int i = 0; i + 1 < lines.Length; i++)
        {
            if (!lines[i].StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase)) continue;
            Match m = Regex.Match(lines[i], @"[,:]BANDWIDTH=(\d+)", RegexOptions.IgnoreCase);
            long bw = 0;
            if (m.Success) long.TryParse(m.Groups[1].Value, out bw);
            if (bw > bestBw) { bestBw = bw; bestIdx = i; }
        }
        if (bestIdx < 0) return master;
        var sb = new StringBuilder();
        for (int i = 0; i < lines.Length; i++)
        {
            if (lines[i].StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase) && i != bestIdx)
            {
                i++;   // skip its URI line too
                continue;
            }
            sb.Append(lines[i]);
            if (i < lines.Length - 1) sb.Append('\n');
        }
        return sb.ToString();
    }

    // Save the master under %TEMP%\GridPlayer\<slug>.m3u8 and cache it for the loopback server.
    static string StoreMaster(string slug, string text)
    {
        try
        {
            string dir = Path.Combine(Path.GetTempPath(), "GridPlayer");
            Directory.CreateDirectory(dir);
            string path = Path.Combine(dir, SafeFileSlug(slug) + ".m3u8");
            File.WriteAllText(path, text, new UTF8Encoding(false));
            FullMasterStored = Regex.Matches(text, @"^#EXT-X-STREAM-INF", RegexOptions.Multiline | RegexOptions.IgnoreCase).Count > 1;
            lock (MasterLock) { LastMaster = text; LastMasterAt = DateTime.UtcNow; }
            return path;
        }
        catch (Exception ex)
        {
            CbLog("store master failed: " + ex.GetType().Name + ": " + ex.Message);
            return null;
        }
    }

    // ---- cb.log: %TEMP%\GridPlayer\cb.log (next to ref-proxy.log) ----
    static string CbRedact(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        s = Regex.Replace(s, @"((?:token|session)(?:=|%3D))([^&#\s]{0,20})[^&#\s]*", "$1$2...", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"(gp_bridge=)([a-f0-9]{0,4})[a-f0-9]*", "$1$2...", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"(gp_master=)[A-Za-z0-9_%-]{0,8}[A-Za-z0-9_%-]*", "$1$2...", RegexOptions.IgnoreCase);
        if (s.Length > 260) s = s.Substring(0, 260) + "...";
        return s;
    }

    static void CbLog(string msg)
    {
        try
        {
            string dir = Path.Combine(Path.GetTempPath(), "GridPlayer");
            Directory.CreateDirectory(dir);
            string file = Path.Combine(dir, "cb.log");
            try { if (File.Exists(file) && new FileInfo(file).Length > 512 * 1024) File.Delete(file); } catch { }
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + (msg ?? "") + Environment.NewLine;
            lock (MasterLock) File.AppendAllText(file, line, new UTF8Encoding(false));
        }
        catch { }
    }

    // First line of cb.log for every launch that is about Chaturbate/mmcdn.
    static void CbLogIncoming(string url, string diag)
    {
        try
        {
            string kind = null;
            if (IsMmcdnHost(url))
            {
                if (IsTokenMaster(url)) kind = "token master";
                else if (HasFragParam(url, "gp_audio") || HasFragParam(url, "gp_bw")) kind = "chunklist pair";
                else kind = "mmcdn url";
            }
            else if (Regex.IsMatch(url ?? "", @"^https?://(?:[a-z0-9-]+\.)*(?:chaturbate\.(?:com|eu|global)|uncams\.com)/", RegexOptions.IgnoreCase))
                kind = "room page";
            if (kind == null && string.IsNullOrEmpty(diag)) return;
            CbLog("incoming type=" + (kind ?? "other") + " url=" + CbRedact(url) +
                  (string.IsNullOrEmpty(diag) ? "" : " ext-diag=[" + CbRedact(diag) + "]"));
        }
        catch { }
    }

    static string WebErrInfo(Exception ex)
    {
        var we = ex as WebException;
        if (we == null) return ex.GetType().Name + ": " + ex.Message;
        string code = we.Status.ToString();
        string head = "";
        var hr = we.Response as HttpWebResponse;
        if (hr != null)
        {
            code = ((int)hr.StatusCode).ToString() + " " + hr.StatusDescription;
            try
            {
                using (var sr = new StreamReader(hr.GetResponseStream(), Encoding.UTF8))
                {
                    var buf = new char[160];
                    int n = sr.Read(buf, 0, buf.Length);
                    if (n > 0) head = new string(buf, 0, n).Replace("\r", " ").Replace("\n", " ");
                }
            }
            catch { }
        }
        return code + (head.Length > 0 ? " body=[" + CbRedact(head) + "]" : "");
    }

    // Log-only GET of a chunklist, once with browser headers and once with a
    // bare player-like User-Agent, to show whether the CDN serves non-browsers.
    static void CbProbe(string what, string url)
    {
        for (int pass = 0; pass < 2; pass++)
        {
            try
            {
                EnsureTls();
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = 8000;
                req.ReadWriteTimeout = 8000;
                req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
                if (pass == 0)
                {
                    req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
                    req.Referer = "https://chaturbate.com/";
                    req.Headers["Origin"] = "https://chaturbate.com";
                }
                else
                {
                    req.UserAgent = "VLC/3.0.20 LibVLC/3.0.20";
                }
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    var buf = new char[48];
                    int n = sr.Read(buf, 0, buf.Length);
                    CbLog("probe " + what + (pass == 0 ? " browser-headers" : " player-UA") + ": " +
                          (int)resp.StatusCode + " first=[" + (n > 0 ? new string(buf, 0, n).Replace("\n", " ") : "") + "]");
                }
            }
            catch (Exception ex)
            {
                CbLog("probe " + what + (pass == 0 ? " browser-headers" : " player-UA") + ": " + WebErrInfo(ex));
            }
        }
    }

    // Add #gp_source=<percent-encoded source page> to a loopback URL handed to
    // GridPlayer, so the extension can offer / auto-open the source page when
    // that URL is opened in a Chrome tab. Unchanged unless sourceUrl is a
    // plain http(s) URL. An existing gp_source in the fragment is replaced.
    static string AppendGpSource(string targetUrl, string sourceUrl)
    {
        if (string.IsNullOrEmpty(targetUrl) || string.IsNullOrEmpty(sourceUrl)) return targetUrl;
        if (!Regex.IsMatch(sourceUrl, @"^https?://[^\s\x00-\x1f\x7f]+$", RegexOptions.IgnoreCase)) return targetUrl;
        int hash = targetUrl.IndexOf('#');
        string baseUrl = hash < 0 ? targetUrl : targetUrl.Substring(0, hash);
        string frag = hash < 0 ? "" : targetUrl.Substring(hash + 1);
        frag = Regex.Replace(frag, @"(?:^|&)gp_source=[^&]*", "", RegexOptions.IgnoreCase).Trim('&');
        string marker = "gp_source=" + Uri.EscapeDataString(sourceUrl);
        return baseUrl + "#" + (frag.Length > 0 ? frag + "&" : "") + marker;
    }

    static bool RefParse(string url, out string media, out string referer)
    {
        media = url;
        referer = null;
        if (string.IsNullOrEmpty(url)) return false;
        int hash = url.IndexOf('#');
        if (hash < 0) return false;
        string baseUrl = url.Substring(0, hash);
        string frag = url.Substring(hash + 1);
        Match m = Regex.Match(frag, @"(?:^|&)gp_referer=([^&]*)", RegexOptions.IgnoreCase);
        if (!m.Success) return false;
        try { referer = Uri.UnescapeDataString(m.Groups[1].Value); }
        catch { referer = m.Groups[1].Value; }
        // Optional #gp_source=<page>: remember it for the loopback URL and
        // keep it out of the upstream media URL.
        Match sm = Regex.Match(frag, @"(?:^|&)gp_source=([^&]*)", RegexOptions.IgnoreCase);
        if (sm.Success)
        {
            try { RefSourcePage = Uri.UnescapeDataString(sm.Groups[1].Value); }
            catch { RefSourcePage = sm.Groups[1].Value; }
        }
        string newFrag = Regex.Replace(frag, @"(?:^|&)gp_(?:referer|source)=[^&]*", "", RegexOptions.IgnoreCase).Trim('&');
        media = string.IsNullOrEmpty(newFrag) ? baseUrl : baseUrl + "#" + newFrag;
        return !string.IsNullOrEmpty(referer) && !string.IsNullOrEmpty(media);
    }

    static string RefLoopbackPath()
    {
        string name = "video.mp4";
        try
        {
            string path = new Uri(RefUrl).AbsolutePath;
            int slash = path.LastIndexOf('/');
            if (slash >= 0 && slash < path.Length - 1) name = path.Substring(slash + 1);
            name = Uri.UnescapeDataString(name);
        }
        catch { }
        if (string.IsNullOrEmpty(name)) name = "video.mp4";
        name = name.Replace("/", "").Replace("\\", "");
        if (name.Length > 120) name = name.Substring(name.Length - 120);
        return "ref/" + Uri.EscapeDataString(name);
    }

    static void RefLog(string msg)
    {
        try
        {
            string dir = Path.Combine(Path.GetTempPath(), "GridPlayer");
            Directory.CreateDirectory(dir);
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + (msg ?? "") + Environment.NewLine;
            File.AppendAllText(Path.Combine(dir, "ref-proxy.log"), line, new UTF8Encoding(false));
        }
        catch { }
    }

    static string RefHeader(string head, string name)
    {
        if (string.IsNullOrEmpty(head) || string.IsNullOrEmpty(name)) return null;
        Match m = Regex.Match(head, @"^" + Regex.Escape(name) + @"[ \t]*:[ \t]*([^\r\n]*)",
            RegexOptions.Multiline | RegexOptions.IgnoreCase);
        return m.Success ? m.Groups[1].Value.Trim() : null;
    }

    // HttpWebRequest forbids setting the Range header via Headers[]; it throws
    // ArgumentException ("must be modified using the appropriate property or
    // method"), which the proxy used to turn into a bare HTTP 502. Use AddRange.
    static bool RefApplyRange(HttpWebRequest req, string range)
    {
        if (string.IsNullOrEmpty(range)) return true;
        string v = range.Trim();
        Match m = Regex.Match(v, @"^bytes=(\d+)-(\d+)?$", RegexOptions.IgnoreCase);
        if (m.Success)
        {
            long from = long.Parse(m.Groups[1].Value);
            if (m.Groups[2].Success && m.Groups[2].Value.Length > 0)
                req.AddRange(from, long.Parse(m.Groups[2].Value));
            else
                req.AddRange(from);
            return true;
        }
        m = Regex.Match(v, @"^bytes=-(\d+)$", RegexOptions.IgnoreCase);
        if (m.Success)
        {
            req.AddRange(-long.Parse(m.Groups[1].Value));
            return true;
        }
        RefLog("unparsed Range header: " + v);
        return false;
    }

    static void RefHandle(NetworkStream ns, string head, bool isHead, bool isGet)
    {
        if (!isHead && !isGet)
        {
            byte[] deny = Encoding.ASCII.GetBytes("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            ns.Write(deny, 0, deny.Length);
            return;
        }
        string range = RefHeader(head, "Range");
        HttpWebResponse resp = null;
        try
        {
            EnsureTls();
            var req = (HttpWebRequest)WebRequest.Create(RefUrl);
            req.Method = isHead ? "HEAD" : "GET";
            req.Timeout = 30000;
            req.ReadWriteTimeout = 600000;
            req.AllowAutoRedirect = true;
            req.AutomaticDecompression = DecompressionMethods.None;
            req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
            req.Accept = "*/*";
            if (!string.IsNullOrEmpty(RefReferer)) req.Referer = RefReferer;
            RefApplyRange(req, range);
            RefLog((isHead ? "HEAD " : "GET ") + RefUrl
                + (string.IsNullOrEmpty(range) ? "" : " range=" + range)
                + (string.IsNullOrEmpty(RefReferer) ? "" : " referer=" + RefReferer));
            try
            {
                resp = (HttpWebResponse)req.GetResponse();
            }
            catch (WebException ex)
            {
                resp = ex.Response as HttpWebResponse;
                if (resp == null)
                {
                    RefLog("upstream WebException: " + ex.Status + " " + ex.Message);
                    throw;
                }
            }
            int code = (int)resp.StatusCode;
            RefLog("upstream " + code + " " + (resp.StatusDescription ?? "") + " len=" + resp.ContentLength);
            string reason = string.IsNullOrEmpty(resp.StatusDescription) ? "OK" : resp.StatusDescription;
            var oh = new StringBuilder();
            oh.Append("HTTP/1.1 ").Append(code).Append(" ").Append(reason).Append("\r\n");
            string ct = resp.ContentType;
            if (!string.IsNullOrEmpty(ct)) oh.Append("Content-Type: ").Append(ct).Append("\r\n");
            if (resp.ContentLength >= 0)
                oh.Append("Content-Length: ").Append(resp.ContentLength).Append("\r\n");
            string cr = resp.Headers["Content-Range"];
            if (!string.IsNullOrEmpty(cr)) oh.Append("Content-Range: ").Append(cr).Append("\r\n");
            string ar = resp.Headers["Accept-Ranges"];
            oh.Append("Accept-Ranges: ").Append(string.IsNullOrEmpty(ar) ? "bytes" : ar).Append("\r\n");
            oh.Append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
            byte[] hb = Encoding.ASCII.GetBytes(oh.ToString());
            ns.Write(hb, 0, hb.Length);
            if (!isHead)
            {
                Stream src = resp.GetResponseStream();
                if (src != null)
                {
                    var buf = new byte[65536];
                    int n;
                    while ((n = src.Read(buf, 0, buf.Length)) > 0)
                        ns.Write(buf, 0, n);
                }
            }
            ns.Flush();
        }
        catch (Exception ex)
        {
            RefLog("502 " + ex.GetType().Name + ": " + ex.Message);
            try
            {
                byte[] err = Encoding.ASCII.GetBytes("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                ns.Write(err, 0, err.Length);
            }
            catch { }
        }
        finally
        {
            if (resp != null) try { resp.Close(); } catch { }
        }
    }


    // ---- Stripchat / xhamsterlive (Mouflon v2) ----
    // The master playlist is public. Variant playlists need psch=v2&pkey=<key
    // from the master's #EXT-X-MOUFLON:PSCH lines>, and then list placeholder
    // segment URLs (".../media.mp4"); the real URL is in the preceding
    // #EXT-X-MOUFLON:URI line, with its filename token obfuscated: reversed
    // base64, XOR-ed with sha256(pdkey), where pdkey belongs to the pkey (the
    // pairs ship in the site's player JS; they are listed here). The media
    // itself is plain fMP4. This serves a master of every variant (best first)
    // plus a rewritten media playlist per variant, so GridPlayer's quality
    // menu can list them. Segments are fetched by GridPlayer from the CDN.
    static bool ScMode;
    static int ScPort;
    static string ScId;
    static string ScSite = "stripchat";   // "stripchat" or "xhamsterlive"
    static string ScRoom;                 // room slug, or numeric id if unknown
    static string ScPageUrl;              // https://stripchat.com/<room>, if known
    static string ScMasterUrl;       // may be null (only a variant URL known)
    static string ScPkey;
    static readonly object ScLock = new object();
    class ScVar
    {
        public string Inf;
        public string Url;
        public long Bw;
    }
    static readonly List<ScVar> ScVars = new List<ScVar>();

    static readonly string[,] ScKeys = {
        { "Zokee2OhPh9kugh4", "Quean4cai9boJa5a" },
        { "Zeechoej4aleeshi", "ubahjae7goPoodi6" },
        { "Ook7quaiNgiyuhai", "EQueeGh2kaewa3ch" },
        { "Fq6m2TO2ZeBkRPm9", "xb6di1NF9EFXHUwb" },
        { "GrRncsoByZmsiT6L", "NigHYyOD9l4rvAEb" },
        { "1Dzcc6OjP73LKbtI", "Y64UVwX5RrIWnOLp" },
        { "N2oLovTIXb0o28Uj", "ABE7Sj8jh3oPM2ae" },
        { "NTK9aqcLmNFMWrpQ", "tOcYOap4Ty1l9Jzb" },
        { "7uUnbD0jMCB9GH32", "lzCQ6QBTnLpB0zMF" },
        { "Ohi7eTRBpkAuML0l", "kExe29N2sLFrHGqu" },
        { "OLzu7QlySkG2fVRn", "CsovScFH9VirSJ4Z" }
    };
    static readonly Dictionary<string, string> ScGoodPd = new Dictionary<string, string>();

    static string ScPdKey(string pkey)
    {
        for (int i = 0; i < ScKeys.GetLength(0); i++)
            if (ScKeys[i, 0] == pkey) return ScKeys[i, 1];
        return null;
    }

    static bool ScDetect(string url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        if (Regex.IsMatch(url, @"^https?://[a-z0-9.-]*\.doppiocdn\d*\.[a-z]+/(hls/\d+/master/[^?#]*\.m3u8|[^/?#]+/\d+/[^?#]*\.m3u8)", RegexOptions.IgnoreCase))
            return true;
        return ScRoomFromUrl(url) != null;
    }

    // stripchat.com/<room> or xhamsterlive.com/<room> (one path segment).
    static string ScRoomFromUrl(string url)
    {
        try
        {
            var u = new Uri(url);
            if (!(u.Scheme == "http" || u.Scheme == "https")) return null;
            string host = (u.Host ?? "").ToLowerInvariant();
            if (!(host == "stripchat.com" || host.EndsWith(".stripchat.com") ||
                  host == "xhamsterlive.com" || host.EndsWith(".xhamsterlive.com")))
                return null;
            string path = (u.AbsolutePath ?? "").Trim(new[] { '/' });
            if (path.Length == 0 || path.IndexOf('/') >= 0) return null;
            if (!Regex.IsMatch(path, @"^[A-Za-z0-9_.%-]{2,80}$")) return null;
            return Uri.UnescapeDataString(path);
        }
        catch { return null; }
    }

    static string ScSiteFromUrl(string url)
    {
        try
        {
            string host = new Uri(url).Host.ToLowerInvariant();
            if (host == "xhamsterlive.com" || host.EndsWith(".xhamsterlive.com")) return "xhamsterlive";
        }
        catch { }
        return "stripchat";
    }

    static string ScPathSegment(string s)
    {
        if (string.IsNullOrEmpty(s)) s = "room";
        s = s.Replace("/", "").Replace("\\", "");
        if (s.Length > 80) s = s.Substring(0, 80);
        return Uri.EscapeDataString(s);
    }

    static string ScLoopbackPath()
    {
        string room = !string.IsNullOrEmpty(ScRoom) ? ScRoom : (ScId ?? "room");
        return ScSite + "/" + ScPathSegment(room) + ".m3u8";
    }

    static string ScQuoteHls(string v)
    {
        return "\"" + (v ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }

    static void ScSetSource(string pageUrl)
    {
        if (string.IsNullOrEmpty(pageUrl)) return;
        ScPageUrl = pageUrl;
        string room = ScRoomFromUrl(pageUrl);
        if (!string.IsNullOrEmpty(room)) ScRoom = room;
        ScSite = ScSiteFromUrl(pageUrl);
    }

    static string ScHttpGet(string url, out int code)
    {
        code = 0;
        try
        {
            EnsureTls();
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = 10000;
            req.ReadWriteTimeout = 10000;
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
            req.Accept = "text/html,application/xhtml+xml,application/vnd.apple.mpegurl,*/*;q=0.8";
            req.AllowAutoRedirect = true;
            using (var resp = (HttpWebResponse)req.GetResponse())
            {
                code = (int)resp.StatusCode;
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    return sr.ReadToEnd();
            }
        }
        catch (WebException we)
        {
            var r = we.Response as HttpWebResponse;
            if (r != null) code = (int)r.StatusCode;
            return null;
        }
        catch { return null; }
    }

    // Parse a master: every variant, best (highest BANDWIDTH) first, plus a usable pkey.
    static bool ScParseMaster(string masterUrl, string body)
    {
        if (string.IsNullOrEmpty(body) || body.IndexOf("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase) < 0) return false;
        string[] lines = body.Replace("\r\n", "\n").Split('\n');
        string pkey = null;
        var found = new List<ScVar>();
        for (int i = 0; i < lines.Length; i++)
        {
            string l = lines[i];
            var pm = Regex.Match(l, @"^#EXT-X-MOUFLON:PSCH:v2:(\S+)");
            if (pm.Success && pkey == null && ScPdKey(pm.Groups[1].Value) != null) pkey = pm.Groups[1].Value;
            if (!l.StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase)) continue;
            if (i + 1 >= lines.Length || lines[i + 1].Trim().Length == 0 || lines[i + 1].StartsWith("#")) continue;
            var bm = Regex.Match(l, @"(?<![A-Za-z-])BANDWIDTH=(\d+)", RegexOptions.IgnoreCase);
            long bw = bm.Success ? long.Parse(bm.Groups[1].Value) : 0;
            found.Add(new ScVar {
                Inf = l,
                Url = StripPsch(MakeAbsolute(new Uri(masterUrl), lines[i + 1].Trim())),
                Bw = bw
            });
        }
        if (found.Count == 0) return false;
        found.Sort(delegate(ScVar a, ScVar b) { return b.Bw.CompareTo(a.Bw); });
        lock (ScLock)
        {
            ScVars.Clear();
            ScVars.AddRange(found);
            ScMasterUrl = masterUrl;
            if (pkey != null) ScPkey = pkey;
            else if (ScPkey == null) ScPkey = ScKeys[0, 0];
        }
        return true;
    }

    static string ScInfFromUrl(string url)
    {
        var m = Regex.Match(url ?? "", @"_(\d+p)\.m3u8", RegexOptions.IgnoreCase);
        if (m.Success)
        {
            string name = m.Groups[1].Value;
            int h = 0;
            int.TryParse(name.TrimEnd('p', 'P'), out h);
            int w = h >= 1080 ? 1920 : h >= 720 ? 1280 : h >= 480 ? 854 : 426;
            long bw = h >= 1080 ? 6000000L : h >= 720 ? 2500000L : h >= 480 ? 1200000L : 600000L;
            return "#EXT-X-STREAM-INF:BANDWIDTH=" + bw + ",RESOLUTION=" + w + "x" + h +
                   ",CODECS=\"avc1.4d401f,mp4a.40.2\",NAME=\"" + name + "\"";
        }
        return "#EXT-X-STREAM-INF:BANDWIDTH=5000000,NAME=\"source\"";
    }

    // Custom HLS comment line (ignored by players) that lets the Chrome
    // extension offer "Open source page" on a loopback playlist tab.
    // Only written into playlists this helper generates itself, and only for a
    // plain http(s) URL without whitespace or control characters.
    static string SourceMarkerLine(string pageUrl)
    {
        if (string.IsNullOrEmpty(pageUrl)) return "";
        if (!Regex.IsMatch(pageUrl, @"^https?://[^\s\x00-\x1f\x7f]+$", RegexOptions.IgnoreCase)) return "";
        return "#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=" + pageUrl + "\n";
    }

    // Insert the marker right after the first #EXTM3U line.
    static string InsertSourceMarker(string playlist, string pageUrl)
    {
        string line = SourceMarkerLine(pageUrl);
        if (line.Length == 0 || string.IsNullOrEmpty(playlist)) return playlist;
        if (playlist.IndexOf("#EXT-X-SEND-TO-GRIDPLAYER:", StringComparison.Ordinal) >= 0) return playlist;
        int i = playlist.IndexOf("#EXTM3U", StringComparison.Ordinal);
        if (i != 0) return playlist;
        int nl = playlist.IndexOf('\n');
        if (nl < 0) return playlist;
        return playlist.Substring(0, nl + 1) + line + playlist.Substring(nl + 1);
    }

    // Room page for a Chaturbate slug, or null if the slug isn't a plain room name.
    static string ChaturbatePageUrl(string slug)
    {
        if (string.IsNullOrEmpty(slug) || !Regex.IsMatch(slug, @"^[A-Za-z0-9_]{2,40}$")) return null;
        foreach (string bad in ReservedSlugs)
        {
            if (string.Equals(slug, bad, StringComparison.OrdinalIgnoreCase)) return null;
        }
        return "https://chaturbate.com/" + slug + "/";
    }

    static string ScBuildMaster()
    {
        var sb = new StringBuilder();
        sb.Append("#EXTM3U\n");
        sb.Append(SourceMarkerLine(ScPageUrl));
        sb.Append("#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n");
        if (!string.IsNullOrEmpty(ScPageUrl))
        {
            sb.Append("# source-url: ").Append(ScPageUrl).Append('\n');
            sb.Append("#EXT-X-SESSION-DATA:DATA-ID=\"com.gridplayer.source-url\",VALUE=")
              .Append(ScQuoteHls(ScPageUrl)).Append('\n');
        }
        lock (ScLock)
        {
            for (int i = 0; i < ScVars.Count; i++)
            {
                sb.Append(ScVars[i].Inf).Append('\n');
                sb.Append("http://127.0.0.1:").Append(ScPort).Append("/v").Append(i).Append(".m3u8\n");
            }
        }
        return sb.ToString();
    }

    static string StripPsch(string url)
    {
        int qi = url.IndexOf('?');
        if (qi < 0) return url;
        var keep = new List<string>();
        foreach (string x in url.Substring(qi + 1).Split('&'))
        {
            if (x.Length == 0) continue;
            string name = x.Split('=')[0].ToLowerInvariant();
            if (name == "psch" || name == "pkey" || name == "_hls_msn" || name == "_hls_part" || name == "_hls_skip") continue;
            // Low-latency playlists add part/preload entries; the standard one is simpler.
            keep.Add(string.Equals(x, "playlistType=lowLatency", StringComparison.OrdinalIgnoreCase) ? "playlistType=standard" : x);
        }
        return url.Substring(0, qi) + (keep.Count > 0 ? "?" + string.Join("&", keep.ToArray()) : "");
    }

    static bool ScInitFromPage(string pageUrl)
    {
        int code;
        string html = ScHttpGet(pageUrl, out code);
        if (code != 200 || string.IsNullOrEmpty(html)) return false;
        var sm = Regex.Match(html, @"""streamName""\s*:\s*""(\d+)""");
        if (!sm.Success) return false;
        ScId = sm.Groups[1].Value;
        var hostM = Regex.Match(html, @"""hlsStreamHost""\s*:\s*""([a-z0-9.-]+)""", RegexOptions.IgnoreCase);
        string host = hostM.Success ? hostM.Groups[1].Value : "doppiocdn.media";
        string master = "https://edge-hls." + host + "/hls/" + ScId + "/master/" + ScId + "_auto.m3u8";
        string body = ScHttpGet(master, out code);
        return code == 200 && ScParseMaster(master, body);
    }

    static bool ScInit(string url)
    {
        try
        {
            ScPageUrl = null;
            ScSite = "stripchat";
            ScRoom = null;
            // Optional: a master/variant URL may carry ?gp_source=<room page>
            var gsm = Regex.Match(url, @"[?&]gp_source=([^&#]+)", RegexOptions.IgnoreCase);
            if (gsm.Success)
            {
                try { ScSetSource(Uri.UnescapeDataString(gsm.Groups[1].Value)); }
                catch { }
                url = Regex.Replace(url, @"([?&])gp_source=[^&#]*&?", "$1").TrimEnd('?', '&');
            }
            string roomPage = ScRoomFromUrl(url);
            if (roomPage != null)
            {
                ScSetSource(url.Split('#')[0].TrimEnd(new[] { '/' }));
                return ScInitFromPage(ScPageUrl);
            }
            var idm = Regex.Match(url, @"/(?:hls/)?(\d+)(?:/master)?/", RegexOptions.IgnoreCase);
            ScId = idm.Success ? idm.Groups[1].Value : "room";
            if (string.IsNullOrEmpty(ScRoom)) ScRoom = ScId;
            if (Regex.IsMatch(url, @"/hls/\d+/master/", RegexOptions.IgnoreCase))
            {
                int code;
                string body = ScHttpGet(url, out code);
                if (code == 200 && ScParseMaster(url, body)) return true;
                return false;
            }
            // A bare variant URL (e.g. sniffed from the page player).
            string vu = StripPsch(url);
            ScMasterUrl = null;
            lock (ScLock)
            {
                ScVars.Clear();
                ScVars.Add(new ScVar { Inf = ScInfFromUrl(vu), Url = vu, Bw = 5000000 });
            }
            var pm = Regex.Match(url, @"[?&]pkey=([^&#]+)");
            var cands = new List<string>();
            if (pm.Success && ScPdKey(pm.Groups[1].Value) != null) cands.Add(pm.Groups[1].Value);
            for (int i = 0; i < ScKeys.GetLength(0); i++) cands.Add(ScKeys[i, 0]);
            foreach (string k in cands)
            {
                ScPkey = k;
                if (ScVariantFetch(0) != null) return true;
            }
            return false;
        }
        catch { return false; }
    }

    static bool ScRefreshMaster()
    {
        string mu = ScMasterUrl;
        if (mu == null) return false;
        int code;
        string body = ScHttpGet(mu, out code);
        return code == 200 && ScParseMaster(mu, body);
    }

    static string ScDecodeToken(string enc, string pdkey)
    {
        try
        {
            char[] a = enc.ToCharArray();
            Array.Reverse(a);
            string b64 = new string(a).TrimEnd(new[] { '=' });
            while (b64.Length % 4 != 0) b64 += "=";
            byte[] data = Convert.FromBase64String(b64);
            byte[] key;
            using (var sha = System.Security.Cryptography.SHA256.Create())
                key = sha.ComputeHash(Encoding.UTF8.GetBytes(pdkey));
            var o = new byte[data.Length];
            for (int i = 0; i < data.Length; i++) o[i] = (byte)(data[i] ^ key[i % key.Length]);
            string r = Encoding.ASCII.GetString(o);
            return Regex.IsMatch(r, @"^[A-Za-z0-9]{6,}$") ? r : null;
        }
        catch { return null; }
    }

    static string ScDecodeUrl(string uri, string pkey)
    {
        var m = Regex.Match(uri, @"^(.*_)([A-Za-z0-9+/=]{16,})(_\d+\.[A-Za-z0-9]+(?:\?.*)?)$");
        if (!m.Success) return uri;           // not obfuscated
        string enc = m.Groups[2].Value;
        string pd = ScPdKey(pkey);
        string plain = pd != null ? ScDecodeToken(enc, pd) : null;
        if (plain == null)
        {
            // Unknown or rotated pkey: try every known pdkey.
            for (int i = 0; i < ScKeys.GetLength(0) && plain == null; i++)
                plain = ScDecodeToken(enc, ScKeys[i, 1]);
        }
        if (plain == null) return null;
        return m.Groups[1].Value + plain + m.Groups[3].Value;
    }

    // Fetch + rewrite the variant playlist at index (0 = best). Null if gone.
    static string ScVariantFetch(int idx)
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            string vu = null, pk;
            lock (ScLock)
            {
                pk = ScPkey;
                if (idx >= 0 && idx < ScVars.Count) vu = ScVars[idx].Url;
            }
            if (string.IsNullOrEmpty(vu)) return null;
            string full = vu + (vu.IndexOf('?') >= 0 ? "&" : "?") + "psch=v2&pkey=" + pk;
            int code;
            string body = ScHttpGet(full, out code);
            if (code == 200 && body != null && body.IndexOf("#EXTM3U") >= 0)
            {
                string outText = ScRewriteVariant(body, new Uri(vu), pk);
                if (outText != null) return outText;
            }
            // Stale CDN node / key: re-read the master and retry once.
            if (attempt == 0 && !ScRefreshMaster()) break;
        }
        return null;
    }

    static string ScRewriteVariant(string body, Uri baseUri, string pkey)
    {
        var sb = new StringBuilder();
        string pending = null;
        bool any = false;
        foreach (string raw in body.Replace("\r\n", "\n").Split('\n'))
        {
            string l = raw.TrimEnd();
            if (l.StartsWith("#EXT-X-MOUFLON:URI:", StringComparison.OrdinalIgnoreCase))
            {
                pending = ScDecodeUrl(l.Substring("#EXT-X-MOUFLON:URI:".Length), pkey);
                if (pending == null) return null;
                continue;
            }
            if (l.StartsWith("#EXT-X-MOUFLON", StringComparison.OrdinalIgnoreCase)) continue;
            if (l.StartsWith("#EXT-X-PART", StringComparison.OrdinalIgnoreCase) ||
                l.StartsWith("#EXT-X-PRELOAD-HINT", StringComparison.OrdinalIgnoreCase) ||
                l.StartsWith("#EXT-X-SERVER-CONTROL", StringComparison.OrdinalIgnoreCase) ||
                l.StartsWith("#EXT-X-RENDITION-REPORT", StringComparison.OrdinalIgnoreCase)) continue;
            if (l.Length == 0) continue;
            if (l.StartsWith("#"))
            {
                sb.Append(Regex.Replace(l, @"URI=""([^""]+)""",
                    m => "URI=\"" + MakeAbsolute(baseUri, m.Groups[1].Value) + "\"")).Append('\n');
                continue;
            }
            if (pending != null) { sb.Append(pending).Append('\n'); pending = null; any = true; }
            else if (!l.EndsWith("/media.mp4", StringComparison.OrdinalIgnoreCase))
            { sb.Append(MakeAbsolute(baseUri, l)).Append('\n'); any = true; }
        }
        return any ? sb.ToString() : null;
    }

    static void ScHandle(NetworkStream ns, string first, bool isHead, bool isGet)
    {
        byte[] body = new byte[0];
        string status = "200 OK";
        if (!isGet && !isHead) status = "405 Method Not Allowed";
        else
        {
            string path = "";
            var pm = Regex.Match(first, @"^[A-Z]+\s+(\S+)");
            if (pm.Success) path = pm.Groups[1].Value;
            var vm = Regex.Match(path, @"^/v(\d+)\.m3u8", RegexOptions.IgnoreCase);
            if (vm.Success || path.StartsWith("/v.m3u8", StringComparison.OrdinalIgnoreCase))
            {
                int idx = vm.Success ? int.Parse(vm.Groups[1].Value) : 0;
                string v = ScVariantFetch(idx);
                if (v == null) status = "404 Not Found";
                else body = Encoding.UTF8.GetBytes(v);
            }
            else
            {
                body = Encoding.UTF8.GetBytes(ScBuildMaster());
            }
        }
        string hdr = "HTTP/1.1 " + status + "\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: " +
                     body.Length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        byte[] h = Encoding.ASCII.GetBytes(hdr);
        ns.Write(h, 0, h.Length);
        if (!isHead && body.Length > 0) ns.Write(body, 0, body.Length);
        ns.Flush();
    }

    // ---- ffmpeg mux: one MPEG-TS stream from the demuxed audio + video renditions ----
    static bool MuxMode;
    static string FfmpegPath;
    static readonly object MuxLock = new object();
    static Process MuxProc;
    static readonly List<MuxClient> MuxList = new List<MuxClient>();
    static DateTime MuxNoClientSince = DateTime.UtcNow;

    class MuxClient
    {
        public readonly Queue<byte[]> Q = new Queue<byte[]>();
        public long Bytes;
        public bool Closed;
        public readonly object L = new object();
    }

    static string FindFfmpeg()
    {
        try
        {
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string d in path.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(d)) continue;
                try
                {
                    string f = Path.Combine(d.Trim().Trim(new[] { '"' }), "ffmpeg.exe");
                    if (File.Exists(f)) return f;
                }
                catch { }
            }
            string alt = @"C:\Program Files\Media\ffmpeg\bin\ffmpeg.exe";
            if (File.Exists(alt)) return alt;
        }
        catch { }
        return null;
    }

    // True when the master has a separate audio rendition (EXT-X-MEDIA TYPE=AUDIO with URI).
    static bool MasterIsDemuxed(string master)
    {
        return !string.IsNullOrEmpty(master) &&
               Regex.IsMatch(master, @"#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=", RegexOptions.IgnoreCase);
    }

    static int MuxClients()
    {
        lock (MuxLock) return MuxList.Count;
    }

    static void KillMux()
    {
        lock (MuxLock)
        {
            try { if (MuxProc != null && !MuxProc.HasExited) MuxProc.Kill(); } catch { }
            MuxProc = null;
        }
    }

    // Stop ffmpeg when nobody has been listening for a while (GridPlayer closed).
    static void MuxMaintain()
    {
        lock (MuxLock)
        {
            if (MuxList.Count > 0) { MuxNoClientSince = DateTime.UtcNow; return; }
            if (MuxProc != null && (DateTime.UtcNow - MuxNoClientSince).TotalSeconds > 20)
            {
                try { if (!MuxProc.HasExited) MuxProc.Kill(); } catch { }
                MuxProc = null;
            }
        }
    }

    // Start ffmpeg (if not running) on the current master, written to a private file.
    static void EnsureMux(string slug)
    {
        lock (MuxLock)
        {
            if (MuxProc != null)
            {
                bool dead = true;
                try { dead = MuxProc.HasExited; } catch { }
                if (!dead) return;
                MuxProc = null;
            }
            string master = CurrentMaster(slug);
            if (FullMasterStored) master = BestVariantMaster(master);
            string dir = Path.Combine(Path.GetTempPath(), "GridPlayer");
            Directory.CreateDirectory(dir);
            string file = Path.Combine(dir, SafeFileSlug(slug) + "-mux.m3u8");
            File.WriteAllText(file, master, new UTF8Encoding(false));

            var psi = new ProcessStartInfo();
            psi.FileName = FfmpegPath;
            psi.Arguments = "-hide_banner -loglevel error -nostdin -protocol_whitelist file,http,https,tcp,tls,crypto " +
                            "-fflags +genpts -live_start_index -2 -i \"" + file + "\" " +
                            "-map 0:v:0 -map 0:a:0? -c copy -f mpegts -mpegts_flags +resend_headers -flush_packets 1 pipe:1";
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            Process p = Process.Start(psi);
            MuxProc = p;
            MuxNoClientSince = DateTime.UtcNow;
            ThreadPool.QueueUserWorkItem(delegate { MuxPump(p); });
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { while (p.StandardError.ReadLine() != null) { } } catch { }
            });
        }
    }

    // Read ffmpeg's stdout and hand each chunk to every connected client.
    static void MuxPump(Process p)
    {
        var buf = new byte[65536];
        try
        {
            Stream o = p.StandardOutput.BaseStream;
            while (true)
            {
                int n = o.Read(buf, 0, buf.Length);
                if (n <= 0) break;
                var chunk = new byte[n];
                Buffer.BlockCopy(buf, 0, chunk, 0, n);
                lock (MuxLock)
                {
                    foreach (MuxClient c in MuxList)
                    {
                        lock (c.L)
                        {
                            if (c.Closed) continue;
                            if (c.Bytes > 64 * 1024 * 1024) { c.Closed = true; Monitor.PulseAll(c.L); continue; }  // client stuck
                            c.Q.Enqueue(chunk);
                            c.Bytes += n;
                            Monitor.PulseAll(c.L);
                        }
                    }
                }
            }
        }
        catch { }
        // ffmpeg ended: close the clients; GridPlayer reconnects and gets a fresh run.
        lock (MuxLock)
        {
            if (object.ReferenceEquals(MuxProc, p)) MuxProc = null;
            foreach (MuxClient c in MuxList)
                lock (c.L) { c.Closed = true; Monitor.PulseAll(c.L); }
        }
    }

    static void ServeMux(TcpClient tc, NetworkStream ns, string slug, bool isHead, bool isGet)
    {
        if (!isHead && !isGet)
        {
            byte[] bad = Encoding.ASCII.GetBytes("HTTP/1.0 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
            ns.Write(bad, 0, bad.Length);
            return;
        }
        string hdr = "HTTP/1.0 200 OK\r\nContent-Type: video/mp2t\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        byte[] h = Encoding.ASCII.GetBytes(hdr);
        ns.Write(h, 0, h.Length);
        ns.Flush();
        if (isHead) return;

        tc.SendTimeout = 15000;
        var client = new MuxClient();
        lock (MuxLock) MuxList.Add(client);
        try
        {
            EnsureMux(slug);
            while (true)
            {
                byte[] chunk = null;
                lock (client.L)
                {
                    while (client.Q.Count == 0 && !client.Closed)
                        Monitor.Wait(client.L, 1000);
                    if (client.Q.Count > 0)
                    {
                        chunk = client.Q.Dequeue();
                        client.Bytes -= chunk.Length;
                    }
                    else if (client.Closed) break;
                }
                if (chunk != null) ns.Write(chunk, 0, chunk.Length);
            }
        }
        catch { }
        finally
        {
            lock (MuxLock)
            {
                MuxList.Remove(client);
                if (MuxList.Count == 0) MuxNoClientSince = DateTime.UtcNow;
            }
        }
    }

    static bool IsTokenMaster(string url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        if (!(url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
              url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
            return false;
        if (url.IndexOf(".m3u8", StringComparison.OrdinalIgnoreCase) < 0) return false;
        return Regex.IsMatch(url, @"[?&]token=", RegexOptions.IgnoreCase);
    }

    static bool IsMmcdnHost(string url)
    {
        try
        {
            var host = new Uri(url).Host;
            if (string.IsNullOrEmpty(host)) return false;
            host = host.ToLowerInvariant();
            return host == "mmcdn.com" || host.EndsWith(".mmcdn.com");
        }
        catch
        {
            return false;
        }
    }

    // From https://edge….mmcdn.com/v1/edge/streams/origin.<slug>.<id>/…
    // Returns the room slug, or null. Never a generic path segment like "livesession".
    static string MmcdnSlug(string url)
    {
        if (string.IsNullOrEmpty(url) || !IsMmcdnHost(url)) return null;
        string path;
        try { path = new Uri(url).AbsolutePath; }
        catch { path = url; }
        var m = Regex.Match(path, @"/origin\.([A-Za-z0-9_]{2,40})\.[A-Za-z0-9]{8,}(?:/|$)", RegexOptions.IgnoreCase);
        if (!m.Success) return null;
        string slug = m.Groups[1].Value;
        foreach (string bad in ReservedSlugs)
        {
            if (string.Equals(slug, bad, StringComparison.OrdinalIgnoreCase))
                return null;
        }
        return slug;
    }

    static string SafeFileSlug(string slug)
    {
        if (string.IsNullOrEmpty(slug)) return "stream";
        string safe = Regex.Replace(slug, @"[^A-Za-z0-9_.-]", "_");
        if (safe.Length > 60) safe = safe.Substring(0, 60);
        if (string.IsNullOrEmpty(safe)) return "stream";
        foreach (string bad in ReservedSlugs)
        {
            if (string.Equals(safe, bad, StringComparison.OrdinalIgnoreCase))
                return "stream";
        }
        return safe;
    }

    static void EnsureTls()
    {
        try
        {
            SecurityProtocolType tls = SecurityProtocolType.Tls12;
            try { tls |= (SecurityProtocolType)0x3000; } catch { }
            ServicePointManager.SecurityProtocol = tls;
        }
        catch { }
    }

    static string MakeAbsolute(Uri baseUri, string rel)
    {
        if (string.IsNullOrEmpty(rel)) return rel;
        if (Regex.IsMatch(rel, @"^(data:|[a-z][a-z0-9+\-.]*:)", RegexOptions.IgnoreCase))
            return rel;
        try { return new Uri(baseUri, rel).AbsoluteUri; }
        catch { return rel; }
    }

    // POST get_edge_hls_url_ajax for a fresh single-use token URL. Null if
    // the room is offline/private or the request fails.
    static string RefreshChaturbateToken(string slug)
    {
        try
        {
            EnsureTls();
            var req = (HttpWebRequest)WebRequest.Create(AjaxUrl);
            req.Method = "POST";
            req.Timeout = 10000;
            req.ReadWriteTimeout = 10000;
            req.ContentType = "application/x-www-form-urlencoded";
            req.Accept = "application/json";
            req.UserAgent = "Mozilla/5.0";
            req.Headers["X-Requested-With"] = "XMLHttpRequest";
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            byte[] data = Encoding.UTF8.GetBytes("room_slug=" + Uri.EscapeDataString(slug));
            req.ContentLength = data.Length;
            using (var s = req.GetRequestStream())
                s.Write(data, 0, data.Length);
            string json;
            using (var resp = (HttpWebResponse)req.GetResponse())
            {
                int code = (int)resp.StatusCode;
                if (code < 200 || code >= 300) return null;
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    json = sr.ReadToEnd();
            }
            if (string.IsNullOrEmpty(json)) return null;
            var sm = Regex.Match(json, @"""success""\s*:\s*(true|false)", RegexOptions.IgnoreCase);
            var um = Regex.Match(json, @"""url""\s*:\s*""((?:\\.|[^""])*)""");
            string fresh = um.Success ? Regex.Unescape(um.Groups[1].Value).Replace("\\/", "/") : "";
            if (sm.Success && sm.Groups[1].Value.Equals("false", StringComparison.OrdinalIgnoreCase))
                return null;
            if (string.IsNullOrEmpty(fresh) ||
                !(fresh.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                  fresh.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
                return null;
            return fresh;
        }
        catch
        {
            return null;
        }
    }

    // Fetch a single-use token master once, rewrite relative URIs to absolute,
    // and save it under %TEMP%\GridPlayer\<slug>.m3u8. Returns the path, or
    // null on any failure (403, no STREAM-INF, network).
    static string TryRewriteTokenMaster(string url, string slug)
    {
        try
        {
            EnsureTls();
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = 10000;
            req.ReadWriteTimeout = 10000;
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
            req.Referer = "https://chaturbate.com/";
            req.Headers["Origin"] = "https://chaturbate.com";
            req.Accept = "application/vnd.apple.mpegurl, application/x-mpegURL, */*";
            req.AllowAutoRedirect = true;

            string body;
            using (var resp = (HttpWebResponse)req.GetResponse())
            {
                int code = (int)resp.StatusCode;
                CbLog("token master GET " + CbRedact(url) + " -> " + code);
                if (code < 200 || code >= 300) return null;
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    body = sr.ReadToEnd();
            }
            if (string.IsNullOrEmpty(body) ||
                body.IndexOf("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase) < 0)
            {
                CbLog("token master: no #EXT-X-STREAM-INF in body, first=[" +
                      CbRedact((body ?? "").Substring(0, Math.Min(120, (body ?? "").Length)).Replace("\n", " ")) + "]");
                return null;
            }

            var baseUri = new Uri(url);
            var sb = new StringBuilder();
            string[] lines = body.Replace("\r\n", "\n").Replace("\r", "\n").Split('\n');
            foreach (string line in lines)
            {
                if (line.StartsWith("#"))
                {
                    sb.Append(Regex.Replace(line, @"URI=""([^""]+)""",
                        m => "URI=\"" + MakeAbsolute(baseUri, m.Groups[1].Value) + "\""));
                }
                else if (line.Trim().Length > 0)
                {
                    sb.Append(MakeAbsolute(baseUri, line.Trim()));
                }
                else
                {
                    sb.Append(line);
                }
                sb.Append('\n');
            }

            // Keep only the best variant (+ its audio rendition): with several
            // variants VLC starts on the smallest one, then switches up and
            // re-creates the video output, which GridPlayer lays out wrongly.
            string outText = KeepBestVariant(sb.ToString());

            if (string.IsNullOrEmpty(slug))
                slug = MmcdnSlug(url);
            outText = InsertSourceMarker(outText, CbRoomPage(slug));
            return StoreMaster(slug, outText);
        }
        catch (Exception ex)
        {
            CbLog("token master GET " + CbRedact(url) + " failed: " + WebErrInfo(ex));
            return null;
        }
    }
    // Reduce a master playlist to its highest-BANDWIDTH variant and the one
    // audio rendition of that variant's AUDIO group. Returns the input
    // unchanged if anything looks odd.
    static string KeepBestVariant(string text)
    {
        try
        {
            string[] lines = text.Replace("\r\n", "\n").Split('\n');
            long bestBw = -1;
            int bestIdx = -1;
            for (int i = 0; i + 1 < lines.Length; i++)
            {
                if (!lines[i].StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase)) continue;
                var bm = Regex.Match(lines[i], @"(?<![A-Za-z-])BANDWIDTH=(\d+)", RegexOptions.IgnoreCase);
                long bw = bm.Success ? long.Parse(bm.Groups[1].Value) : 0;
                if (bw > bestBw && lines[i + 1].Trim().Length > 0 && !lines[i + 1].StartsWith("#"))
                {
                    bestBw = bw;
                    bestIdx = i;
                }
            }
            if (bestIdx < 0) return text;

            var gm = Regex.Match(lines[bestIdx], @"AUDIO=""([^""]*)""", RegexOptions.IgnoreCase);
            string group = gm.Success ? gm.Groups[1].Value : null;

            var sb = new StringBuilder();
            sb.Append("#EXTM3U\n");
            foreach (string l in lines)
            {
                if (l.StartsWith("#EXT-X-VERSION", StringComparison.OrdinalIgnoreCase) ||
                    l.StartsWith("#EXT-X-INDEPENDENT-SEGMENTS", StringComparison.OrdinalIgnoreCase))
                    sb.Append(l).Append('\n');
            }
            if (group != null)
            {
                string pick = null;
                foreach (string l in lines)
                {
                    if (!l.StartsWith("#EXT-X-MEDIA", StringComparison.OrdinalIgnoreCase)) continue;
                    if (!Regex.IsMatch(l, @"TYPE=AUDIO", RegexOptions.IgnoreCase)) continue;
                    if (!Regex.IsMatch(l, @"GROUP-ID=""" + Regex.Escape(group) + @"""", RegexOptions.IgnoreCase)) continue;
                    if (pick == null || (Regex.IsMatch(l, @"DEFAULT=YES", RegexOptions.IgnoreCase) &&
                                         !Regex.IsMatch(pick, @"DEFAULT=YES", RegexOptions.IgnoreCase)))
                        pick = l;
                }
                if (pick == null) return text;
                sb.Append(pick).Append('\n');
            }
            sb.Append(lines[bestIdx]).Append('\n');
            sb.Append(lines[bestIdx + 1].Trim()).Append('\n');
            return sb.ToString();
        }
        catch
        {
            return text;
        }
    }

    // ---- Setup: register / unregister the gridplayer: protocol (current user) ----
    // Replaces the old register-/unregister-gridplayer-protocol.ps1 scripts, which
    // many users can't run because of the PowerShell execution policy.
    // Double-click (no arguments) or --install registers; --uninstall removes.
    const string ProtocolKey = @"Software\Classes\gridplayer";
    const string ProtocolCommandKey = @"Software\Classes\gridplayer\shell\open\command";
    const string ProtocolDescription = "URL:GridPlayer Protocol";
    const string SetupTitle = "Send to GridPlayer setup";

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);

    enum SetupAction { None, Install, Uninstall, FixSharedShortcuts }

    static bool IsSetupFlag(string a, string name)
    {
        return string.Equals(a, "--" + name, StringComparison.OrdinalIgnoreCase) ||
               string.Equals(a, "/" + name, StringComparison.OrdinalIgnoreCase) ||
               string.Equals(a, "-" + name, StringComparison.OrdinalIgnoreCase);
    }

    static int RunSetup(SetupAction action)
    {
        bool ok;
        string message;
        try
        {
            if (action == SetupAction.Uninstall)
                ok = UninstallProtocol(out message);
            else
                ok = InstallProtocol(out message);
        }
        catch (Exception ex)
        {
            ok = false;
            message = (action == SetupAction.Uninstall ? "Uninstall" : "Setup") + " failed:\n" +
                      ex.GetType().Name + ": " + ex.Message;
        }
        ShowOrLog(ok, message, action == SetupAction.Install);
        return ok ? 0 : 1;
    }

    // Shows the setup result. For a successful install, shared GridPlayer
    // shortcuts that still need fixing are offered here (question box, then an
    // elevated --fix-shortcuts run that changes only those shortcuts).
    static void ShowOrLog(bool ok, string message, bool offerSharedShortcuts)
    {
        string log = Environment.GetEnvironmentVariable("GRIDPLAYER_SETUP_LOG");
        if (offerSharedShortcuts && ok)
        {
            try
            {
                List<ShortcutInfo> shared = SharedShortcutsNeedingFix();
                string status = null;
                if (shared.Count > 0) status = OfferSharedShortcutFix(shared);
                string section = DescribeSharedShortcuts(status);
                if (section.Length > 0) message = message.TrimEnd(new[] { '\n' }) + "\n" + section;
            }
            catch (Exception ex)
            {
                message = message.TrimEnd(new[] { '\n' }) + "\n  Could not check the shared GridPlayer shortcuts: " + ex.Message + "\n  " + ManualShortcutFix + "\n";
            }
        }
        if (!string.IsNullOrEmpty(log))
        {
            // Testing only: record the result instead of showing the message box.
            try { File.WriteAllText(log, (ok ? "OK" : "FAILED") + "\n" + message + "\n", new UTF8Encoding(false)); } catch { }
        }
        else
        {
            try
            {
                uint flags = 0x00000000u | 0x00010000u | 0x00040000u | (ok ? 0x00000040u : 0x00000010u);
                // MB_OK | MB_SETFOREGROUND | MB_TOPMOST | (information or error icon)
                MessageBoxW(IntPtr.Zero, message, SetupTitle, flags);
            }
            catch { }
        }
    }

    static string SelfPath()
    {
        // Assembly location = this .exe on .NET Framework. (Process.MainModule would
        // be the host if the assembly were ever run by one, e.g. mono.)
        try
        {
            string f = Assembly.GetExecutingAssembly().Location;
            if (!string.IsNullOrEmpty(f) && f.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                !Path.GetFileName(f).StartsWith("mono", StringComparison.OrdinalIgnoreCase))
                return Path.GetFullPath(f);
        }
        catch { }
        try
        {
            using (Process p = Process.GetCurrentProcess())
            {
                string f = p.MainModule.FileName;
                if (!string.IsNullOrEmpty(f)) return Path.GetFullPath(f);
            }
        }
        catch { }
        return Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
    }

    static bool InstallProtocol(out string message)
    {
        string self = SelfPath();
        string command = "\"" + self + "\" \"%1\"";
        string previous = ReadProtocolCommand();

        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(ProtocolKey))
        {
            if (k == null) throw new InvalidOperationException("Could not open HKCU\\" + ProtocolKey);
            k.SetValue("", ProtocolDescription, RegistryValueKind.String);
            k.SetValue("URL Protocol", "", RegistryValueKind.String);
        }
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(ProtocolCommandKey))
        {
            if (k == null) throw new InvalidOperationException("Could not open HKCU\\" + ProtocolCommandKey);
            k.SetValue("", command, RegistryValueKind.String);
        }

        // Read back to confirm what Windows will use.
        string written = ReadProtocolCommand();
        if (!string.Equals(written, command, StringComparison.Ordinal))
        {
            message = "Setup failed: the gridplayer: protocol could not be verified after writing it.\n\n" +
                      "Expected: " + command + "\nFound: " + (written ?? "(nothing)");
            return false;
        }

        string player = FindGridPlayer();
        var sb = new StringBuilder();
        sb.Append("Setup worked.\n\n");
        sb.Append("The gridplayer: protocol is registered for your Windows user (no admin needed).\n\n");
        sb.Append("Links from the extension will open:\n").Append(self).Append("\n\n");
        sb.Append("Registered command:\n").Append(command).Append("\n\n");
        if (!string.IsNullOrEmpty(previous) && !string.Equals(previous, command, StringComparison.OrdinalIgnoreCase))
            sb.Append("Previous command (replaced):\n").Append(previous).Append("\n\n");
        if (player != null)
            sb.Append("GridPlayer found:\n").Append(player).Append("\n");
        else
            sb.Append("Warning: GridPlayer.exe was not found (looked in the default install folder, " +
                      "the uninstall entries and PATH). The protocol is registered, but links will not " +
                      "open until GridPlayer is installed in C:\\Program Files\\GridPlayer.\n");
        string warn = LocationWarning(self);
        if (warn != null)
            sb.Append("\n").Append(warn).Append("\n");
        sb.Append("\nGridPlayer shortcuts (YouTube fix: \"Start in\" = %TEMP%):\n");
        try
        {
            ShortcutReport rep = FixUserShortcutsAndListShared();
            sb.Append(rep.Notes).Append(rep.User);
        }
        catch (Exception ex)
        {
            sb.Append("  Could not check the shortcuts: ").Append(ex.Message).Append("\n");
        }
        sb.Append("\nTo undo later, run:  GridPlayerOpen.exe --uninstall");
        sb.Append("\n(Uninstall does not change GridPlayer's shortcuts.)");
        message = sb.ToString();
        return true;
    }

    static bool UninstallProtocol(out string message)
    {
        string before = ReadProtocolCommand();
        bool existed;
        using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ProtocolKey))
            existed = k != null;
        if (existed)
            Registry.CurrentUser.DeleteSubKeyTree(ProtocolKey, false);
        using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ProtocolKey))
        {
            if (k != null)
            {
                message = "Uninstall failed: HKCU\\" + ProtocolKey + " still exists.";
                return false;
            }
        }
        if (!existed)
            message = "Nothing to remove: the gridplayer: protocol was not registered for your Windows user.";
        else
            message = "Uninstall worked.\n\nThe gridplayer: protocol was removed for your Windows user." +
                      (string.IsNullOrEmpty(before) ? "" : "\n\nRemoved command:\n" + before);
        message += "\n\nGridPlayer's shortcuts were not changed. If setup set their \"Start in\" to %TEMP%, " +
                   "that stays (it does no harm). To undo it, set \"Start in\" back to the GridPlayer install folder in the shortcut's Properties.";
        return true;
    }

    static string ReadProtocolCommand()
    {
        try
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ProtocolCommandKey))
            {
                if (k == null) return null;
                return k.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
            }
        }
        catch
        {
            return null;
        }
    }

    // Only used for the setup message. Protocol launches still start the
    // hard-coded PlayerPath, exactly as before.
    static string FindGridPlayer()
    {
        if (File.Exists(PlayerPath)) return PlayerPath;
        var candidates = new List<string>();
        foreach (RegistryKey root in new[] { Registry.LocalMachine, Registry.CurrentUser })
        {
            foreach (string sub in new[] {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall" })
            {
                try
                {
                    using (RegistryKey u = root.OpenSubKey(sub))
                    {
                        if (u == null) continue;
                        foreach (string name in u.GetSubKeyNames())
                        {
                            try
                            {
                                using (RegistryKey e = u.OpenSubKey(name))
                                {
                                    if (e == null) continue;
                                    string dn = e.GetValue("DisplayName") as string;
                                    if (dn == null || dn.IndexOf("GridPlayer", StringComparison.OrdinalIgnoreCase) < 0) continue;
                                    string loc = e.GetValue("InstallLocation") as string;
                                    if (!string.IsNullOrEmpty(loc))
                                        candidates.Add(Path.Combine(loc.Trim().Trim(new[] { '"' }), "GridPlayer.exe"));
                                    string icon = e.GetValue("DisplayIcon") as string;
                                    if (!string.IsNullOrEmpty(icon))
                                    {
                                        icon = icon.Trim().Trim(new[] { '"' });
                                        int comma = icon.LastIndexOf(',');
                                        if (comma > 2) icon = icon.Substring(0, comma).Trim(new[] { '"' });
                                        if (icon.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) candidates.Add(icon);
                                    }
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }
            }
        }
        try
        {
            string pf86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
            if (!string.IsNullOrEmpty(pf86)) candidates.Add(Path.Combine(pf86, @"GridPlayer\GridPlayer.exe"));
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(local)) candidates.Add(Path.Combine(local, @"Programs\GridPlayer\GridPlayer.exe"));
        }
        catch { }
        try
        {
            foreach (string d in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                if (string.IsNullOrWhiteSpace(d)) continue;
                try { candidates.Add(Path.Combine(d.Trim().Trim(new[] { '"' }), "GridPlayer.exe")); } catch { }
            }
        }
        catch { }
        foreach (string c in candidates)
        {
            try { if (File.Exists(c)) return c; } catch { }
        }
        return null;
    }

    static string LocationWarning(string self)
    {
        try
        {
            char sep = Path.DirectorySeparatorChar;
            string dir = (Path.GetDirectoryName(self) ?? "") + sep;
            string temp = Path.GetTempPath();
            if (!temp.EndsWith(sep.ToString())) temp += sep;
            bool inTemp = dir.StartsWith(temp, StringComparison.OrdinalIgnoreCase);
            bool inDownloads = dir.IndexOf(sep + "Downloads" + sep, StringComparison.OrdinalIgnoreCase) >= 0;
            bool inZip = dir.IndexOf(".zip" + sep, StringComparison.OrdinalIgnoreCase) >= 0;
            if (inTemp || inDownloads || inZip)
                return "Note: this program is running from a Downloads or temporary folder. " +
                       "Move it to a permanent folder (for example %LOCALAPPDATA%\\GridPlayerOpen) and " +
                       "double-click it there again, otherwise links stop working once it is moved or deleted.";
        }
        catch { }
        return null;
    }

    // %TEMP%\GridPlayer, created if needed; null if it can't be created or written.
    static string WritableWorkDir()
    {
        try
        {
            string dir = Path.Combine(Path.GetTempPath(), "GridPlayer");
            Directory.CreateDirectory(dir);
            string probe = Path.Combine(dir, "wd-" + Guid.NewGuid().ToString("N") + ".tmp");
            using (File.Create(probe)) { }
            File.Delete(probe);
            return dir;
        }
        catch
        {
            return null;
        }
    }

    // ---- GridPlayer shortcuts: set "Start in" to the literal %TEMP% ----
    // yt-dlp's format check for newly uploaded YouTube videos writes a temp file
    // in GridPlayer's working folder. The GridPlayer shortcuts' "Start in" is the
    // install folder (C:\Program Files\GridPlayer), which normal users can't write
    // to. A .lnk stores "%TEMP%" as-is in its WORKING_DIR string and Windows
    // expands it when the shortcut is launched, so each user gets their own temp
    // folder.
    const string ShortcutWorkDir = "%TEMP%";

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLinkCoClass { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cch, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cch, out int piIcon);
        int SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [ComImport, Guid("0000010B-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPersistFile
    {
        void GetClassID(out Guid pClassID);
        [PreserveSig] int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [MarshalAs(UnmanagedType.Bool)] bool fRemember);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
        void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
    }

    class ShortcutPlace
    {
        public string Label;
        public string Dir;
        public bool Shared;   // all users (ProgramData / Public): needs admin to change
    }

    class ShortcutInfo
    {
        public string Path;
        public string Label;
        public bool Shared;
        public string Target;
        public string StoredWorkDir;   // as stored in the .lnk (unexpanded)
    }

    static List<ShortcutPlace> ShortcutPlaces()
    {
        var list = new List<ShortcutPlace>();
        AddPlace(list, "All-users Start menu", Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms), true);
        AddPlace(list, "Public desktop", Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory), true);
        AddPlace(list, "Your Start menu", Environment.GetFolderPath(Environment.SpecialFolder.Programs), false);
        AddPlace(list, "Your desktop", Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), false);
        try
        {
            string oneDrive = Environment.GetEnvironmentVariable("OneDrive");
            if (!string.IsNullOrEmpty(oneDrive)) AddPlace(list, "Your desktop (OneDrive)", Path.Combine(oneDrive, "Desktop"), false);
        }
        catch { }
        try
        {
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            AddPlace(list, "Taskbar pins", Path.Combine(appData, @"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"), false);
        }
        catch { }
        return list;
    }

    static void AddPlace(List<ShortcutPlace> list, string label, string dir, bool shared)
    {
        if (string.IsNullOrEmpty(dir)) return;
        try { dir = Path.GetFullPath(dir).TrimEnd(new[] { '\\' }); } catch { return; }
        foreach (ShortcutPlace p in list)
            if (string.Equals(p.Dir, dir, StringComparison.OrdinalIgnoreCase)) return;
        list.Add(new ShortcutPlace { Label = label, Dir = dir, Shared = shared });
    }

    static List<ShortcutInfo> FindGridPlayerShortcuts()
    {
        var found = new List<ShortcutInfo>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (ShortcutPlace place in ShortcutPlaces())
        {
            string[] files;
            try
            {
                if (!Directory.Exists(place.Dir)) continue;
                files = Directory.GetFiles(place.Dir, "*.lnk", SearchOption.AllDirectories);
            }
            catch { continue; }
            foreach (string f in files)
            {
                if (!seen.Add(f)) continue;
                string target = ShortcutTarget(f);
                if (target == null) continue;
                string name;
                try { name = Path.GetFileName(Environment.ExpandEnvironmentVariables(target)); } catch { continue; }
                if (!string.Equals(name, "GridPlayer.exe", StringComparison.OrdinalIgnoreCase)) continue;
                found.Add(new ShortcutInfo
                {
                    Path = f,
                    Label = place.Label,
                    Shared = place.Shared,
                    Target = target,
                    StoredWorkDir = LnkStoredWorkingDir(f)
                });
            }
        }
        return found;
    }

    static string ShortcutTarget(string lnk)
    {
        object o = null;
        try
        {
            o = new ShellLinkCoClass();
            var pf = (IPersistFile)o;
            pf.Load(lnk, 0);   // STGM_READ
            var sl = (IShellLinkW)o;
            var sb = new StringBuilder(1024);
            sl.GetPath(sb, sb.Capacity, IntPtr.Zero, 0x4);   // SLGP_RAWPATH: keep env vars
            return sb.ToString();
        }
        catch
        {
            return null;
        }
        finally
        {
            if (o != null) { try { Marshal.ReleaseComObject(o); } catch { } }
        }
    }

    // Reads the WORKING_DIR string straight from the .lnk file ([MS-SHLLINK]),
    // so environment variables are seen exactly as stored.
    static string LnkStoredWorkingDir(string lnk)
    {
        try
        {
            byte[] b = File.ReadAllBytes(lnk);
            if (b.Length < 76 || BitConverter.ToUInt32(b, 0) != 0x4C) return null;
            uint flags = BitConverter.ToUInt32(b, 20);
            bool unicode = (flags & 0x80) != 0;
            int off = 76;
            if ((flags & 0x1) != 0) off += 2 + BitConverter.ToUInt16(b, off);      // LinkTargetIDList
            if ((flags & 0x2) != 0) off += (int)BitConverter.ToUInt32(b, off);     // LinkInfo
            int[] order = { 0x4, 0x8, 0x10, 0x20, 0x40 };   // NAME, RELATIVE_PATH, WORKING_DIR, ARGUMENTS, ICON
            foreach (int bit in order)
            {
                if ((flags & bit) == 0) continue;
                int count = BitConverter.ToUInt16(b, off);
                off += 2;
                int bytes = unicode ? count * 2 : count;
                if (bit == 0x10)
                    return unicode ? Encoding.Unicode.GetString(b, off, bytes) : Encoding.Default.GetString(b, off, bytes);
                off += bytes;
            }
            return "";
        }
        catch
        {
            return null;
        }
    }

    static bool IsTempWorkDir(string stored)
    {
        if (stored == null) return false;
        string s = stored.Trim().Trim(new[] { '"' }).TrimEnd(new[] { '\\' });
        return string.Equals(s, ShortcutWorkDir, StringComparison.OrdinalIgnoreCase);
    }

    // Sets the shortcut's working directory to "%TEMP%" and reads it back from
    // the file. Returns null on success, otherwise the error.
    static string SetShortcutWorkDir(string lnk)
    {
        object o = null;
        try
        {
            o = new ShellLinkCoClass();
            var pf = (IPersistFile)o;
            pf.Load(lnk, 0x2);   // STGM_READWRITE
            var sl = (IShellLinkW)o;
            // Clear the link's icon location first: when a shortcut has no icon of
            // its own, IShellLink fills the icon location in with the target path
            // while loading, and Save would then store that as an explicit icon.
            var iconBuf = new StringBuilder(1024);
            int iconIndex;
            sl.GetIconLocation(iconBuf, iconBuf.Capacity, out iconIndex);
            bool hadIcon = LnkHasIconLocation(lnk);
            if (!hadIcon) sl.SetIconLocation("", 0);
            sl.SetWorkingDirectory(ShortcutWorkDir);
            pf.Save(lnk, true);
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
        finally
        {
            if (o != null) { try { Marshal.ReleaseComObject(o); } catch { } }
        }
        string stored = LnkStoredWorkingDir(lnk);
        if (!IsTempWorkDir(stored))
            return "the shortcut still stores \"" + (stored ?? "?") + "\" as its Start in folder";
        return null;
    }

    // True if the .lnk has a stored ICON_LOCATION string (HasIconLocation = 0x40).
    static bool LnkHasIconLocation(string lnk)
    {
        try
        {
            byte[] b = File.ReadAllBytes(lnk);
            if (b.Length < 76) return false;
            return (BitConverter.ToUInt32(b, 20) & 0x40) != 0;
        }
        catch { return false; }
    }

    static bool IsElevated()
    {
        try
        {
            using (WindowsIdentity id = WindowsIdentity.GetCurrent())
                return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch { return false; }
    }

    const string ManualShortcutFix =
        "Manual fix: right-click the GridPlayer shortcut > Properties > Shortcut tab > " +
        "set \"Start in\" to %TEMP% > OK. Do this for the Start menu and desktop shortcuts. " +
        "Then close GridPlayer and start it again from that shortcut.";

    class ShortcutReport
    {
        public readonly StringBuilder User = new StringBuilder();
        public readonly StringBuilder Shared = new StringBuilder();
        public readonly List<ShortcutInfo> SharedTodo = new List<ShortcutInfo>();
        public readonly StringBuilder Notes = new StringBuilder();
    }

    // Non-elevated setup: fixes per-user shortcuts silently, lists shared ones
    // that still need fixing (those are fixed later, elevated, after asking).
    static ShortcutReport FixUserShortcutsAndListShared()
    {
        var r = new ShortcutReport();
        List<ShortcutInfo> all = FindGridPlayerShortcuts();
        int userAlready = 0, sharedAlready = 0;
        var userTodo = new List<ShortcutInfo>();
        foreach (ShortcutInfo s in all)
        {
            if (s.Shared)
            {
                if (IsTempWorkDir(s.StoredWorkDir)) sharedAlready++;
                else r.SharedTodo.Add(s);
            }
            else
            {
                if (IsTempWorkDir(s.StoredWorkDir)) userAlready++;
                else userTodo.Add(s);
            }
        }
        if (all.Count == 0)
        {
            r.Notes.Append("  No GridPlayer shortcuts were found in the Start menus, desktops or taskbar pins.\n");
            return r;
        }
        if (userAlready > 0 || userTodo.Count > 0)
        {
            r.User.Append("  Your own GridPlayer shortcuts:\n");
            if (userAlready > 0)
                r.User.Append("    ").Append(userAlready).Append(" already start in %TEMP%.\n");
            foreach (ShortcutInfo s in userTodo)
            {
                string err = SetShortcutWorkDir(s.Path);
                if (err == null)
                    r.User.Append("    Fixed: ").Append(s.Path).Append("  (Start in: ").Append(Describe(s.StoredWorkDir)).Append(" -> %TEMP%)\n");
                else
                    r.User.Append("    Not changed: ").Append(s.Path).Append("  (").Append(err).Append(")\n");
            }
        }
        return r;
    }

    static string Describe(string stored)
    {
        return string.IsNullOrEmpty(stored) ? "empty = GridPlayer's own folder" : stored;
    }

    // Shared-shortcut section of the setup message, from the current state.
    // status = outcome of the admin question (null if nothing needed fixing).
    static string DescribeSharedShortcuts(string status)
    {
        var sb = new StringBuilder();
        int already = 0;
        var todo = new List<ShortcutInfo>();
        foreach (ShortcutInfo s in FindGridPlayerShortcuts())
        {
            if (!s.Shared) continue;
            if (IsTempWorkDir(s.StoredWorkDir)) already++;
            else todo.Add(s);
        }
        if (already == 0 && todo.Count == 0 && status == null) return "";
        sb.Append("  Shared GridPlayer shortcuts (all-users Start menu, Public desktop):\n");
        if (already > 0) sb.Append("    ").Append(already).Append(" start in %TEMP%.\n");
        foreach (ShortcutInfo s in todo)
            sb.Append("    Not changed: ").Append(s.Path).Append("  (Start in: ").Append(Describe(s.StoredWorkDir)).Append(")\n");
        if (status != null)
            foreach (string line in status.TrimEnd(new[] { '\n' }).Split('\n'))
                sb.Append("    ").Append(line).Append("\n");
        return sb.ToString();
    }

    // Elevated --fix-shortcuts: fixes only the shared shortcuts.
    static int FixSharedShortcuts(StringBuilder sb)
    {
        int failed = 0, already = 0;
        var todo = new List<ShortcutInfo>();
        foreach (ShortcutInfo s in FindGridPlayerShortcuts())
        {
            if (!s.Shared) continue;
            if (IsTempWorkDir(s.StoredWorkDir)) already++;
            else todo.Add(s);
        }
        if (already > 0) sb.Append(already).Append(" already started in %TEMP%.\n");
        if (already == 0 && todo.Count == 0) sb.Append("No shared GridPlayer shortcuts were found.\n");
        foreach (ShortcutInfo s in todo)
        {
            string err = SetShortcutWorkDir(s.Path);
            if (err == null)
                sb.Append("Fixed: ").Append(s.Path).Append("  (Start in: ").Append(Describe(s.StoredWorkDir)).Append(" -> %TEMP%)\n");
            else
            {
                failed++;
                sb.Append("Not changed: ").Append(s.Path).Append("  (").Append(err).Append(")\n");
            }
        }
        return failed;
    }

    static List<ShortcutInfo> SharedShortcutsNeedingFix()
    {
        var list = new List<ShortcutInfo>();
        foreach (ShortcutInfo s in FindGridPlayerShortcuts())
            if (s.Shared && !IsTempWorkDir(s.StoredWorkDir)) list.Add(s);
        return list;
    }

    // Asks, then relaunches this exe elevated with --fix-shortcuts (only that).
    // Returns a status line for the setup message.
    static string OfferSharedShortcutFix(List<ShortcutInfo> shared)
    {
        var q = new StringBuilder();
        q.Append("Fix GridPlayer's shared shortcuts? Windows will ask for admin.\n\n");
        q.Append("These shortcuts start GridPlayer in its install folder, which normal users can't write to. ");
        q.Append("YouTube videos uploaded in the last 2 days then fail with \"Permission denied\". ");
        q.Append("The fix sets their \"Start in\" folder to %TEMP%, which Windows expands to each user's own temp folder.\n\n");
        foreach (ShortcutInfo s in shared)
            q.Append("  ").Append(s.Path).Append("\n");
        int answer = MessageBoxYesNo(q.ToString());
        if (answer != 6)   // IDYES
            return "Not changed: you chose No.\n" + ManualShortcutFix;

        try
        {
            var psi = new ProcessStartInfo();
            psi.FileName = SelfPath();
            string report = Path.Combine(Path.GetTempPath(), "GridPlayerOpen-shortcuts-" + Guid.NewGuid().ToString("N") + ".txt");
            psi.Arguments = "--fix-shortcuts --report \"" + report + "\"";
            psi.Verb = "runas";
            psi.UseShellExecute = true;
            using (Process p = Process.Start(psi))
            {
                if (p == null) return "The elevated setup did not start.\n" + ManualShortcutFix;
                p.WaitForExit();
                string detail = ReadAndDeleteReport(report);
                if (p.ExitCode == 0)
                    return detail ?? "Fixed by the elevated setup.";
                return (detail ?? "The elevated setup could not fix all of them.") + "\n" + ManualShortcutFix;
            }
        }
        catch (System.ComponentModel.Win32Exception ex)
        {
            if (ex.NativeErrorCode == 1223)   // ERROR_CANCELLED: UAC declined
                return "Not changed: the admin prompt was cancelled.\n" + ManualShortcutFix;
            return "Not changed: " + ex.Message + ".\n" + ManualShortcutFix;
        }
        catch (Exception ex)
        {
            return "Not changed: " + ex.Message + ".\n" + ManualShortcutFix;
        }
    }

    static int MessageBoxYesNo(string text)
    {
        string log = Environment.GetEnvironmentVariable("GRIDPLAYER_SETUP_LOG");
        if (!string.IsNullOrEmpty(log))
        {
            // Testing only: GRIDPLAYER_SETUP_ANSWER=yes|no answers without a dialog.
            string a = Environment.GetEnvironmentVariable("GRIDPLAYER_SETUP_ANSWER") ?? "";
            try { File.AppendAllText(log, "[question] " + text + "\n[answer] " + a + "\n"); } catch { }
            return string.Equals(a, "yes", StringComparison.OrdinalIgnoreCase) ? 6 : 7;
        }
        try
        {
            // MB_YESNO | MB_ICONQUESTION | MB_SETFOREGROUND | MB_TOPMOST
            return MessageBoxW(IntPtr.Zero, text, SetupTitle, 0x4u | 0x20u | 0x10000u | 0x40000u);
        }
        catch { return 7; }
    }

    // Elevated helper: fixes only the shared shortcuts.
    static int RunFixSharedShortcuts()
    {
        var sb = new StringBuilder();
        bool ok;
        if (!IsElevated())
        {
            ok = false;
            sb.Append("Not running as administrator, so the shared shortcuts were not changed.\n").Append(ManualShortcutFix);
        }
        else
        {
            try
            {
                int failed = FixSharedShortcuts(sb);
                ok = failed == 0;
                if (sb.Length == 0) sb.Append("No shared GridPlayer shortcuts needed changing.\n");
            }
            catch (Exception ex)
            {
                ok = false;
                sb.Append("Could not fix the shared shortcuts: ").Append(ex.Message).Append("\n").Append(ManualShortcutFix);
            }
        }
        string text = sb.ToString();
        if (!string.IsNullOrEmpty(shortcutReportFile))
        {
            // Launched by the setup: hand the result back, no second message box.
            try { File.WriteAllText(shortcutReportFile, text, new UTF8Encoding(false)); } catch { }
            return ok ? 0 : 1;
        }
        ShowOrLog(ok, text, false);
        return ok ? 0 : 1;
    }

    static string shortcutReportFile;

    static string ReadAndDeleteReport(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            string t = File.ReadAllText(path);
            try { File.Delete(path); } catch { }
            t = t.Trim();
            return t.Length == 0 ? null : t;
        }
        catch { return null; }
    }

}
