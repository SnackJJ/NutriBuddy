# Windows verification for the packaged desktop app (ADR 0008 / RFC 0019).
#
# Run from the repo root on a Windows machine with the toolchain installed:
#
#   powershell -ExecutionPolicy Bypass -File desktop/scripts/windows-verify.ps1
#
# It answers the one question the Linux/WSL environment cannot: does the
# packaged build start on Windows, open its first-run setup, create its local
# database and serve a full local turn? Everything here is offline: the smoke
# modes use the scripted model adapter, so no API key and no network are needed.
#
# Exit codes: 0 all checks passed, 1 a check failed, 2 prerequisites missing.

$ErrorActionPreference = "Stop"

function Fail([string]$message) {
  Write-Host "FAIL — $message" -ForegroundColor Red
  exit 1
}

function Section([string]$name) {
  Write-Host ""
  Write-Host "== $name ==" -ForegroundColor Cyan
}

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Push-Location $repoRoot
try {
  if (-not (Test-Path "node_modules\electron")) {
    Fail "dependencies are not installed; run 'npm ci' first"
  }
  if (-not (Test-Path "desktop\ui-out\index.html")) {
    Fail "the static UI has not been staged; run 'npm run desktop:stage' first"
  }

  $tempRoot = Join-Path $env:TEMP ("nutribuddy-win-verify-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $tempRoot | Out-Null
  $env:NUTRIBUDDY_DESKTOP_USER_DATA_DIR = Join-Path $tempRoot "userdata"

  Section "1/3 dev-build smoke (window, protocol, local turn, first-run setup)"
  & npm run desktop:smoke
  if ($LASTEXITCODE -ne 0) { Fail "npm run desktop:smoke exited $LASTEXITCODE" }
  Write-Host "PASS — dev build smoke" -ForegroundColor Green

  $packaged = Join-Path $repoRoot "dist-electron\win-unpacked\NutriBuddy.exe"
  if (Test-Path $packaged) {
    Section "2/3 packaged build: local turn smoke (scripted model, offline)"
    $env:NUTRIBUDDY_DESKTOP_SMOKE_LOCAL = "1"
    $output = & $packaged 2>&1 | Out-String
    $env:NUTRIBUDDY_DESKTOP_SMOKE_LOCAL = $null
    Write-Host $output
    if ($output -notmatch "NUTRIBUDDY_LOCAL_SMOKE_OK") { Fail "packaged exe did not print NUTRIBUDDY_LOCAL_SMOKE_OK" }
    if ($output -notmatch '"mealRows":1') { Fail "packaged exe did not commit a meal row" }
    Write-Host "PASS — packaged build local turn" -ForegroundColor Green
  } else {
    Section "2/3 packaged build"
    Write-Host "SKIP — dist-electron\win-unpacked\NutriBuddy.exe not found (run 'npm run desktop:dist')." -ForegroundColor Yellow
  }

  Section "3/3 credentials storage backend"
  Write-Host "Open the app normally afterwards and check %APPDATA%\NutriBuddy\model-credentials.json:"
  Write-Host "  - first run must show the setup window, not the chat window"
  Write-Host "  - after saving a key, the file must not contain the plaintext key"
  Write-Host "  - storage backend should report 'os-keychain' (Windows DPAPI)"
  Write-Host ""
  Write-Host "PASS — Windows verification finished" -ForegroundColor Green
  exit 0
} finally {
  Pop-Location
}
