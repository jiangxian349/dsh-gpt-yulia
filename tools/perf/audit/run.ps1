param([ValidateSet('rust','js')][string]$Engine='rust',[switch]$History,[switch]$Strict)
$ErrorActionPreference='Stop'
$repo=Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')
Push-Location -LiteralPath $repo
try {
  $auditData=Join-Path $repo 'dist/perf-rust/audit'
  $env:NODE_OPTIONS=''
  $env:USERPROFILE=$env:HOME=Join-Path $auditData 'home'
  $env:TEMP=$env:TMP=$env:TMPDIR=Join-Path $auditData 'tmp'
  $env:LOCALAPPDATA=Join-Path $auditData 'home/AppData/Local'
  $env:APPDATA=Join-Path $auditData 'home/AppData/Roaming'
  $null=New-Item -ItemType Directory -Force -Path $env:LOCALAPPDATA,$env:APPDATA,$env:TEMP,"$env:USERPROFILE/.dsh"
  $env:HTTP_PROXY=$env:HTTPS_PROXY=$env:ALL_PROXY=''
  $env:DSH_YULIA_ENGINE=$Engine
  if ($History) {
    if ($Engine -ne 'rust') { throw 'Use -History with -Engine rust to compare both engines' }
    node --max-old-space-size=256 (Join-Path $PSScriptRoot 'history.mjs')
  } else {
    $flags=if($Strict){'--strict'}else{'--report'}
    node --max-old-space-size=256 (Join-Path $PSScriptRoot 'check.mjs') $flags
  }
  if ($LASTEXITCODE) { throw "Audit exited $LASTEXITCODE" }
} finally { Pop-Location }
