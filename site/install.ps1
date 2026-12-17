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
# How it looks: in a console, a banner, a checklist that ticks itself off and
# a short end note. Output that's redirected, or NO_COLOR set: plain lines with
# the same words and no escape codes. This file stays plain ASCII (the glyphs
# are made from their code points), so PowerShell 5.1 reads it right however
# it's saved.
#
# Everything is inside a script block called on the last line, so a download
# that stops halfway runs nothing.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes Invoke-WebRequest many times slower
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  # --- How it looks ---
  # $plain: no console to draw on, or NO_COLOR. $ansi: the console takes
  # escape codes (else Write-Host's own colors).
  $plain = [Console]::IsOutputRedirected -or [bool]$env:NO_COLOR -or $env:TERM -eq 'dumb'
  $ansi = (-not $plain) -and ($Host.UI.SupportsVirtualTerminal -or $null -ne $PSStyle)
  $e = [char]27
  $reset = "$e[0m"; $dim = "$e[2m"; $bold = "$e[1m"; $clear = "`r$e[2K"
  $tick = [string][char]0x2713; $cross = [string][char]0x2717; $down = [string][char]0x2193
  $dot = [string][char]0x00B7; $dash = [string][char]0x2212
  # A sunrise, top to bottom: 24-bit color, and the nearest console color.
  $sunrise = @(
    @(125, 211, 252, 'Cyan'), @(147, 197, 253, 'Cyan'), @(165, 180, 252, 'Blue'),
    @(196, 181, 253, 'Magenta'), @(240, 171, 252, 'Magenta'), @(253, 186, 116, 'Yellow'))
  $green = @(134, 239, 172, 'Green'); $red = @(248, 113, 113, 'Red')
  function Rgb($c) { "$e[38;2;$($c[0]);$($c[1]);$($c[2])m" }

  # A checklist line: a mark in a color, then the text. -Pending: the step is
  # running; in an escape-code console it shows dim until the next line
  # replaces it.
  function Show-Line($mark, $color, $text, [switch]$Pending) {
    if ($plain) { if (-not $Pending) { Write-Host $text }; return }
    if ($ansi) {
      if ($Pending) { Write-Host "$clear  $dim$mark $text$reset" -NoNewline }
      else { Write-Host "$clear  $(Rgb $color)$mark$reset $text" }
      return
    }
    if ($Pending) { return }
    Write-Host '  ' -NoNewline
    Write-Host $mark -ForegroundColor $color[3] -NoNewline
    Write-Host " $text"
  }
  function Step($text) { Show-Line $dot $sunrise[0] $text -Pending }
  function Ok($text) { Show-Line $tick $green $text }
  function Dim($text) {
    if ($ansi) { Write-Host "  $dim$text$reset" } else { Write-Host "  $text" -ForegroundColor DarkGray }
  }
  function Get-Size($bytes) {
    if ($bytes -ge 1MB) { '{0:N1} MB' -f ($bytes / 1MB) } else { '{0} KB' -f [math]::Ceiling($bytes / 1KB) }
  }
  function Get-Secs($watch) {
    $s = [int][math]::Floor($watch.Elapsed.TotalSeconds)
    if ($s -ge 1) { "${s}s" } else { '<1s' }
  }

  function Show-Banner {
    if ($plain) { Write-Host 'Morse installer'; return }
    $width = 80
    try { $width = [Console]::WindowWidth } catch { }
    if ($width -ge 48) {
      # "MORSE" in the ANSI Shadow figlet font, written here in ASCII: # is the
      # full block, 7 r L J the corners, = and | the double lines.
      $art = @(
        '###7   ###7 ######7 ######7 #######7#######7',
        '####7 ####|##r===##7##r==##7##r====J##r====J',
        '##r####r##|##|   ##|######rJ#######7#####7  ',
        '##|L##rJ##|##|   ##|##r==##7L====##|##r==J  ',
        '##| L=J ##|L######rJ##|  ##|#######|#######7',
        'L=J     L=J L=====J L=J  L=JL======JL======J'
      ) | ForEach-Object {
        $_.Replace('#', [string][char]0x2588).Replace('7', [string][char]0x2557).Replace('r', [string][char]0x2554).Replace('L', [string][char]0x255A).Replace('J', [string][char]0x255D).Replace('=', [string][char]0x2550).Replace('|', [string][char]0x2551)
      }
      $colors = 0..5
    } else {
      # A narrow console: figlet's standard font.
      $art = @(
        ' __  __  ___  ____  ____  _____ ',
        '|  \/  |/ _ \|  _ \/ ___|| ____|',
        '| |\/| | | | | |_) \___ \|  _|  ',
        '| |  | | |_| |  _ < ___) | |___ ',
        '|_|  |_|\___/|_| \_\____/|_____|'
      )
      $colors = 0, 1, 2, 4, 5
    }
    Write-Host ''
    for ($i = 0; $i -lt $art.Count; $i++) {
      $c = $sunrise[$colors[$i]]
      if ($ansi) { Write-Host "  $(Rgb $c)$($art[$i])$reset" } else { Write-Host "  $($art[$i])" -ForegroundColor $c[3] }
    }
    Write-Host ''
    # MORSE in Morse code.
    Dim "$dash$dash $dash$dash$dash $dot$dash$dot $dot$dot$dot $dot"
    Dim 'Change any app on your computer by asking.'
    Write-Host ''
  }

  $repo = 'sam-siavoshian/Morse'
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("morse-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  $encoding = $null
  $clock = [Diagnostics.Stopwatch]::StartNew()

  try {
    if (-not $plain) {
      # The banner and the marks are UTF-8; put the console back in finally.
      try { $encoding = [Console]::OutputEncoding; [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { $encoding = $null }
    }
    Show-Banner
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
      Step "Looking for Morse $($tag.Substring(1)) for Windows"
      $sums = Get-Sums $tag
      if (-not $sums) { throw "Morse $($tag.Substring(1)) has no download for Windows." }
    } else {
      Step 'Finding the newest Morse for Windows'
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

    Ok "Found Morse $version for Windows"

    if ($plain) { Write-Host "Downloading Morse $version ($name)..." }
    elseif ($ansi) { Write-Host "  $(Rgb $sunrise[0])$down$reset Downloading Morse $version $dim($name)$reset" }
    else { Write-Host '  ' -NoNewline; Write-Host $down -ForegroundColor Cyan -NoNewline; Write-Host " Downloading Morse $version ($name)" }
    $file = Join-Path $tmp $name
    $watch = [Diagnostics.Stopwatch]::StartNew()
    # PowerShell 7 draws its own progress bar here. 5.1's is slow enough to
    # make the download many times slower, so it stays off there.
    if (-not $plain -and $PSVersionTable.PSVersion.Major -ge 7) { $ProgressPreference = 'Continue' }
    try { Invoke-WebRequest -UseBasicParsing -Uri "$release/$name" -OutFile $file }
    catch {
      $code = Get-Status $_
      if ($code -eq 0) { throw "Couldn't download Morse. Check your connection and run this again." }
      throw "GitHub answered $code for $name. Run this again in a minute."
    }
    finally { $ProgressPreference = 'SilentlyContinue' }
    Ok "Downloaded $(Get-Size (Get-Item -LiteralPath $file).Length) in $(Get-Secs $watch)"

    $want = $null
    foreach ($line in ($sums -split "`n")) {
      $parts = $line.Trim() -split '\s+\*?', 2
      if ($parts.Count -eq 2 -and $parts[1] -eq $name) { $want = $parts[0].ToLower() }
    }
    Step 'Checking against SHA256SUMS'
    if (-not $want) { throw "The release lists no checksum for $name." }
    $got = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLower()
    if ($got -ne $want) { throw "The download doesn't match its checksum. Nothing was installed. Run this again." }
    Ok 'Checked against SHA256SUMS'

    Step 'Installing Morse for this user'
    # /S: no questions. --force-run: open Morse when it's done.
    # WaitForExit, not -Wait: -Wait also waits for the Morse it opens, until you quit it.
    $p = Start-Process -FilePath $file -ArgumentList '/S', '--force-run' -PassThru
    $null = $p.Handle # keep the handle, or ExitCode is empty afterwards
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { throw "The installer stopped (code $($p.ExitCode)). Close Morse if it's open and run this again." }
    Ok 'Installed Morse in your Start menu'
    Ok 'Opening Morse'

    $hint = 'Press Ctrl+Shift+Space in any app to open Morse.'
    if ($plain) {
      Write-Host "Morse $version is ready."
      Write-Host $hint
      Write-Host 'Done. Morse is in your Start menu and updates itself from here.'
    } else {
      Write-Host ''
      if ($ansi) { Write-Host "  $bold$(Rgb $sunrise[0])Morse $version is ready.$reset ${dim}Done in $(Get-Secs $clock).$reset" }
      else { Write-Host "  Morse $version is ready." -ForegroundColor Cyan -NoNewline; Write-Host " Done in $(Get-Secs $clock)." -ForegroundColor DarkGray }
      Dim $hint
      Dim 'Morse updates itself from here.'
      Write-Host ''
    }
  } catch {
    $message = $_.Exception.Message
    if ($plain) { Write-Host "Morse install: $message" }
    else { Show-Line $cross $red $message }
  } finally {
    Remove-Item -Recurse -Force -Path $tmp -ErrorAction SilentlyContinue
    if ($encoding) { try { [Console]::OutputEncoding = $encoding } catch { } }
  }
}
