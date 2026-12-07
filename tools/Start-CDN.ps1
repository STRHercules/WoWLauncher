#requires -Version 7.2
param(
    [Parameter(Mandatory)][string]$CdnRoot,
    [int]$Port = 7384,
    [int]$AdminPort = 7385
)
$ErrorActionPreference = 'Stop'
$server = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../server'))
if (-not (Test-Path -LiteralPath (Join-Path $server 'node_modules/tsx'))) {
    throw 'Install CDN dependencies first: npm ci --prefix server'
}
$cdnPath = [IO.Path]::GetFullPath($CdnRoot)
[IO.Directory]::CreateDirectory($cdnPath) | Out-Null
$env:ESTERIA_CDN_ROOT = $cdnPath
$env:CLIENT_ROOT_DIR = Join-Path $cdnPath 'client'
$env:SOURCE_DIR = Join-Path $cdnPath 'client/live'
$env:LAUNCHER_UPDATES_DIR = Join-Path $cdnPath 'launcher-updates'
$env:ADDONS_DIR = Join-Path $cdnPath 'addons'
$env:NEWS_FILE = Join-Path $cdnPath 'news.json'
$env:PATCHNOTES_FILE = Join-Path $cdnPath 'patchnotes.md'
$env:STATUS_FILE = Join-Path $cdnPath 'status.json'
$env:SOCIAL_FILE = Join-Path $cdnPath 'social.json'
$env:SOCIAL_DATA_DIR = Join-Path $cdnPath 'social'
$env:BOOTSTRAP_DIR = Join-Path $cdnPath 'bootstrap'
$env:PORT = "$Port"
$env:CDN_ADMIN_PORT = "$AdminPort"
$env:CDN_ADMIN_HOST = '127.0.0.1'
if (-not $env:CDN_ADMIN_TOKEN) {
    $env:CDN_ADMIN_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
}
Write-Host "Admin UI: http://127.0.0.1:$AdminPort"
Write-Host "Admin token: $env:CDN_ADMIN_TOKEN"
Write-Host 'Keep this token private. It is required to connect to the admin UI.'
Push-Location $server
try { & node --import tsx src/index.ts; if ($LASTEXITCODE) { throw "CDN exited with code $LASTEXITCODE" } }
finally { Pop-Location }
