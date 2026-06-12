param(
  [string]$Url = "http://127.0.0.1:4173",
  [string]$OutDir = "screenshots",
  [int]$Port = 4173,
  [int]$Width = 1440,
  [int]$Height = 960,
  [switch]$NoStartPreview
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$OutputRoot = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $ProjectRoot $OutDir }
New-Item -ItemType Directory -Force -Path $OutputRoot | Out-Null

function Find-Browser {
  $commands = @("msedge", "chrome", "chromium", "brave")
  foreach ($name in $commands) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
  }

  $candidates = @(
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  foreach ($path in $candidates) {
    if ($path -and (Test-Path -LiteralPath $path)) { return $path }
  }
  return $null
}

$browser = Find-Browser
if (-not $browser) {
  throw "No Chromium-family browser found. Install Microsoft Edge or Chrome, then rerun this script."
}

$preview = $null
$stdout = Join-Path $ProjectRoot "work-screenshot-preview.out.log"
$stderr = Join-Path $ProjectRoot "work-screenshot-preview.err.log"

try {
  if (-not $NoStartPreview) {
    Push-Location $ProjectRoot
    try {
      npm run build
      if ($LASTEXITCODE -ne 0) { throw "npm run build failed." }
      Remove-Item -LiteralPath $stdout,$stderr -Force -ErrorAction SilentlyContinue
      $preview = Start-Process -FilePath "npm.cmd" `
        -ArgumentList @("run", "preview", "--", "--host", "127.0.0.1", "--port", "$Port") `
        -WorkingDirectory $ProjectRoot `
        -PassThru `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdout `
        -RedirectStandardError $stderr
      Start-Sleep -Seconds 4
    } finally {
      Pop-Location
    }
  }

  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $shot = Join-Path $OutputRoot "local-ai-ops-$stamp.png"
  $args = @(
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--window-size=$Width,$Height",
    "--screenshot=$shot",
    $Url
  )
  & $browser @args | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Browser screenshot command failed." }
  if (-not (Test-Path -LiteralPath $shot)) { throw "Screenshot was not created: $shot" }
  Write-Host "[PASS] Screenshot saved: $shot" -ForegroundColor Green
} finally {
  if ($preview -and -not $preview.HasExited) {
    Stop-Process -Id $preview.Id -Force -ErrorAction SilentlyContinue
  }
}
