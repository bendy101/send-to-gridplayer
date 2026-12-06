# Registers the "gridplayer:" URL protocol for the current user (no admin needed).
# Prefers GridPlayerOpen.exe (silent GUI launcher) so Chrome's dialog names
# GridPlayerOpen, not PowerShell. Falls back to gridplayer-url.vbs + wscript.
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $dir 'GridPlayerOpen.exe'
$vbs = Join-Path $dir 'gridplayer-url.vbs'

if (Test-Path -LiteralPath $exe) {
    $cmd = '"' + $exe + '" "%1"'
    $what = $exe
} elseif (Test-Path -LiteralPath $vbs) {
    $cmd = 'wscript.exe //B //Nologo "' + $vbs + '" "%1"'
    $what = $vbs
} else {
    Write-Error "Neither GridPlayerOpen.exe nor gridplayer-url.vbs found in $dir"
    exit 1
}

New-Item -Path 'HKCU:\Software\Classes\gridplayer' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\Classes\gridplayer' -Name '(default)' -Value 'URL:GridPlayer Protocol'
Set-ItemProperty -Path 'HKCU:\Software\Classes\gridplayer' -Name 'URL Protocol' -Value ''
New-Item -Path 'HKCU:\Software\Classes\gridplayer\shell\open\command' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\Classes\gridplayer\shell\open\command' -Name '(default)' -Value $cmd
Write-Host "Registered gridplayer: protocol -> $what"
Write-Host "Command: $cmd"
