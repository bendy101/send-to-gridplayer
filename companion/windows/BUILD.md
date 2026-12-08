# Building GridPlayerOpen.exe

`GridPlayerOpen.exe` is a small .NET Framework app (no extra dependencies). From this folder:

```text
C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe /nologo /target:winexe /out:GridPlayerOpen.exe GridPlayerOpen.cs
```

A pre-built exe is attached to each [GitHub release](https://github.com/bendy101/send-to-gridplayer/releases/latest). Put it in a permanent folder and double-click it to register the `gridplayer:` protocol (`GridPlayerOpen.exe --uninstall` removes it).
