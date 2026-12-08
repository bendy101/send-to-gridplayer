param([string]$arg)
# Receives "gridplayer:<percent-encoded-url>", strips the scheme, decodes, launches GridPlayer.
$raw = $arg -replace '^gridplayer:', ''
$url = [System.Uri]::UnescapeDataString($raw)
if ($url) {
  # Start GridPlayer in a writable folder (%TEMP%\GridPlayer): launched by the
  # protocol handler the working folder is C:\Windows\System32, which normal
  # users can't write to, and yt-dlp's format check then fails there.
  $workDir = Join-Path $env:TEMP 'GridPlayer'
  try {
    New-Item -ItemType Directory -Force -Path $workDir -ErrorAction Stop | Out-Null
    Start-Process -FilePath 'C:\Program Files\GridPlayer\GridPlayer.exe' -ArgumentList $url -WorkingDirectory $workDir
  } catch {
    Start-Process -FilePath 'C:\Program Files\GridPlayer\GridPlayer.exe' -ArgumentList $url
  }
}
