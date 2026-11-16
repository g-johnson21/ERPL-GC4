<#
.SYNOPSIS
  Copy the cRIO controller to a cRIO over SSH and install it to start at boot,
  or roll back to the previous copy.

.DESCRIPTION
  Runs on a club Windows laptop (Windows PowerShell 5.1 or newer, with the
  OpenSSH client that ships with Windows 10/11: ssh.exe and scp.exe).

    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action install
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action rollback
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action status
    .\Deploy-Crio.ps1 -CrioHost 192.168.1.20 -Action uninstall
    .\Deploy-Crio.ps1 -Action install -DryRun        # print what would run, run nothing

  install   copies crio\controller to <CRIO_BASE>\releases\<stamp>\controller on
            the cRIO, makes it "current" (the old one becomes "previous"), writes a
            launcher and a boot script, and restarts the service. The service runs
                python -m controller --io daqmx --state-dir ... --log-dir ...
  rollback  swaps "current" and "previous" and restarts.

  EVERY assumption about NI Linux RT (service manager, Python path, install
  location, account) is UNVERIFIED: nobody has run this against a real cRIO.
  They all live in crio-deploy.conf, next to this script; change them there.
  See README.md.

.PARAMETER Action
  install | rollback | status | uninstall
.PARAMETER CrioHost
  Address of the cRIO (overrides CRIO_HOST in crio-deploy.conf).
.PARAMETER User
  SSH account (overrides CRIO_USER).
.PARAMETER HardwareFile
  A hardware file with a `crio` section (config\hardware-crio.json) to leave on
  the cRIO as the wiring used until GC sends a bundle. Optional; install only.
.PARAMETER Token
  A shared secret GC must present (written to <CRIO_BASE>\token, mode 600, and
  passed as --token). Optional; install only. GC reads it from --crio-token or
  GC_CRIO_TOKEN.
.PARAMETER Config
  Path to the settings file (default: crio-deploy.conf beside this script).
.PARAMETER DryRun
  Print the commands instead of running them.
#>
[CmdletBinding()]
param(
  [ValidateSet('install', 'rollback', 'status', 'uninstall')]
  [string]$Action = 'status',
  [string]$CrioHost,
  [string]$User,
  [string]$HardwareFile,
  [string]$Token,
  [string]$Config,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Config) { $Config = Join-Path $here 'crio-deploy.conf' }

# ---------------------------------------------------------------- settings ----
function Read-Settings([string]$path) {
  if (-not (Test-Path $path)) { throw "settings file not found: $path" }
  $s = @{}
  foreach ($line in Get-Content $path) {
    $t = $line.Trim()
    if ($t -eq '' -or $t.StartsWith('#')) { continue }
    $i = $t.IndexOf('=')
    if ($i -lt 1) { throw "bad line in ${path}: $line" }
    $s[$t.Substring(0, $i).Trim()] = $t.Substring($i + 1).Trim()
  }
  return $s
}

$S = Read-Settings $Config
if ($CrioHost) { $S['CRIO_HOST'] = $CrioHost }
if ($User) { $S['CRIO_USER'] = $User }
if (-not $S['CRIO_HOST']) { throw 'no cRIO address: pass -CrioHost or set CRIO_HOST in crio-deploy.conf' }

# Settings travel on a shell command line: only boring characters are allowed in them.
foreach ($k in $S.Keys) {
  if ($S[$k] -notmatch '^[A-Za-z0-9_./:@-]*$') { throw "setting $k has characters this script will not put on a command line: '$($S[$k])'" }
}

$target = '{0}@{1}' -f $S['CRIO_USER'], $S['CRIO_HOST']
$envNames = 'CRIO_BASE', 'CRIO_PYTHON', 'CRIO_SERVICE', 'CRIO_INIT_DIR', 'CRIO_PIDFILE', 'CRIO_LISTEN_HOST',
  'CRIO_LISTEN_PORT', 'CRIO_NODE', 'CRIO_STAND_NAME', 'CRIO_SCAN_HZ', 'CRIO_KEEP_RELEASES'
$envPrefix = (($envNames | Where-Object { $S.ContainsKey($_) } | ForEach-Object { "$_=$($S[$_])" }) -join ' ')

# BatchMode: never hang on a password prompt in a script; use an SSH key.
$sshOpts = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10')

function Invoke-Native([string]$exe, [string[]]$arguments, [string]$stdin) {
  $shown = "$exe $($arguments -join ' ')"
  if ($DryRun) {
    Write-Host "[dry-run] $shown$(if ($stdin) { '   (script on stdin)' })"
    return
  }
  Write-Host "> $shown"
  if ($stdin) { $stdin | & $exe @arguments } else { & $exe @arguments }
  if ($LASTEXITCODE -ne 0) { throw "$exe failed with exit code $LASTEXITCODE" }
}

# The remote script, with CR stripped: a CRLF checkout must not reach /bin/sh.
$remoteScript = (Get-Content -Raw (Join-Path $here 'remote-install.sh')) -replace "`r", ''

function Invoke-Remote([string]$remoteArgs) {
  Invoke-Native 'ssh' ($sshOpts + @($target, "$envPrefix sh -s -- $remoteArgs")) $remoteScript
}

# ------------------------------------------------------------------ actions ----
switch ($Action) {
  'status'    { Invoke-Remote 'status' }
  'uninstall' { Invoke-Remote 'uninstall' }
  'rollback'  { Invoke-Remote 'rollback' }
  'install' {
    $repo = Split-Path -Parent (Split-Path -Parent $here)            # crio\deploy -> crio -> repo
    $controller = Join-Path $repo 'crio\controller'
    if (-not (Test-Path (Join-Path $controller '__main__.py'))) { throw "no controller at $controller" }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $rev = ''
    try { $rev = (& git -C $repo rev-parse --short HEAD 2>$null) } catch { }
    $release = if ($rev) { "$stamp-$rev" } else { $stamp }

    # Stage a clean copy: no bytecode caches, no tests.
    $stage = Join-Path ([IO.Path]::GetTempPath()) "gc4-crio-$release"
    New-Item -ItemType Directory -Path $stage | Out-Null
    try {
      Copy-Item -Recurse $controller (Join-Path $stage 'controller')
      Get-ChildItem -Path $stage -Recurse -Directory -Filter '__pycache__' | Remove-Item -Recurse -Force
      Set-Content -Path (Join-Path $stage 'controller\RELEASE') -Value $release -Encoding ascii
      Write-Host "Installing release $release to $target ($($S['CRIO_BASE']))"

      $incoming = "$($S['CRIO_BASE'])/incoming/$release"
      Invoke-Native 'ssh' ($sshOpts + @($target, "mkdir -p $incoming && rm -rf $incoming/controller"))
      Invoke-Native 'scp' ($sshOpts + @('-r', (Join-Path $stage 'controller'), "${target}:$incoming/"))

      if ($HardwareFile) {
        if (-not (Test-Path $HardwareFile)) { throw "wiring file not found: $HardwareFile" }
        Invoke-Native 'scp' ($sshOpts + @($HardwareFile, "${target}:$($S['CRIO_BASE'])/hardware.json"))
      }
      if ($Token) {
        if ($Token -notmatch '^[A-Za-z0-9_.-]+$') { throw 'the token may contain only letters, digits and . _ -' }
        Invoke-Native 'ssh' ($sshOpts + @($target, "umask 077 && printf %s '$Token' > $($S['CRIO_BASE'])/token"))
      }
      Invoke-Remote "install $release"
    }
    finally {
      Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    }
  }
}
