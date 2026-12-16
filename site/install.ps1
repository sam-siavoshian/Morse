# Install Morse on Windows. In PowerShell:
#
#   irm https://getmorse.vercel.app/install.ps1 | iex
#
# What it does, in order:
#   1. finds the newest Morse release on GitHub, and its Windows installer
#      (Morse-2.0.6-win-x64.exe; ARM computers run it too)
#   2. downloads it and checks it against the release's SHA256SUMS
#   3. runs it silently: Morse installs for this user only (no admin prompt)
#      and opens
#
# A file PowerShell downloads isn't marked as coming from the internet, so
# SmartScreen doesn't stop the installer. Morse then updates itself from the
# newest release (app/updater.js).
#
# To install a given version, not the newest: $env:MORSE_VERSION = '2.0.6' first.
#
# Everything is inside a script block called on the last line, so a download
# that stops halfway runs nothing.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes Invoke-WebRequest many times slower
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repo = 'sam-siavoshian/Morse'
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("morse-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null

  try {
    if ($env:MORSE_VERSION) { $tag = 'v' + ($env:MORSE_VERSION -replace '^v', '') }
    else {
      try { $tag = (Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$repo/releases/latest").tag_name }
      catch { throw "Couldn't reach GitHub to find the newest Morse. Check your connection and run this again." }
    }
    # The tag goes into a URL: only a plain version.
    if ($tag -notmatch '^v\d+\.\d+\.\d+$') { throw "No Morse release found (got '$tag')." }
    $version = $tag.Substring(1)
    $release = "https://github.com/$repo/releases/download/$tag"
    $name = "Morse-$version-win-x64.exe"

    Write-Host "Downloading Morse $version ($name)..."
    try {
      $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$release/SHA256SUMS").Content
      if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
      $file = Join-Path $tmp $name
      Invoke-WebRequest -UseBasicParsing -Uri "$release/$name" -OutFile $file
    } catch {
      throw "Couldn't download Morse. Check your connection and run this again."
    }

    $want = $null
    foreach ($line in ($sums -split "`n")) {
      $parts = $line.Trim() -split '\s+\*?', 2
      if ($parts.Count -eq 2 -and $parts[1] -eq $name) { $want = $parts[0].ToLower() }
    }
    if (-not $want) { throw "The release lists no checksum for $name." }
    $got = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLower()
    if ($got -ne $want) { throw "The download doesn't match its checksum. Nothing was installed. Run this again." }

    Write-Host 'Installing...'
    # /S: no questions. --force-run: open Morse when it's done.
    # WaitForExit, not -Wait: -Wait also waits for the Morse it opens, until you quit it.
    $p = Start-Process -FilePath $file -ArgumentList '/S', '--force-run' -PassThru
    $null = $p.Handle # keep the handle, or ExitCode is empty afterwards
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { throw "The installer stopped (code $($p.ExitCode)). Close Morse if it's open and run this again." }
    Write-Host 'Done. Morse is in your Start menu and updates itself from here.'
  } catch {
    Write-Host "Morse install: $($_.Exception.Message)" -ForegroundColor Red
  } finally {
    Remove-Item -Recurse -Force -Path $tmp -ErrorAction SilentlyContinue
  }
}
