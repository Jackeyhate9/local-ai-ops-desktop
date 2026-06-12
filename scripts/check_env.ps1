param(
  [switch]$SkipInstall,
  [switch]$SkipCargo,
  [switch]$SkipFrontend
)

$ErrorActionPreference = "Continue"
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $ProjectRoot

$script:Failures = 0

function Write-Section {
  param([string]$Title)
  Write-Host ""
  Write-Host "== $Title ==" -ForegroundColor Cyan
}

function Pass {
  param([string]$Message)
  Write-Host "[PASS] $Message" -ForegroundColor Green
}

function Warn {
  param([string]$Message)
  Write-Host "[WARN] $Message" -ForegroundColor Yellow
}

function Fail {
  param([string]$Message)
  $script:Failures += 1
  Write-Host "[FAIL] $Message" -ForegroundColor Red
}

function Get-Tool {
  param([string]$Name)
  Get-Command $Name -ErrorAction SilentlyContinue
}

function Check-Tool {
  param(
    [string]$Name,
    [string[]]$VersionArgs = @("--version"),
    [string]$MissingHint
  )
  $cmd = Get-Tool $Name
  if (-not $cmd) {
    Fail "$Name not found. $MissingHint"
    return $false
  }
  try {
    $version = & $Name @VersionArgs 2>&1 | Select-Object -First 1
    Pass "$Name found: $version"
    return $true
  } catch {
    Fail "$Name exists but failed to run: $($_.Exception.Message)"
    return $false
  }
}

function Run-Step {
  param(
    [string]$Name,
    [string]$FilePath,
    [string[]]$Arguments,
    [string]$WorkingDirectory = $ProjectRoot
  )
  Write-Host "Running: $FilePath $($Arguments -join ' ')"
  Push-Location $WorkingDirectory
  try {
    & $FilePath @Arguments
    $code = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }
    if ($code -eq 0) {
      Pass $Name
      return $true
    }
    Fail "$Name failed with exit code $code"
    return $false
  } catch {
    Fail "$Name failed: $($_.Exception.Message)"
    return $false
  } finally {
    Pop-Location
  }
}

function Test-VSBuildTools {
  $candidates = @(
    "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe",
    "$env:ProgramFiles\Microsoft Visual Studio\Installer\vswhere.exe"
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

  foreach ($vswhere in $candidates) {
    $install = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if ($install) {
      Pass "Visual Studio Build Tools C++ toolchain found: $install"
      return $true
    }
  }

  $fallbacks = @(
    "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC",
    "$env:ProgramFiles\Microsoft Visual Studio\2022\Community\VC\Tools\MSVC",
    "$env:ProgramFiles\Microsoft Visual Studio\2022\Professional\VC\Tools\MSVC"
  )
  foreach ($path in $fallbacks) {
    if ($path -and (Test-Path -LiteralPath $path)) {
      Pass "Visual Studio C++ toolchain folder found: $path"
      return $true
    }
  }

  Fail "Visual Studio Build Tools with Desktop development with C++ not found. Install from https://visualstudio.microsoft.com/visual-cpp-build-tools/ and select MSVC + Windows SDK."
  return $false
}

function Test-WebView2 {
  $keys = @(
    "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F1E7E5E0-5B1E-4AE8-8E23-7C0691B2F2B1}",
    "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F1E7E5E0-5B1E-4AE8-8E23-7C0691B2F2B1}",
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F1E7E5E0-5B1E-4AE8-8E23-7C0691B2F2B1}"
  )
  foreach ($key in $keys) {
    if (Test-Path $key) {
      $pv = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).pv
      Pass "WebView2 Runtime found: $pv"
      return $true
    }
  }
  $exeCandidates = @(
    "$env:ProgramFiles\Microsoft\EdgeWebView\Application\*\msedgewebview2.exe",
    "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application\*\msedgewebview2.exe",
    "$env:LOCALAPPDATA\Microsoft\EdgeWebView\Application\*\msedgewebview2.exe"
  )
  foreach ($pattern in $exeCandidates) {
    $match = Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($match) {
      Pass "WebView2 Runtime executable found: $($match.FullName)"
      return $true
    }
  }
  Fail "WebView2 Runtime not found. Install the Evergreen Runtime from https://developer.microsoft.com/microsoft-edge/webview2/"
  return $false
}

Write-Section "Toolchain"
$hasNode = Check-Tool "node" @("--version") "Install Node.js 20+ from https://nodejs.org/"
$hasNpm = Check-Tool "npm" @("--version") "Install Node.js 20+ from https://nodejs.org/"
$hasGit = Check-Tool "git" @("--version") "Install Git for Windows from https://git-scm.com/download/win and restart PowerShell."
$hasRustc = Check-Tool "rustc" @("--version") "Install Rust with rustup from https://rustup.rs/"
$hasCargo = Check-Tool "cargo" @("--version") "Install Rust with rustup from https://rustup.rs/"

Write-Section "Windows Runtime"
[void](Test-VSBuildTools)
[void](Test-WebView2)

Write-Section "Local Dependencies"
if ($SkipInstall) {
  Warn "Skipping npm install check because -SkipInstall was provided."
} elseif ($hasNpm) {
  [void](Run-Step "npm install can execute" "npm" @("install", "--dry-run", "--ignore-scripts"))
} else {
  Fail "Cannot check npm install because npm is missing."
}

Write-Section "Frontend Prebuild"
if ($SkipFrontend) {
  Warn "Skipping frontend prebuild because -SkipFrontend was provided."
} elseif ($hasNpm) {
  [void](Run-Step "npm run tauri dev frontend prebuild (npm run build)" "npm" @("run", "build"))
} else {
  Fail "Cannot run frontend prebuild because npm is missing."
}

Write-Section "Rust Backend"
if ($SkipCargo) {
  Warn "Skipping cargo check because -SkipCargo was provided."
} elseif ($hasCargo) {
  [void](Run-Step "cargo check" "cargo" @("check") (Join-Path $ProjectRoot "src-tauri"))
} else {
  Fail "Cannot run cargo check because cargo is missing. Install Rust, then reopen PowerShell so cargo is in PATH."
}

Write-Section "Summary"
if ($script:Failures -eq 0) {
  Pass "Environment checks completed successfully."
  exit 0
}

Fail "$script:Failures check(s) failed. Fix the messages above, then rerun scripts/check_env.ps1."
exit 1
