param(
  [switch]$SkipInstall,
  [switch]$Check,
  [int]$Threads = 0
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$env:PYTHONUTF8 = "1"
$venvDir = Join-Path $PSScriptRoot ".venv"
$venvPython = Join-Path $venvDir "Scripts\python.exe"

if (-not (Test-Path $venvPython)) {
  Write-Host "Creating local Python virtual environment..."
  $launcher = Get-Command py -ErrorAction SilentlyContinue
  if ($launcher) {
    & py -3 -m venv $venvDir
  } else {
    & python -m venv $venvDir
  }
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $venvPython)) {
    throw "Python 3.10-3.12 virtual environment creation failed. Install Python from python.org and retry."
  }
}

$marker = Join-Path $venvDir ".tidetrace-deps-v1"
if (-not $SkipInstall -and -not (Test-Path $marker)) {
  Write-Host "Installing pinned-range Windows inference dependencies..."
  & $venvPython -m pip install --disable-pip-version-check --upgrade pip
  & $venvPython -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot "requirements.txt")
  if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed." }
  New-Item -ItemType File -Force -Path $marker | Out-Null
}

$configPath = Join-Path $PSScriptRoot "worker-config.json"
if (-not (Test-Path $configPath)) {
  throw "worker-config.json is missing. Securely copy the private server file data/worker-config.json into $PSScriptRoot and set serverUrl to the public HTTPS origin."
}

& (Join-Path $PSScriptRoot "prepare_model.ps1")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$workerArgs = @("worker.py", "--config", $configPath)
if ($Check) { $workerArgs += "--check" }
if ($Threads -gt 0) { $workerArgs += @("--threads", "$Threads") }
& $venvPython @workerArgs
exit $LASTEXITCODE
