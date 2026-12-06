param([string]$arg)
# Receives "gridplayer:<percent-encoded-url>", strips the scheme, decodes, launches GridPlayer.
$raw = $arg -replace '^gridplayer:', ''
$url = [System.Uri]::UnescapeDataString($raw)
if ($url) {
  Start-Process -FilePath 'C:\Program Files\GridPlayer\GridPlayer.exe' -ArgumentList $url
}
