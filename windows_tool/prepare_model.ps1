param(
  [string]$Target = (Join-Path $PSScriptRoot "models\dinov2-small.onnx"),
  [string]$ImportPath = ""
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$manifest = Get-Content (Join-Path $PSScriptRoot "model-manifest.json") -Raw | ConvertFrom-Json
$targetPath = [System.IO.Path]::GetFullPath($Target)
$targetDir = Split-Path -Parent $targetPath
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

function Test-ValidModel([string]$Path) {
  if (-not (Test-Path $Path)) { return $false }
  $item = Get-Item $Path
  if ($item.Length -ne [int64]$manifest.sizeBytes) { return $false }
  $hash = (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  return $hash -eq $manifest.sha256.ToLowerInvariant()
}

if (Test-ValidModel $targetPath) {
  Write-Host "Pinned DINOv2-small ONNX already present and verified."
  Write-Host "SHA-256: $($manifest.sha256)"
  exit 0
}

$temporary = "$targetPath.download"
if (Test-Path $temporary) { Remove-Item -Force $temporary }
if ($ImportPath) {
  $resolvedImport = [System.IO.Path]::GetFullPath($ImportPath)
  if (-not (Test-Path $resolvedImport -PathType Leaf)) {
    throw "Local model import file not found: $resolvedImport"
  }
  Write-Host "Importing a previously downloaded DINOv2-small ONNX file..."
  Copy-Item -LiteralPath $resolvedImport -Destination $temporary -Force
} else {
  Write-Host "Downloading pinned DINOv2-small ONNX (88.5 MB)..."
  Write-Host "Source: $($manifest.url)"
  try {
    Invoke-WebRequest -Uri $manifest.url -OutFile $temporary
  } catch {
    throw "Model download failed. Download the exact pinned file on another network, then run: .\prepare_model.ps1 -ImportPath C:\path\dinov2-small.onnx. Original error: $($_.Exception.Message)"
  }
}

$actualSize = (Get-Item $temporary).Length
if ($actualSize -ne [int64]$manifest.sizeBytes) {
  Remove-Item -Force $temporary
  throw "Model size mismatch: expected $($manifest.sizeBytes), got $actualSize"
}
$actualHash = (Get-FileHash -Path $temporary -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualHash -ne $manifest.sha256.ToLowerInvariant()) {
  Remove-Item -Force $temporary
  throw "Model SHA-256 mismatch: expected $($manifest.sha256), got $actualHash"
}
Move-Item -Force $temporary $targetPath
Write-Host "Model verified and saved to $targetPath"
Write-Host "SHA-256: $actualHash"
