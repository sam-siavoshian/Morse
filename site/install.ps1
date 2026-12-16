# Install Morse on Windows. In PowerShell:
#
#   irm https://trymorse.xyz/install.ps1 | iex
#
# What it does, in order:
#   1. finds the newest Morse release on GitHub that has the Windows installer
#      (Morse-2.0.6-win-x64.exe; ARM computers run it too): the latest
#      release, or, while its files are still being built, the newest one
#      before it that has them. Morse 2 and later only.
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
    # The HTTP status of a failed request; 0 when GitHub couldn't be reached.
    function Get-Status($err) {
      $r = $err.Exception.Response
      if ($r) { [int]$r.StatusCode } else { 0 }
    }
    # A version we install: v2.0.0 or later (v0.x and v1.x are the old Morse).
    function Test-Version($t) { "$t" -match '^v([2-9]|[1-9]\d+)\.\d+\.\d+$' }
    function Get-Name($t) { "Morse-$($t.Substring(1))-win-x64.exe" }
    # Release $t's SHA256SUMS when it lists the installer, else $null.
    function Get-Sums($t) {
      try { $text = (Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/releases/download/$t/SHA256SUMS").Content }
      catch {
        if ((Get-Status $_) -eq 0) { throw "Couldn't reach GitHub to find Morse. Check your connection and run this again." }
        return $null
      }
      if ($text -is [byte[]]) { $text = [Text.Encoding]::UTF8.GetString($text) }
      $n = Get-Name $t
      foreach ($line in ($text -split "`n")) {
        $parts = $line.Trim() -split '\s+\*?', 2
        if ($parts.Count -eq 2 -and $parts[1] -eq $n) { return $text }
      }
      return $null
    }

    $sums = $null
    if ($env:MORSE_VERSION) {
      $tag = 'v' + ($env:MORSE_VERSION -replace '^v', '')
      # The tag goes into a URL: only a plain version.
      if (-not (Test-Version $tag)) { throw "'$($env:MORSE_VERSION)' isn't a Morse version (like 2.0.6)." }
      $sums = Get-Sums $tag
      if (-not $sums) { throw "Morse $($tag.Substring(1)) has no download for Windows." }
    } else {
      $tag = $null
      try { $tag = (Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$repo/releases/latest").tag_name }
      catch { if ((Get-Status $_) -eq 0) { throw "Couldn't reach GitHub to find the newest Morse. Check your connection and run this again." } }
      if (Test-Version $tag) { $sums = Get-Sums $tag }
      if (-not $sums) {
        # The latest release's files may still be building: take the newest
        # release that has them.
        try { $list = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$repo/releases?per_page=30" }
        catch {
          $code = Get-Status $_
          if ($code -eq 0) { throw "Couldn't reach GitHub to find Morse. Check your connection and run this again." }
          throw "GitHub didn't list Morse's releases (it answered $code). Run this again in a minute."
        }
        foreach ($rel in $list) {
          if ($rel.draft -or $rel.prerelease -or -not (Test-Version $rel.tag_name)) { continue }
          $names = @($rel.assets | ForEach-Object { $_.name })
          if (($names -notcontains 'SHA256SUMS') -or ($names -notcontains (Get-Name $rel.tag_name))) { continue }
          $sums = Get-Sums $rel.tag_name
          if ($sums) { $tag = $rel.tag_name; break }
        }
        if (-not $sums) { throw 'No Morse release has a download for Windows yet. Try again in a little while.' }
      }
    }
    $version = $tag.Substring(1)
    $release = "https://github.com/$repo/releases/download/$tag"
    $name = Get-Name $tag

    Write-Host "Downloading Morse $version ($name)..."
    $file = Join-Path $tmp $name
    try { Invoke-WebRequest -UseBasicParsing -Uri "$release/$name" -OutFile $file }
    catch {
      $code = Get-Status $_
      if ($code -eq 0) { throw "Couldn't download Morse. Check your connection and run this again." }
      throw "GitHub answered $code for $name. Run this again in a minute."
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
