param(
  [string]$Version = "",
  [string]$Iscc = "",
  [switch]$SkipBrowserTest,
  [switch]$KeepStaging
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$ProgressPreference = "SilentlyContinue"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir "..\.."))
$versionsPath = Join-Path $scriptDir "versions.json"
$versions = Get-Content -LiteralPath $versionsPath -Raw | ConvertFrom-Json
if (-not $Version) {
  $packageJson = Get-Content -LiteralPath (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json
  $Version = [string]$packageJson.version
}
if ($Version -notmatch '^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$') {
  throw "Invalid build version: $Version"
}
if ($env:OS -ne "Windows_NT") {
  throw "This build must run on Windows 10/11 x64."
}
if ([Environment]::Is64BitOperatingSystem -eq $false) {
  throw "TideTrace x64 must be built on a 64-bit Windows machine."
}

$buildRoot = Join-Path $scriptDir ".build"
$cacheRoot = Join-Path $scriptDir ".cache"
$staging = Join-Path $buildRoot "staging"
$wheelhouse = Join-Path $cacheRoot "wheelhouse"
$publishDir = Join-Path $buildRoot "publish"
$portableRoot = Join-Path $buildRoot "portable\TideTrace-Portable-x64"
$releaseDir = Join-Path $buildRoot "release"
$outputDir = Join-Path $repoRoot "outputs\windows"

foreach ($path in @($buildRoot, $cacheRoot, $outputDir)) {
  New-Item -ItemType Directory -Force -Path $path | Out-Null
}
foreach ($path in @($staging, $publishDir, (Join-Path $buildRoot "portable"), $releaseDir)) {
  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $path | Out-Null
}

function Assert-Command([string]$Name, [string]$Help) {
  $command = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $command) { throw "Missing $Name. $Help" }
  return $command.Source
}

function Get-CheckedFile {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$Target,
    [Parameter(Mandatory = $true)][string]$Sha256,
    [int64]$Size = 0
  )
  $expected = $Sha256.ToLowerInvariant()
  if (Test-Path -LiteralPath $Target) {
    $actual = (Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash.ToLowerInvariant()
    $length = (Get-Item -LiteralPath $Target).Length
    if ($actual -eq $expected -and ($Size -eq 0 -or $length -eq $Size)) { return $Target }
  }
  $partial = "$Target.partial"
  if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
  Write-Host "Downloading verified build input: $(Split-Path -Leaf $Target)"
  Invoke-WebRequest -Uri $Uri -OutFile $partial -UseBasicParsing
  $actual = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLowerInvariant()
  $length = (Get-Item -LiteralPath $partial).Length
  if ($actual -ne $expected -or ($Size -gt 0 -and $length -ne $Size)) {
    Remove-Item -LiteralPath $partial -Force
    throw "Checksum or size mismatch for $Uri. Expected SHA-256 $expected and size $Size; got $actual and $length."
  }
  Move-Item -LiteralPath $partial -Destination $Target -Force
  return $Target
}

Write-Host "Checking Windows build tools…"
$dotnetHelpVersion = "$($versions.dotnet.sdkMajor).0"
$dotnet = Assert-Command "dotnet" "Install the .NET $dotnetHelpVersion SDK from https://dotnet.microsoft.com/download/dotnet/$dotnetHelpVersion."
# Machine-readable SDK discovery must not be contaminated by first-run notices
# or localized CLI text on a newly provisioned build host.
$env:DOTNET_NOLOGO = "1"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = "1"
$env:DOTNET_CLI_UI_LANGUAGE = "en"
$globalJsonPath = Join-Path $repoRoot "global.json"
if (-not (Test-Path -LiteralPath $globalJsonPath -PathType Leaf)) {
  throw "Missing repository global.json; .NET SDK selection must be explicit when multiple SDK lines are installed."
}
$globalJson = Get-Content -LiteralPath $globalJsonPath -Raw | ConvertFrom-Json
if (
  [string]$globalJson.sdk.version -ne [string]$versions.dotnet.globalJsonVersion -or
  [string]$globalJson.sdk.rollForward -ne [string]$versions.dotnet.rollForward -or
  $globalJson.sdk.allowPrerelease -ne $false
) {
  throw "Repository global.json does not match the pinned .NET SDK selection in versions.json."
}
Push-Location -LiteralPath $repoRoot
try {
  $dotnetVersion = (& $dotnet --version 2>&1 | Out-String).Trim()
} finally {
  Pop-Location
}
if ($dotnetVersion -notmatch "^$($versions.dotnet.sdkMajor)\.") {
  throw "Windows build requires .NET SDK $dotnetHelpVersion.x or newer in the $($versions.dotnet.sdkMajor).0 LTS line; found: $dotnetVersion"
}
$python = Assert-Command "python" "Install 64-bit Python 3.12 and enable it on PATH."
$pythonVersion = (& $python --version 2>&1 | Out-String).Trim()
if ($pythonVersion -notmatch 'Python 3\.12\.') {
  throw "Windows build requires 64-bit Python 3.12, found: $pythonVersion"
}
if (-not $Iscc) {
  $candidates = @(
    (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
    (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe"),
    (Join-Path $env:ProgramFiles "Inno Setup 7\ISCC.exe")
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
  if ($candidates) { $Iscc = $candidates | Select-Object -First 1 }
  else {
    $found = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($found) { $Iscc = $found.Source }
  }
}
if (-not $Iscc -or -not (Test-Path -LiteralPath $Iscc)) {
  throw "Inno Setup $($versions.innoSetup.minimumVersion)+ is required. Install it from https://jrsoftware.org/isdl.php."
}
function Get-InnoSetupCompilerVersion([string]$CompilerPath) {
  $compilerDir = [System.IO.Path]::GetFullPath((Split-Path -Parent $CompilerPath)).TrimEnd('\', '/')
  # ISCC.exe does not reliably carry a Windows file version (the Inno Setup 6
  # and 7 compilers report 0.0.0.0). Match the compiler path to the uninstall
  # record written by the official Inno Setup installer in either registry view.
  $uninstallRoots = @(
    "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )
  foreach ($root in $uninstallRoots) {
    foreach ($record in @(Get-ItemProperty -Path $root -ErrorAction SilentlyContinue)) {
      $displayName = $record.PSObject.Properties["DisplayName"]
      $displayVersion = $record.PSObject.Properties["DisplayVersion"]
      if (-not $displayName -or -not $displayVersion) { continue }
      if ([string]$displayName.Value -notlike "Inno Setup*") { continue }
      $versionMatch = [regex]::Match([string]$displayVersion.Value, '^\d+(?:\.\d+){1,3}')
      if (-not $versionMatch.Success) { continue }

      $locationProperty = $record.PSObject.Properties["InstallLocation"]
      $uninstallProperty = $record.PSObject.Properties["UninstallString"]
      $location = if ($locationProperty) {
        [Environment]::ExpandEnvironmentVariables([string]$locationProperty.Value)
      } else { "" }
      $recordDir = if ($location) {
        [System.IO.Path]::GetFullPath($location).TrimEnd('\', '/')
      } else { "" }
      $uninstall = if ($uninstallProperty) {
        [Environment]::ExpandEnvironmentVariables([string]$uninstallProperty.Value)
      } else { "" }
      $uninstallExe = if ($uninstall.StartsWith('"')) {
        $match = [regex]::Match($uninstall, '^"([^"]+)"')
        if ($match.Success) { $match.Groups[1].Value } else { "" }
      } else {
        ($uninstall -split '\s+')[0]
      }
      $uninstallDir = if ($uninstallExe) {
        [System.IO.Path]::GetDirectoryName([System.IO.Path]::GetFullPath($uninstallExe)).TrimEnd('\', '/')
      } else { "" }

      if (
        ($recordDir -and $recordDir.Equals($compilerDir, [StringComparison]::OrdinalIgnoreCase)) -or
        ($uninstallDir -and $uninstallDir.Equals($compilerDir, [StringComparison]::OrdinalIgnoreCase))
      ) {
        return [version]$versionMatch.Value
      }
    }
  }

  $fileMetadata = [string](Get-Item -LiteralPath $CompilerPath).VersionInfo.ProductVersion
  $metadataMatch = [regex]::Match($fileMetadata, '^\d+(?:\.\d+){1,3}')
  if ($metadataMatch.Success -and [version]$metadataMatch.Value -ne [version]"0.0.0.0") {
    return [version]$metadataMatch.Value
  }
  return $null
}
$isccVersion = Get-InnoSetupCompilerVersion $Iscc
if (-not $isccVersion) {
  throw "Could not determine the Inno Setup compiler version for $Iscc. Install Inno Setup $($versions.innoSetup.minimumVersion)+ with its standard installer."
}
if ($isccVersion -lt [version]$versions.innoSetup.minimumVersion) {
  throw "Inno Setup $($versions.innoSetup.minimumVersion)+ is required; found $isccVersion."
}
$languageDir = Join-Path $cacheRoot "inno-languages"
New-Item -ItemType Directory -Force -Path $languageDir | Out-Null
$chineseLanguageFile = Get-CheckedFile `
  -Uri $versions.innoSetup.chineseLanguage.url `
  -Target (Join-Path $languageDir "ChineseSimplified.isl") `
  -Sha256 $versions.innoSetup.chineseLanguage.sha256 `
  -Size ([int64]$versions.innoSetup.chineseLanguage.bytes)
$innoSetupLicense = Get-CheckedFile `
  -Uri $versions.innoSetup.license.url `
  -Target (Join-Path $cacheRoot "Inno-Setup-LICENSE.txt") `
  -Sha256 $versions.innoSetup.license.sha256 `
  -Size ([int64]$versions.innoSetup.license.bytes)
$desktopProject = [xml](Get-Content -LiteralPath (Join-Path $repoRoot "desktop\TideTrace.Desktop\TideTrace.Desktop.csproj") -Raw)
$desktopTargetFramework = [string]$desktopProject.Project.PropertyGroup.TargetFramework
if ($desktopTargetFramework -ne [string]$versions.dotnet.targetFramework) {
  throw "Desktop target framework mismatch between csproj and versions.json."
}
$webViewPackage = @($desktopProject.Project.ItemGroup.PackageReference) |
  Where-Object { $_.Include -eq "Microsoft.Web.WebView2" } |
  Select-Object -First 1
if (-not $webViewPackage -or $webViewPackage.Version -ne [string]$versions.webView2Sdk) {
  throw "WebView2 SDK version mismatch between csproj and versions.json."
}

New-Item -ItemType Directory -Force -Path (Join-Path $staging "runtime\app"), (Join-Path $staging "runtime\node"), (Join-Path $staging "runtime\python"), (Join-Path $staging "runtime\worker"), (Join-Path $staging "runtime\models") | Out-Null

# Verified, pinned runtimes.
$nodeZip = Get-CheckedFile -Uri $versions.node.url -Target (Join-Path $cacheRoot "node-v$($versions.node.version)-win-x64.zip") -Sha256 $versions.node.sha256
$pythonZip = Get-CheckedFile -Uri $versions.python.url -Target (Join-Path $cacheRoot "python-$($versions.python.version)-embed-amd64.zip") -Sha256 $versions.python.sha256
$webViewInstaller = Get-CheckedFile -Uri $versions.webView2Runtime.url -Target (Join-Path $cacheRoot "MicrosoftEdgeWebView2RuntimeInstallerX64.exe") -Sha256 $versions.webView2Runtime.sha256 -Size ([int64]$versions.webView2Runtime.bytes)
$vcRedist = Get-CheckedFile -Uri $versions.vcRedist.url -Target (Join-Path $cacheRoot "VC_redist.x64.exe") -Sha256 $versions.vcRedist.sha256 -Size ([int64]$versions.vcRedist.bytes)

$nodeExtract = Join-Path $buildRoot "node-extract"
$pythonExtract = Join-Path $buildRoot "python-extract"
foreach ($path in @($nodeExtract, $pythonExtract)) {
  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
  Expand-Archive -LiteralPath ($(if ($path -eq $nodeExtract) { $nodeZip } else { $pythonZip })) -DestinationPath $path -Force
}
$nodeExe = Get-ChildItem -LiteralPath $nodeExtract -Filter "node.exe" -Recurse | Select-Object -First 1
if (-not $nodeExe) { throw "Pinned Node.js archive did not contain node.exe." }
Copy-Item -LiteralPath $nodeExe.FullName -Destination (Join-Path $staging "runtime\node\node.exe")
Copy-Item -Path (Join-Path $pythonExtract "*") -Destination (Join-Path $staging "runtime\python") -Recurse -Force
Copy-Item -LiteralPath $webViewInstaller -Destination (Join-Path $staging "runtime\MicrosoftEdgeWebView2RuntimeInstallerX64.exe")
Copy-Item -LiteralPath $vcRedist -Destination (Join-Path $staging "runtime\VC_redist.x64.exe")

# Populate the embeddable Python import path and an offline Windows wheelhouse.
$pthFile = Get-ChildItem -LiteralPath (Join-Path $staging "runtime\python") -Filter "python*._pth" | Select-Object -First 1
if (-not $pthFile) { throw "Embeddable Python did not contain python*._pth." }
$pthLines = @(Get-Content -LiteralPath $pthFile.FullName)
foreach ($entry in @("Lib\site-packages", "..\worker")) {
  if ($pthLines -notcontains $entry) { $pthLines += $entry }
}
if ($pthLines -contains "#import site") {
  $pthLines = $pthLines | ForEach-Object { if ($_ -eq "#import site") { "import site" } else { $_ } }
} elseif ($pthLines -notcontains "import site") {
  $pthLines += "import site"
}
Set-Content -LiteralPath $pthFile.FullName -Value $pthLines -Encoding Ascii

New-Item -ItemType Directory -Force -Path $wheelhouse | Out-Null
$lock = Join-Path $scriptDir "requirements-win.lock"
& $python -m pip download --disable-pip-version-check --require-hashes --dest $wheelhouse --only-binary=:all: --platform win_amd64 --implementation cp --python-version 3.12 --abi cp312 -r $lock
if ($LASTEXITCODE -ne 0) { throw "Offline wheel download failed." }
$sitePackages = Join-Path $staging "runtime\python\Lib\site-packages"
New-Item -ItemType Directory -Force -Path $sitePackages | Out-Null
& $python -m pip install --disable-pip-version-check --require-hashes --no-index --find-links $wheelhouse --target $sitePackages -r $lock
if ($LASTEXITCODE -ne 0) { throw "Offline site-packages preparation failed." }

# Copy the existing application without altering it and verify the pinned model.
foreach ($directory in @("src", "public", "scripts")) {
  Copy-Item -LiteralPath (Join-Path $repoRoot $directory) -Destination (Join-Path $staging "runtime\app\$directory") -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $repoRoot "package.json") -Destination (Join-Path $staging "runtime\app\package.json")
Copy-Item -LiteralPath (Join-Path $repoRoot "LICENSE") -Destination (Join-Path $staging "runtime\app\LICENSE")
foreach ($file in @("worker.py", "acceptance.py", "requirements.txt", "model-manifest.json")) {
  Copy-Item -LiteralPath (Join-Path $repoRoot "windows_tool\$file") -Destination (Join-Path $staging "runtime\worker\$file")
}
$modelPath = Join-Path $staging "runtime\models\dinov2-small.onnx"
& (Join-Path $repoRoot "windows_tool\prepare_model.ps1") -Target $modelPath
if ($LASTEXITCODE -ne 0) { throw "Pinned model preparation failed." }

# Preserve upstream notices beside the redistributed runtimes. Python package
# wheels differ in whether they place the license under dist-info/ or
# dist-info/licenses/, so collect both layouts instead of relying on one path.
$licenseRoot = Join-Path $staging "runtime\licenses"
New-Item -ItemType Directory -Force -Path $licenseRoot | Out-Null
function Copy-LicenseFile([string]$Source, [string]$RelativeTarget) {
  if (-not $Source -or -not (Test-Path -LiteralPath $Source -PathType Leaf)) { return }
  $target = Join-Path $licenseRoot $RelativeTarget
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
  Copy-Item -LiteralPath $Source -Destination $target -Force
}

function Copy-RequiredLicenseFile([string]$Source, [string]$RelativeTarget, [string]$Component) {
  if (-not $Source -or -not (Test-Path -LiteralPath $Source -PathType Leaf)) {
    throw "Required $Component license or notice file was not found: $Source"
  }
  Copy-LicenseFile $Source $RelativeTarget
}

function Get-PortableRelativePath([string]$Root, [string]$File) {
  $rootPath = [System.IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
  $filePath = [System.IO.Path]::GetFullPath($File)
  if (-not $filePath.StartsWith($rootPath, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "License file is outside its package root: $filePath"
  }
  return $filePath.Substring($rootPath.Length)
}

$nodeLicense = Get-ChildItem -LiteralPath $nodeExtract -Recurse -File |
  Where-Object { $_.Name -match '^LICENSE' } |
  Select-Object -First 1
if (-not $nodeLicense) { throw "Pinned Node.js archive did not contain its LICENSE file." }
Copy-RequiredLicenseFile $nodeLicense.FullName "Node.js-LICENSE.txt" "Node.js"
$pythonLicense = Get-ChildItem -LiteralPath $pythonExtract -File |
  Where-Object { $_.Name -match '^LICEN[CS]E' } |
  Select-Object -First 1
if (-not $pythonLicense) { throw "Pinned Python archive did not contain its LICENSE file." }
Copy-RequiredLicenseFile $pythonLicense.FullName "Python-LICENSE.txt" "Python"
Copy-RequiredLicenseFile (Join-Path $repoRoot "LICENSE") "TideTrace-LICENSE.txt" "TideTrace"
Copy-RequiredLicenseFile (Join-Path $scriptDir "THIRD_PARTY_NOTICES.txt") "THIRD_PARTY_NOTICES.txt" "third-party notices"
Copy-RequiredLicenseFile $innoSetupLicense "Inno-Setup-LICENSE.txt" "Inno Setup"
$onnxRuntimeLicense = Get-CheckedFile `
  -Uri $versions.onnxRuntimeLicense.url `
  -Target (Join-Path $cacheRoot "ONNX-Runtime-LICENSE.txt") `
  -Sha256 $versions.onnxRuntimeLicense.sha256
Copy-RequiredLicenseFile $onnxRuntimeLicense "ONNX-Runtime-LICENSE.txt" "ONNX Runtime"
$modelLicense = Get-CheckedFile `
  -Uri $versions.modelLicense.url `
  -Target (Join-Path $cacheRoot "DINOv2-Apache-2.0-LICENSE.txt") `
  -Sha256 $versions.modelLicense.sha256
Copy-RequiredLicenseFile $modelLicense "DINOv2-Apache-2.0-LICENSE.txt" "DINOv2"

foreach ($distInfo in Get-ChildItem -LiteralPath $sitePackages -Directory -Filter "*.dist-info") {
  $packageName = ($distInfo.Name -replace '\.dist-info$', '') -replace '[^0-9A-Za-z._-]', '_'
  $packageLicenseRoot = Join-Path $licenseRoot "python-packages\$packageName"
  $adminLicenseDir = Join-Path $distInfo.FullName "licenses"
  if (Test-Path -LiteralPath $adminLicenseDir -PathType Container) {
    foreach ($file in Get-ChildItem -LiteralPath $adminLicenseDir -Recurse -File) {
      $relative = Get-PortableRelativePath $adminLicenseDir $file.FullName
      Copy-LicenseFile $file.FullName (Join-Path "python-packages\$packageName" $relative)
    }
  }
  foreach ($file in Get-ChildItem -LiteralPath $distInfo.FullName -File |
    Where-Object { $_.Name -match '^(LICEN[CS]E|COPYING|NOTICE)' }) {
    Copy-LicenseFile $file.FullName (Join-Path "python-packages\$packageName" $file.Name)
  }
}

# Build the self-contained WinForms + WebView2 host. This creates a real EXE,
# not a renamed script or archive.
$project = Join-Path $repoRoot "desktop\TideTrace.Desktop\TideTrace.Desktop.csproj"
Write-Host "Publishing TideTrace.exe (self-contained win-x64)…"
$publishExitCode = 1
Push-Location -LiteralPath $repoRoot
try {
  & $dotnet publish $project -c Release -r win-x64 --self-contained true -p:Version=$Version -p:ContinuousIntegrationBuild=true -o $publishDir
  $publishExitCode = $LASTEXITCODE
} finally {
  Pop-Location
}
if ($publishExitCode -ne 0) { throw "dotnet publish failed." }
$hostExe = Join-Path $publishDir "TideTrace.exe"
if (-not (Test-Path -LiteralPath $hostExe)) { throw "dotnet publish did not produce TideTrace.exe." }
Copy-Item -Path (Join-Path $publishDir "*") -Destination $staging -Recurse -Force

$dotnetRoot = Split-Path -Parent $dotnet
Copy-RequiredLicenseFile (Join-Path $dotnetRoot "LICENSE.txt") "dotnet-runtime-LICENSE.txt" ".NET runtime"
Copy-RequiredLicenseFile (Join-Path $dotnetRoot "ThirdPartyNotices.txt") "dotnet-runtime-ThirdPartyNotices.txt" ".NET runtime"
$nugetPackageRoot = if ($env:NUGET_PACKAGES) {
  $env:NUGET_PACKAGES
} else {
  Join-Path $env:USERPROFILE ".nuget\packages"
}
$webViewPackageRoot = Join-Path $nugetPackageRoot "microsoft.web.webview2\$($versions.webView2Sdk)"
if (Test-Path -LiteralPath $webViewPackageRoot -PathType Container) {
  foreach ($file in Get-ChildItem -LiteralPath $webViewPackageRoot -Recurse -File |
    Where-Object { $_.Name -match '^(LICEN[CS]E|NOTICE|ThirdPartyNotices)' }) {
    $relative = Get-PortableRelativePath $webViewPackageRoot $file.FullName
    Copy-LicenseFile $file.FullName (Join-Path "WebView2-SDK" $relative)
  }
}
$webViewNoticeCount = @(Get-ChildItem -LiteralPath (Join-Path $licenseRoot "WebView2-SDK") `
  -Recurse -File -ErrorAction SilentlyContinue).Count
if ($webViewNoticeCount -lt 1) {
  throw "Required Microsoft WebView2 SDK license or notice file was not found in $webViewPackageRoot."
}

$noticeCount = @(Get-ChildItem -LiteralPath $licenseRoot -Recurse -File).Count
if ($noticeCount -lt 8) {
  throw "Expected runtime and model license files were not collected (found $noticeCount)."
}

# Portable zip and Inno Setup installer use the exact same staged payload.
New-Item -ItemType Directory -Force -Path $portableRoot | Out-Null
Copy-Item -Path (Join-Path $staging "*") -Destination $portableRoot -Recurse -Force
@"
TideTrace｜拾证 Windows x64 便携版 $Version

双击 TideTrace.exe 即可使用；不需要安装 Node.js、Python 或命令行。
首次启动会把调查数据写入 %LOCALAPPDATA%\TideTrace，与便携版程序目录分离。
若系统缺少 WebView2 Runtime，程序会使用随包附带且经过 SHA-256 校验的 Microsoft 离线安装器。
模型 dinov2-small.onnx 已内置并会在每次启动时校验大小与 SHA-256，断网仍可使用核心检索。
若系统缺少 Microsoft Visual C++ 2015-2022 x64 Runtime，首次启动会请求管理员授权并运行随包官方安装器。
升级时请替换程序目录，不要删除 %LOCALAPPDATA%\TideTrace。
本构建未做 Authenticode 代码签名，Windows SmartScreen 可能显示未知发布者提示。
"@ | Set-Content -LiteralPath (Join-Path $portableRoot "README.txt") -Encoding UTF8
$portableZip = Join-Path $releaseDir "TideTrace-Portable-x64.zip"
Compress-Archive -Path (Join-Path $portableRoot "*") -DestinationPath $portableZip -CompressionLevel Optimal

$installer = Join-Path $releaseDir "TideTrace-Setup-x64.exe"
$iss = Join-Path $scriptDir "TideTrace.iss"
& $Iscc "/DMyAppVersion=$Version" "/DStagingDir=$staging" "/DOutputDir=$releaseDir" "/DLanguageFileDir=$languageDir" $iss
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $installer)) { throw "Inno Setup failed to produce TideTrace-Setup-x64.exe." }

$buildInfo = [ordered]@{
  schemaVersion = 1
  product = "TideTrace"
  version = $Version
  builtAt = (Get-Date).ToUniversalTime().ToString("o")
  platform = "windows-x64"
  authenticodeSigned = $false
  node = $versions.node.version
  python = $versions.python.version
  dotnetSdk = $dotnetVersion
  dotnetTargetFramework = $versions.dotnet.targetFramework
  onnxruntime = $versions.onnxRuntimeLicense.version
  webView2Runtime = $versions.webView2Runtime.version
  vcRedist = $versions.vcRedist.version
  modelSha256 = $versions.model.sha256
  innoSetupCompiler = $isccVersion.ToString()
  innoSetupChineseLanguageRevision = $versions.innoSetup.chineseLanguage.upstreamRevision
  innoSetupChineseLanguageSha256 = $versions.innoSetup.chineseLanguage.sha256
  artifacts = @(
    @{ file = "TideTrace-Setup-x64.exe"; bytes = (Get-Item $installer).Length; sha256 = (Get-FileHash $installer -Algorithm SHA256).Hash.ToLowerInvariant() },
    @{ file = "TideTrace-Portable-x64.zip"; bytes = (Get-Item $portableZip).Length; sha256 = (Get-FileHash $portableZip -Algorithm SHA256).Hash.ToLowerInvariant() }
  )
}
$buildInfo | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $releaseDir "windows-build-info.json") -Encoding UTF8

# Publish only after both real artifacts and their manifest have been created.
# Remove the old manifest first so an interrupted copy can never pair an old
# traceability file with a partially replaced package. The release manifest is
# copied last and is therefore the commit point for the local artifact set.
$outputInfo = Join-Path $outputDir "windows-build-info.json"
if (Test-Path -LiteralPath $outputInfo) {
  Remove-Item -LiteralPath $outputInfo -Force
}
foreach ($artifact in @($buildInfo.artifacts)) {
  Copy-Item -LiteralPath (Join-Path $releaseDir $artifact.file) `
    -Destination (Join-Path $outputDir $artifact.file) -Force
}
Copy-Item -LiteralPath (Join-Path $releaseDir "windows-build-info.json") `
  -Destination $outputInfo -Force

if (-not $KeepStaging) {
  Remove-Item -LiteralPath $buildRoot -Recurse -Force
}
Write-Host "Windows build complete:"
$buildInfo.artifacts | ForEach-Object { Write-Host "  $($_.file) | $($_.bytes) bytes | SHA-256 $($_.sha256)" }
Write-Host "Windows real-machine installation and runtime acceptance still require a Windows 10/11 test host."
