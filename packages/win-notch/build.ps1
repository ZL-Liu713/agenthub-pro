$ErrorActionPreference = 'Stop'

$PkgDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcDir = Join-Path $PkgDir 'src'
$DistDir = Join-Path $PkgDir 'dist'
$OutExe = Join-Path $DistDir 'AgentHubNotch.exe'

$FxDir = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
$Csc = Join-Path $FxDir 'csc.exe'
$WpfDir = Join-Path $FxDir 'WPF'

if (-not (Test-Path $Csc)) {
  throw "csc.exe not found at $Csc"
}

New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

$sources = @(
  (Join-Path $SrcDir 'Models.cs'),
  (Join-Path $SrcDir 'HubClient.cs'),
  (Join-Path $SrcDir 'NotchWindow.cs'),
  (Join-Path $SrcDir 'Program.cs')
)

$refs = @(
  (Join-Path $WpfDir 'PresentationCore.dll'),
  (Join-Path $WpfDir 'PresentationFramework.dll'),
  (Join-Path $WpfDir 'WindowsBase.dll'),
  (Join-Path $FxDir 'System.Xaml.dll'),
  (Join-Path $FxDir 'System.Net.Http.dll'),
  (Join-Path $FxDir 'System.Web.Extensions.dll'),
  (Join-Path $FxDir 'System.Windows.Forms.dll'),
  (Join-Path $FxDir 'System.Drawing.dll')
)

$argsList = @(
  '/nologo',
  '/target:winexe',
  '/platform:x64',
  '/optimize+',
  '/utf8output',
  "/out:$OutExe"
)
foreach ($r in $refs) {
  $argsList += "/reference:$r"
}
$argsList += $sources

Write-Host "[win-notch] Compiling $OutExe ..."
& $Csc @argsList
if ($LASTEXITCODE -ne 0) {
  throw "Compilation failed with exit code $LASTEXITCODE"
}

$item = Get-Item $OutExe
Write-Host "[win-notch] Built successfully: $($item.FullName) ($([Math]::Round($item.Length / 1KB, 1)) KB)"
