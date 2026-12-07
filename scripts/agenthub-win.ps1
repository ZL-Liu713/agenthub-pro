param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'restart', 'status', 'logs', 'install-startup', 'uninstall-startup')]
  [string]$Action = 'status',
  [int]$Port = $(if ($env:AGENTHUB_PORT) { [int]$env:AGENTHUB_PORT } else { 4310 })
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$EntryScript = Join-Path $RepoRoot 'packages\server\dist\index.js'
$DataDir = Join-Path $env:USERPROFILE '.agenthub-pro'
$LogDir = Join-Path $DataDir 'logs'
$PidFile = Join-Path $DataDir 'server.pid'
$OutLog = Join-Path $LogDir 'server.out.log'
$ErrLog = Join-Path $LogDir 'server.err.log'
$HealthUrl = "http://127.0.0.1:$Port/api/health"
$StartupDir = [Environment]::GetFolderPath('Startup')
$StartupLauncher = Join-Path $StartupDir 'AgentHubPro.vbs'

function Get-Health {
  try {
    return Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec 2
  } catch {
    return $null
  }
}

function Find-AgentHubProcesses {
  $escaped = [Regex]::Escape($EntryScript)
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    $_.CommandLine -and ($_.CommandLine -match $escaped -or $_.CommandLine -match 'agenthub-pro[\\/]packages[\\/]server[\\/]dist[\\/]index\.js')
  }
}

function Stop-AgentHub {
  $stopped = @()
  if (Test-Path $PidFile) {
    $savedPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
    if ($savedPid -match '^\d+$') {
      $proc = Get-Process -Id ([int]$savedPid) -ErrorAction SilentlyContinue
      if ($proc) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $stopped += $proc.Id
      }
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
  }
  foreach ($p in (Find-AgentHubProcesses)) {
    if ($stopped -notcontains $p.ProcessId) {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
      $stopped += $p.ProcessId
    }
  }
  if ($stopped.Count -gt 0) {
    Write-Host "[AgentHub_Pro] Stopped PID(s): $($stopped -join ', ')"
  } else {
    Write-Host "[AgentHub_Pro] Not running."
  }
}

function Start-AgentHub {
  $existing = Get-Health
  if ($existing -and $existing.ok) {
    Write-Host "[AgentHub_Pro] Already running at http://127.0.0.1:$Port (uptime=$($existing.uptimeSec)s, mem=$($existing.memoryMb)MB)"
    return
  }

  if (-not (Test-Path $EntryScript)) {
    throw "Missing build output: $EntryScript. Please run 'npm run build' in $RepoRoot first."
  }

  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  $nodeExe = (Get-Command node.exe -ErrorAction Stop).Source

  # Use Win32_Process.Create with ShowWindow=0 so the server runs completely detached
  # from any parent shell/Job Object and survives terminal exits cleanly.
  $cmdLine = "cmd.exe /d /c `"set AGENTHUB_PORT=$Port && `"$nodeExe`" `"$EntryScript`" >>`"$OutLog`" 2>>`"$ErrLog`"`""
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmdLine
    CurrentDirectory = $RepoRoot
    ProcessStartupInformation = $startup
  }
  if ($res.ReturnValue -ne 0) {
    throw "Failed to start AgentHub_Pro via Win32_Process.Create (code=$($res.ReturnValue))"
  }

  $ready = $null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 400
    $ready = Get-Health
    if ($ready -and $ready.ok) { break }
  }

  $nodeProc = Find-AgentHubProcesses | Select-Object -First 1
  if ($nodeProc) {
    Set-Content -Path $PidFile -Value $nodeProc.ProcessId -Encoding ASCII
  }

  if ($ready -and $ready.ok) {
    $pidText = if ($nodeProc) { $nodeProc.ProcessId } else { $res.ProcessId }
    Write-Host "[AgentHub_Pro] Started (PID $pidText) -> http://127.0.0.1:$Port"
  } else {
    Write-Warning "[AgentHub_Pro] Process launched (wrapper PID $($res.ProcessId)) but health check did not respond yet. Inspect logs: $ErrLog"
  }
}

switch ($Action) {
  'start' {
    Start-AgentHub
  }
  'stop' {
    Stop-AgentHub
  }
  'restart' {
    Stop-AgentHub
    Start-Sleep -Milliseconds 500
    Start-AgentHub
  }
  'status' {
    $health = Get-Health
    $procs = @(Find-AgentHubProcesses)
    $pids = if ($procs.Count -gt 0) { ($procs | ForEach-Object { $_.ProcessId }) -join ', ' } else { 'none' }
    if ($health -and $health.ok) {
      Write-Host "[AgentHub_Pro] RUNNING | URL: http://127.0.0.1:$Port | PID: $pids | Uptime: $($health.uptimeSec)s | Memory: $($health.memoryMb) MB"
    } else {
      Write-Host "[AgentHub_Pro] STOPPED | URL: http://127.0.0.1:$Port | PID: $pids"
    }
    Write-Host "[AgentHub_Pro] Autostart: $(if (Test-Path $StartupLauncher) { "Enabled ($StartupLauncher)" } else { 'Disabled' })"
  }
  'logs' {
    if (Test-Path $OutLog) {
      Write-Host "=== stdout ($OutLog) ==="
      Get-Content $OutLog -Tail 40
    }
    if (Test-Path $ErrLog) {
      Write-Host "=== stderr ($ErrLog) ==="
      Get-Content $ErrLog -Tail 40
    }
  }
  'install-startup' {
    $scriptPath = Join-Path $ScriptDir 'agenthub-win.ps1'
    $vbs = @"
Set shell = CreateObject("WScript.Shell")
shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$scriptPath"" start", 0, False
"@
    Set-Content -Path $StartupLauncher -Value $vbs -Encoding ASCII
    Write-Host "[AgentHub_Pro] Windows Startup launcher installed: $StartupLauncher"
  }
  'uninstall-startup' {
    if (Test-Path $StartupLauncher) {
      Remove-Item $StartupLauncher -Force
      Write-Host "[AgentHub_Pro] Removed Windows Startup launcher: $StartupLauncher"
    } else {
      Write-Host "[AgentHub_Pro] Windows Startup launcher was not installed."
    }
  }
}
