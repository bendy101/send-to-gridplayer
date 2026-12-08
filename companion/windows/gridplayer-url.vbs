' Fallback launcher if GridPlayerOpen.exe is not available.
' Receives "gridplayer:<percent-encoded-url>", strips the scheme, decodes, launches GridPlayer.
Option Explicit

Const PlayerPath = "C:\Program Files\GridPlayer\GridPlayer.exe"

If WScript.Arguments.Count < 1 Then WScript.Quit 1

Dim raw, url, sh, cmd
raw = WScript.Arguments(0)
If LCase(Left(raw, 11)) = "gridplayer:" Then
  raw = Mid(raw, 12)
End If

url = UriUnescape(raw)
If Len(url) = 0 Then WScript.Quit 1

Set sh = CreateObject("WScript.Shell")
' Start GridPlayer in a writable folder (%TEMP%\GridPlayer). Launched by the
' protocol handler, the working folder is C:\Windows\System32, which normal
' users can't write to, and yt-dlp's format check then fails there.
On Error Resume Next
Dim fso, workDir
Set fso = CreateObject("Scripting.FileSystemObject")
workDir = fso.BuildPath(sh.ExpandEnvironmentStrings("%TEMP%"), "GridPlayer")
If Not fso.FolderExists(workDir) Then fso.CreateFolder workDir
If fso.FolderExists(workDir) Then sh.CurrentDirectory = workDir
On Error GoTo 0
cmd = """" & PlayerPath & """ """ & Replace(url, """", "\""") & """"
sh.Run cmd, 0, False

Function UriUnescape(ByVal s)
  ' Percent-decode as UTF-8, matching Uri.UnescapeDataString (does not treat + as space).
  Dim i, ch, hex, bytes(), n, j, stream, arr
  ReDim bytes(Len(s))
  n = 0
  i = 1
  Do While i <= Len(s)
    ch = Mid(s, i, 1)
    If ch = "%" And i + 2 <= Len(s) Then
      hex = Mid(s, i + 1, 2)
      If IsHex(hex) Then
        n = n + 1
        bytes(n) = CByte(CInt("&H" & hex))
        i = i + 3
      Else
        n = n + 1
        bytes(n) = Asc(ch)
        i = i + 1
      End If
    Else
      n = n + 1
      bytes(n) = Asc(ch)
      i = i + 1
    End If
  Loop

  If n = 0 Then
    UriUnescape = ""
    Exit Function
  End If

  ReDim arr(n - 1)
  For j = 1 To n
    arr(j - 1) = bytes(j)
  Next

  On Error Resume Next
  Set stream = CreateObject("ADODB.Stream")
  If Err.Number <> 0 Then
    ' Fallback: Latin-1-ish
    Dim k, out
    out = ""
    For k = 1 To n
      out = out & Chr(bytes(k))
    Next
    UriUnescape = out
    Exit Function
  End If
  On Error GoTo 0

  stream.Type = 1 ' adTypeBinary
  stream.Open
  stream.Write ByteArrayFromList(arr)
  stream.Position = 0
  stream.Type = 2 ' adTypeText
  stream.Charset = "utf-8"
  UriUnescape = stream.ReadText
  stream.Close
End Function

Function IsHex(s)
  Dim i, c
  If Len(s) <> 2 Then
    IsHex = False
    Exit Function
  End If
  For i = 1 To 2
    c = Mid(s, i, 1)
    If InStr(1, "0123456789ABCDEFabcdef", c, vbBinaryCompare) = 0 Then
      IsHex = False
      Exit Function
    End If
  Next
  IsHex = True
End Function

Function ByteArrayFromList(arr)
  ' Build a real byte array variant for ADODB.Stream.Write via a temporary stream / typelib.
  Dim i, hexStr, xml, node
  hexStr = ""
  For i = 0 To UBound(arr)
    hexStr = hexStr & Right("0" & Hex(arr(i)), 2)
  Next
  Set xml = CreateObject("MSXML2.DOMDocument.6.0")
  Set node = xml.CreateElement("tmp")
  node.DataType = "bin.hex"
  node.Text = hexStr
  ByteArrayFromList = node.NodeTypedValue
End Function
