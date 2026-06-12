param(
  [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $ProjectRoot

function Step {
  param([string]$Message)
  Write-Host ""
  Write-Host "== $Message ==" -ForegroundColor Cyan
}

function Require-Tool {
  param([string]$Name, [string]$Hint)
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "$Name not found. $Hint"
  }
}

Step "Checking required smoke tools"
Require-Tool "node" "Install Node.js 20+."
Require-Tool "npm" "Install Node.js 20+."
Require-Tool "git" "Install Git for Windows."
Write-Host "[PASS] node/npm/git available" -ForegroundColor Green

if (-not $SkipInstall) {
  Step "Installing project-local dependencies"
  npm install
  if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
} else {
  Write-Host "[WARN] Skipping npm install because -SkipInstall was provided." -ForegroundColor Yellow
}

Step "Building frontend preflight"
npm run build
if ($LASTEXITCODE -ne 0) { throw "npm run build failed." }

Step "Running backend core logic smoke"
npm run smoke
if ($LASTEXITCODE -ne 0) { throw "npm run smoke failed." }

Step "Rust/Tauri backend compile note"
if (Get-Command cargo -ErrorAction SilentlyContinue) {
  Push-Location (Join-Path $ProjectRoot "src-tauri")
  try {
    cargo check
    if ($LASTEXITCODE -ne 0) { throw "cargo check failed." }
    Write-Host "[PASS] Tauri Rust backend cargo check completed" -ForegroundColor Green
  } finally {
    Pop-Location
  }
} else {
  Write-Host "[WARN] cargo not found, so this smoke ran the backend core logic harness but skipped compiling the Tauri command layer." -ForegroundColor Yellow
  Write-Host "       Install Rust from https://rustup.rs/ and rerun scripts/check_env.ps1." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "[PASS] Windows smoke completed for runnable parts." -ForegroundColor Green
