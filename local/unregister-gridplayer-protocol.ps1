# Removes the current-user "gridplayer:" protocol registration.
Remove-Item -Path 'HKCU:\Software\Classes\gridplayer' -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Removed gridplayer: protocol."
