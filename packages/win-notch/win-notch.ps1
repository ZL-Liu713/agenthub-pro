param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'restart', 'status', 'build', 'install-startup', 'uninstall-startup')]
  [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'

$PkgDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BuildScript = Join-Path $PkgDir 'build.ps1'
$ExePath = Join-Path $PkgDir 'dist\AgentHubNotch.exe'
$StartupDir = [Environment]::GetFolderPath('Startup')
$StartupVbs = Join-Path $StartupDir 'AgentHubNotch.vbs'

function Get-NotchProcesses {
  Get-Process -Name 'AgentHubNotch' -ErrorAction SilentlyContinue
}

function Stop-Notch {
  $procs = @(Get-NotchProcesses)
  if ($procs.Count -gt 0) {
    foreach ($p in $procs) {
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    Write-Host "[win-notch] Stopped PID(s): $(($procs | ForEach-Object { $_.Id }) -join ', ')"
  } else {
    Write-Host "[win-notch] Not running."
  }
}

function Start-Notch {
  $existing = @(Get-NotchProcesses)
  if ($existing.Count -gt 0) {
    Write-Host "[win-notch] Already running (PID $($existing[0].Id))."
    return
  }
  if (-not (Test-Path $ExePath)) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $BuildScript
  }
  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = "`"$ExePath`""
    CurrentDirectory = $PkgDir
  }
  if ($res.ReturnValue -ne 0) {
    throw "Failed to launch AgentHubNotch.exe (code=$($res.ReturnValue))"
  }
  Start-Sleep -Milliseconds 800
  $live = @(Get-NotchProcesses)
  if ($live.Count -gt 0) {
    Write-Host "[win-notch] Running on desktop (PID $($live[0].Id), Mem $([Math]::Round($live[0].WorkingSet64 / 1MB, 1)) MB)"
  } else {
    Write-Warning "[win-notch] Launched PID $($res.ProcessId) but process not found; check ~/.agenthub-pro/logs/win-notch.err.log"
  }
}

switch ($Action) {
  'build' {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $BuildScript
  }
  'start' {
    Start-Notch
  }
  'stop' {
    Stop-Notch
  }
  'restart' {
    Stop-Notch
    Start-Sleep -Milliseconds 400
    Start-Notch
  }
  'status' {
    $live = @(Get-NotchProcesses)
    if ($live.Count -gt 0) {
      Write-Host "[win-notch] RUNNING | PID: $($live[0].Id) | Memory: $([Math]::Round($live[0].WorkingSet64 / 1MB, 1)) MB | Exe: $ExePath"
    } else {
      Write-Host "[win-notch] STOPPED | Exe: $ExePath"
    }
    Write-Host "[win-notch] Autostart: $(if (Test-Path $StartupVbs) { "Enabled ($StartupVbs)" } else { 'Disabled' })"
  }
  'install-startup' {
    if (-not (Test-Path $ExePath)) {
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $BuildScript
    }
    $vbs = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$ExePath""", 0, False
"@
    Set-Content -Path $StartupVbs -Value $vbs -Encoding ASCII
    Write-Host "[win-notch] Windows Startup launcher installed: $StartupVbs"
  }
  'uninstall-startup' {
    if (Test-Path $StartupVbs) {
      Remove-Item $StartupVbs -Force
      Write-Host "[win-notch] Removed Windows Startup launcher: $StartupVbs"
    } else {
      Write-Host "[win-notch] Windows Startup launcher was not installed."
    }
  }
}
