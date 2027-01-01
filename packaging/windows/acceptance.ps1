param(
  [string]$Installer = "",
  [string]$PortableZip = "",
  [string]$BuildInfo = "",
  [string]$PreviousInstaller = "",
  [string]$PreviousSha256 = "",
  [string]$ImagePath = "",
  [string]$EvidenceDir = "",
  [ValidateSet(0, 125, 150)]
  [int]$ExpectedScalePercent = 0,
  [switch]$SkipInstaller,
  [switch]$SkipPortable,
  [switch]$RequireOffline
)

function Resolve-InputPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return "" }
  if ([System.IO.Path]::IsPathRooted($Path)) {
    return [System.IO.Path]::GetFullPath($Path)
  }
  return [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Path))
}

function ConvertTo-QuotedProcessArgument([string]$Value) {
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

# Resolve relative inputs before UAC starts a process with a different working
# directory. EvidenceDir is an output path, so it does not need to exist yet.
$Installer = Resolve-InputPath $Installer
$PortableZip = Resolve-InputPath $PortableZip
$BuildInfo = Resolve-InputPath $BuildInfo
$PreviousInstaller = Resolve-InputPath $PreviousInstaller
$ImagePath = Resolve-InputPath $ImagePath
$EvidenceDir = Resolve-InputPath $EvidenceDir

$currentPrincipal = New-Object Security.Principal.WindowsPrincipal(
  [Security.Principal.WindowsIdentity]::GetCurrent()
)
if (-not $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $elevatedArguments = @(
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-File", (ConvertTo-QuotedProcessArgument $PSCommandPath)
  )
  if ($Installer) { $elevatedArguments += @("-Installer", (ConvertTo-QuotedProcessArgument $Installer)) }
  if ($PortableZip) { $elevatedArguments += @("-PortableZip", (ConvertTo-QuotedProcessArgument $PortableZip)) }
  if ($BuildInfo) { $elevatedArguments += @("-BuildInfo", (ConvertTo-QuotedProcessArgument $BuildInfo)) }
  if ($PreviousInstaller) { $elevatedArguments += @("-PreviousInstaller", (ConvertTo-QuotedProcessArgument $PreviousInstaller)) }
  if ($PreviousSha256) { $elevatedArguments += @("-PreviousSha256", (ConvertTo-QuotedProcessArgument $PreviousSha256)) }
  if ($ImagePath) { $elevatedArguments += @("-ImagePath", (ConvertTo-QuotedProcessArgument $ImagePath)) }
  if ($EvidenceDir) { $elevatedArguments += @("-EvidenceDir", (ConvertTo-QuotedProcessArgument $EvidenceDir)) }
  if ($ExpectedScalePercent -gt 0) { $elevatedArguments += @("-ExpectedScalePercent", [string]$ExpectedScalePercent) }
  if ($SkipInstaller) { $elevatedArguments += "-SkipInstaller" }
  if ($SkipPortable) { $elevatedArguments += "-SkipPortable" }
  if ($RequireOffline) { $elevatedArguments += "-RequireOffline" }
  try {
    $elevated = Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $elevatedArguments -PassThru -Wait
    if ($null -eq $elevated -or $null -eq $elevated.ExitCode) {
      Write-Error "The elevated acceptance process did not return an exit code."
      exit 1
    }
    exit [int]$elevated.ExitCode
  } catch {
    Write-Error "Administrator approval was cancelled or the elevated acceptance process could not start: $($_.Exception.Message)"
    exit 1
  }
}

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$ProgressPreference = "SilentlyContinue"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir "..\.."))
$windowsOutput = Join-Path $repoRoot "outputs\windows"
if (-not $Installer) { $Installer = Join-Path $windowsOutput "TideTrace-Setup-x64.exe" }
if (-not $PortableZip) { $PortableZip = Join-Path $windowsOutput "TideTrace-Portable-x64.zip" }
if (-not $BuildInfo) { $BuildInfo = Join-Path $windowsOutput "windows-build-info.json" }
if (-not $EvidenceDir) { $EvidenceDir = Join-Path $repoRoot "outputs\windows-acceptance" }
$EvidenceDir = [System.IO.Path]::GetFullPath($EvidenceDir)
New-Item -ItemType Directory -Force -Path $EvidenceDir | Out-Null

$script:steps = @()
$script:cleanupPaths = @()
$script:ownedProcessIds = @()

function Add-Step {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][ValidateSet("passed", "failed", "not_tested")][string]$Status,
    [Parameter(Mandatory = $true)][string]$Detail,
    [object]$Data = $null
  )
  $script:steps += [pscustomobject]@{
    name = $Name
    status = $Status
    detail = $Detail
    data = $Data
    recordedAt = (Get-Date).ToUniversalTime().ToString("o")
  }
  Write-Host "[$Status] $Name - $Detail"
}

function Write-Utf8File([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText(
    $Path,
    $Text,
    (New-Object System.Text.UTF8Encoding -ArgumentList $false)
  )
}

function Get-FileSha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-Artifact([string]$Path, [string]$ExpectedSha256, [int64]$ExpectedBytes = 0) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Required artifact not found: $Path"
  }
  $item = Get-Item -LiteralPath $Path
  if ($ExpectedBytes -gt 0 -and $item.Length -ne $ExpectedBytes) {
    throw "Artifact size mismatch for $Path. Expected $ExpectedBytes, got $($item.Length)."
  }
  if ($ExpectedSha256) {
    $actual = Get-FileSha256 $Path
    if ($actual -ne $ExpectedSha256.ToLowerInvariant()) {
      throw "Artifact SHA-256 mismatch for $Path. Expected $ExpectedSha256, got $actual."
    }
  }
}

function Get-ProcessTree([int]$RootProcessId) {
  $all = @(Get-CimInstance Win32_Process)
  $seen = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$seen.Add($RootProcessId)
  $frontier = @($RootProcessId)
  $result = @()
  while ($frontier.Count -gt 0) {
    $next = @()
    foreach ($process in $all) {
      $parent = [int]$process.ParentProcessId
      $processId = [int]$process.ProcessId
      if ($frontier -contains $parent -and $seen.Add($processId)) {
        $result += [pscustomobject]@{
          ProcessId = $processId
          ParentProcessId = $parent
          Name = [string]$process.Name
        }
        $next += $processId
      }
    }
    $frontier = $next
  }
  return @($result)
}

function Get-ProcessMetrics([int[]]$ProcessIds) {
  $items = @()
  foreach ($processId in $ProcessIds) {
    try {
      $process = Get-Process -Id $processId -ErrorAction Stop
      $items += [pscustomobject]@{
        processId = $processId
        name = $process.ProcessName
        workingSetBytes = [int64]$process.WorkingSet64
        privateBytes = [int64]$process.PrivateMemorySize64
      }
    } catch {
      # A short-lived process may exit while metrics are collected.
    }
  }
  return @($items)
}

function Wait-ProcessIdsGone([int[]]$ProcessIds, [int]$TimeoutSeconds) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $alive = @($ProcessIds | Where-Object {
      Get-Process -Id $_ -ErrorAction SilentlyContinue
    })
    if ($alive.Count -eq 0) { return $true }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  return $false
}

function Stop-OwnedProcesses {
  foreach ($processId in @($script:ownedProcessIds | Select-Object -Unique)) {
    try {
      $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
      if ($process) { Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue }
    } catch {
      # Cleanup is best effort and limited to processes spawned by this test.
    }
  }
}

function Invoke-SilentInstaller([string]$Path, [string]$LogName) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Installer not found: $Path"
  }
  $log = Join-Path $EvidenceDir $LogName
  $arguments = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /LOG=`"$log`""
  $process = Start-Process -FilePath $Path -ArgumentList $arguments -PassThru -Wait
  if ($process.ExitCode -ne 0 -and $process.ExitCode -ne 3010) {
    throw "Installer failed with exit code $($process.ExitCode). See $log"
  }
  return [pscustomobject]@{
    path = $Path
    exitCode = $process.ExitCode
    log = $log
  }
}

function Start-AppAcceptance([string]$Executable, [string]$Label) {
  $app = $null
  $secondInstance = $null
  $knownProcessIds = @()
  $script:ownedProcessIds = @()
  $windowStatePath = Join-Path $env:LOCALAPPDATA "TideTrace\window-state.json"
  $desktopLogPath = Join-Path $env:LOCALAPPDATA "TideTrace\logs\desktop.log"
  $hadWindowState = Test-Path -LiteralPath $windowStatePath -PathType Leaf
  $originalWindowState = if ($hadWindowState) { Get-Content -LiteralPath $windowStatePath -Raw } else { $null }
  $previousDesktopLogBytes = if (Test-Path -LiteralPath $desktopLogPath -PathType Leaf) {
    [int64](Get-Item -LiteralPath $desktopLogPath).Length
  } else {
    [int64]0
  }
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $windowStatePath) | Out-Null
    $knownWindowState = [ordered]@{
      Left = 36
      Top = 36
      Width = 760
      Height = 440
      Maximized = $false
    } | ConvertTo-Json
    Write-Utf8File $windowStatePath ($knownWindowState + "`n")

    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $Executable -WorkingDirectory (Split-Path -Parent $Executable) -PassThru
    $health = $null
    $port = 0
    $nodeProcessId = 0

    for ($attempt = 0; $attempt -lt 240; $attempt += 1) {
      $app.Refresh()
      if ($app.HasExited) {
        throw "TideTrace exited before becoming ready (exit code $($app.ExitCode))."
      }
      $tree = @(Get-ProcessTree $app.Id)
      $knownProcessIds = @($app.Id) + @($tree | ForEach-Object { $_.ProcessId })
      $script:ownedProcessIds += $knownProcessIds
      $node = $tree | Where-Object { $_.Name -ieq "node.exe" } | Select-Object -First 1
      if ($node) {
        $nodeProcessId = [int]$node.ProcessId
        $listener = Get-NetTCPConnection -State Listen -OwningProcess $nodeProcessId -ErrorAction SilentlyContinue |
          Where-Object { $_.LocalAddress -in @("127.0.0.1", "::1") } |
          Select-Object -First 1
        if ($listener) { $port = [int]$listener.LocalPort }
      }
      if ($port -gt 0) {
        try {
          $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2
          if ($health -and [int]$health.workerConnections -gt 0) { break }
        } catch {
          $health = $null
        }
      }
      Start-Sleep -Milliseconds 500
    }
    $stopwatch.Stop()
    if (-not $health -or [int]$health.workerConnections -le 0) {
      throw "TideTrace did not reach a healthy Node service and connected visual Worker within 120 seconds."
    }
    if ([string]$health.activeModel -ne "dinov2-small-onnx") {
      throw "TideTrace desktop reported active model '$($health.activeModel)' instead of dinov2-small-onnx."
    }

    $secondInstance = Start-Process -FilePath $Executable `
      -WorkingDirectory (Split-Path -Parent $Executable) -PassThru
    if (-not $secondInstance.WaitForExit(15000)) {
      throw "A second TideTrace launch did not exit and activate the existing single instance within 15 seconds."
    }
    if ($secondInstance.ExitCode -ne 0) {
      throw "A second TideTrace launch exited with code $($secondInstance.ExitCode) instead of activating the existing instance."
    }
    Start-Sleep -Milliseconds 500
    $app.Refresh()
    if ($app.HasExited) {
      throw "The original TideTrace instance exited after a second launch attempted to activate it."
    }
    $secondInstance.Dispose()
    $secondInstance = $null

    Start-Sleep -Seconds 2
    $tree = @(Get-ProcessTree $app.Id)
    $knownProcessIds = @($app.Id) + @($tree | ForEach-Object { $_.ProcessId })
    $metrics = @(Get-ProcessMetrics $knownProcessIds)
    $totalWorkingSet = [int64](($metrics | Measure-Object workingSetBytes -Sum).Sum)
    $healthSnapshot = [pscustomobject]@{
      workerConnections = [int]$health.workerConnections
      activeModel = [string]$health.activeModel
      apiVersion = [string]$health.version
    }

    $closeRequested = $app.CloseMainWindow()
    if (-not $closeRequested) {
      throw "TideTrace did not expose a main window that could be closed."
    }
    if (-not $app.WaitForExit(20000)) {
      throw "TideTrace did not exit within 20 seconds after its main window was closed."
    }
    if (-not (Wait-ProcessIdsGone $knownProcessIds 15)) {
      throw "TideTrace child processes remained alive after the desktop window closed."
    }
    $script:ownedProcessIds = @()

    if (-not (Test-Path -LiteralPath $desktopLogPath -PathType Leaf)) {
      throw "TideTrace closed without writing the expected diagnostic log."
    }
    $logFile = Get-Item -LiteralPath $desktopLogPath
    if ($logFile.Length -le $previousDesktopLogBytes) {
      throw "TideTrace closed without appending shutdown diagnostics; graceful shutdown could not be verified."
    }
    $appendedByteCount = [int]($logFile.Length - $previousDesktopLogBytes)
    $appendedLogBytes = New-Object byte[] $appendedByteCount
    $logStream = [System.IO.File]::Open(
      $desktopLogPath,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      [System.IO.FileShare]::ReadWrite
    )
    try {
      [void]$logStream.Seek($previousDesktopLogBytes, [System.IO.SeekOrigin]::Begin)
      $bytesRead = 0
      while ($bytesRead -lt $appendedLogBytes.Length) {
        $read = $logStream.Read($appendedLogBytes, $bytesRead, $appendedLogBytes.Length - $bytesRead)
        if ($read -le 0) { break }
        $bytesRead += $read
      }
      if ($bytesRead -ne $appendedLogBytes.Length) {
        throw "Could not read the complete shutdown diagnostic log."
      }
    } finally {
      $logStream.Dispose()
    }
    $appendedLog = [System.Text.Encoding]::UTF8.GetString($appendedLogBytes)
    if (-not $appendedLog.Contains("server_shutdown_graceful")) {
      throw "TideTrace did not complete the local graceful SQLite/server shutdown before process cleanup."
    }

    $savedWindowState = Get-Content -LiteralPath $windowStatePath -Raw | ConvertFrom-Json
    if ([int]$savedWindowState.Width -ne 760 -or [int]$savedWindowState.Height -ne 440) {
      throw "TideTrace did not restore and save the supplied window dimensions (got $($savedWindowState.Width)x$($savedWindowState.Height))."
    }

    return [pscustomobject]@{
      label = $Label
      launchAndModelReadyMs = [int64]$stopwatch.ElapsedMilliseconds
      port = $port
      nodeProcessId = $nodeProcessId
      health = $healthSnapshot
      processMetrics = $metrics
      totalWorkingSetBytes = $totalWorkingSet
      childProcessesStopped = $true
      gracefulServerShutdown = $true
      singleInstanceActivatedExisting = $true
      windowStateMemory = $true
    }
  } catch {
    if ($secondInstance) {
      try {
        if (-not $secondInstance.HasExited) { $secondInstance.Kill() }
      } catch {
        # Best-effort cleanup of the second launch created by this test.
      }
    }
    if ($app) {
      $tree = @(Get-ProcessTree $app.Id)
      $script:ownedProcessIds += @($app.Id) + @($tree | ForEach-Object { $_.ProcessId })
      Stop-OwnedProcesses
    }
    $script:ownedProcessIds = @()
    throw
  } finally {
    if ($secondInstance) {
      try {
        if (-not $secondInstance.HasExited) { $secondInstance.Kill() }
      } catch {
        # Best-effort cleanup of the second launch created by this test.
      }
    }
    if ($hadWindowState) {
      Write-Utf8File $windowStatePath $originalWindowState
    } elseif (Test-Path -LiteralPath $windowStatePath) {
      Remove-Item -LiteralPath $windowStatePath -Force -ErrorAction SilentlyContinue
    }
  }
}

function Copy-SafeDiagnosticLog([string]$Label) {
  $log = Join-Path $env:LOCALAPPDATA "TideTrace\logs\desktop.log"
  if (-not (Test-Path -LiteralPath $log -PathType Leaf)) { return }
  $target = Join-Path $EvidenceDir "$Label-desktop.log"
  Copy-Item -LiteralPath $log -Destination $target -Force
}

$fatalError = $null
$build = $null
$programFiles64 = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$systemScalePercent = 0
$script:acceptanceMarkerPath = ""
try {
  if ($env:OS -ne "Windows_NT" -or -not [Environment]::Is64BitOperatingSystem) {
    throw "This acceptance tool must run on 64-bit Windows 10 or 11."
  }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run acceptance-windows.cmd, which requests administrator approval before testing install and uninstall."
  }
  if ($SkipInstaller -and $SkipPortable) {
    throw "SkipInstaller and SkipPortable cannot both be specified."
  }

  $installRoot = Join-Path $programFiles64 "TideTrace"
  $userRoot = Join-Path $env:LOCALAPPDATA "TideTrace"
  $dataRoot = Join-Path $userRoot "data"
  $markerPath = Join-Path $dataRoot ".tidetrace-acceptance-$([guid]::NewGuid().ToString('N')).marker"
  $markerValue = [guid]::NewGuid().ToString("N")
  $script:acceptanceMarkerPath = $markerPath

  $externalRuntimes = @(
    Get-Command -Name @("node.exe", "python.exe", "node", "python") -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty Source -Unique
  )
  if ($externalRuntimes.Count -eq 0) {
    Add-Step "no_external_node_or_python" "passed" `
      "No Node.js or Python executable was discoverable on PATH before the acceptance run."
  } else {
    Add-Step "no_external_node_or_python" "not_tested" `
      "Node.js or Python was discoverable on PATH; use a clean Windows VM without either runtime to prove independence." `
      ([pscustomobject]@{ executables = $externalRuntimes })
  }

  $hostCoversChineseUser = (
    $env:USERNAME -match "[^\x00-\x7F]" -and
    $programFiles64.Contains(" ")
  )
  Add-Step "chinese_username_and_spaced_install_path" `
    ($(if ($hostCoversChineseUser) { "passed" } else { "not_tested" })) `
    "The current acceptance host must have a non-ASCII username and install into a path containing a space to cover this case."

  $windowMetrics = Get-ItemProperty -LiteralPath "HKCU:\Control Panel\Desktop\WindowMetrics" `
    -Name "AppliedDPI" -ErrorAction SilentlyContinue
  $appliedDpi = if (
    $windowMetrics -and
    $windowMetrics.PSObject.Properties.Name -contains "AppliedDPI"
  ) { $windowMetrics.AppliedDPI } else { $null }
  $systemScalePercent = if ($appliedDpi) { [int][math]::Round(([double]$appliedDpi / 96.0) * 100) } else { 0 }
  if ($ExpectedScalePercent -eq 0) {
    Add-Step "declared_windows_scale" "not_tested" `
      "Pass -ExpectedScalePercent 125 or 150 on each required Windows scale run." `
      ([pscustomobject]@{ observedScalePercent = $systemScalePercent })
  } elseif ($systemScalePercent -eq $ExpectedScalePercent) {
    Add-Step "declared_windows_scale" "passed" `
      "Observed Windows desktop scale matches the requested $ExpectedScalePercent percent." `
      ([pscustomobject]@{ observedScalePercent = $systemScalePercent })
  } else {
    Add-Step "declared_windows_scale" "failed" `
      "Requested $ExpectedScalePercent percent but Windows reports $systemScalePercent percent." `
      ([pscustomobject]@{ observedScalePercent = $systemScalePercent })
  }

  if ($RequireOffline) {
    $physicalUp = @(Get-NetAdapter -Physical -ErrorAction Stop | Where-Object { $_.Status -eq "Up" })
    Add-Step "offline_network_condition" ($(if ($physicalUp.Count -eq 0) { "passed" } else { "failed" })) `
      "Physical adapters in Up state: $($physicalUp.Count). Disconnect them before an offline acceptance run." `
      ([pscustomobject]@{ physicalAdaptersUp = $physicalUp.Count })
  } else {
    Add-Step "offline_network_condition" "not_tested" `
      "Use -RequireOffline after physically disconnecting all non-loopback network adapters."
  }

  $verifiedArtifacts = @{}
  if (Test-Path -LiteralPath $BuildInfo -PathType Leaf) {
    $build = Get-Content -LiteralPath $BuildInfo -Raw | ConvertFrom-Json
    if ([int]$build.schemaVersion -ne 1 -or [string]$build.product -ne "TideTrace") {
      throw "windows-build-info.json does not identify a TideTrace schemaVersion 1 build."
    }
    if (@($build.artifacts).Count -eq 0) {
      throw "windows-build-info.json does not list any release artifacts."
    }
    $artifactChecks = @()
    foreach ($artifact in @($build.artifacts)) {
      $artifactFile = [string]$artifact.file
      if (-not $artifactFile -or $artifactFile -ne [System.IO.Path]::GetFileName($artifactFile)) {
        throw "windows-build-info.json contains an unsafe artifact file name: $artifactFile"
      }
      if ([string]$artifact.sha256 -notmatch '^[0-9a-fA-F]{64}$' -or [int64]$artifact.bytes -le 0) {
        throw "windows-build-info.json contains invalid size or SHA-256 metadata for $artifactFile."
      }
      $artifactPath = Join-Path (Split-Path -Parent $BuildInfo) $artifactFile
      Assert-Artifact $artifactPath ([string]$artifact.sha256) ([int64]$artifact.bytes)
      $verifiedArtifacts[$artifactFile] = [pscustomobject]@{
        path = $artifactPath
        bytes = [int64]$artifact.bytes
        sha256 = [string]$artifact.sha256
      }
      $artifactChecks += [pscustomobject]@{
        file = $artifactFile
        bytes = [int64]$artifact.bytes
        sha256 = [string]$artifact.sha256
      }
    }
    Add-Step "build_manifest_and_hashes" "passed" "All artifacts listed in windows-build-info.json match size and SHA-256." $artifactChecks
  } else {
    Add-Step "build_manifest_and_hashes" "not_tested" "windows-build-info.json was not found; explicit artifact hashes could not be verified."
  }

  $requiredReleaseFiles = @()
  if (-not $SkipInstaller) { $requiredReleaseFiles += "TideTrace-Setup-x64.exe" }
  if (-not $SkipPortable) { $requiredReleaseFiles += "TideTrace-Portable-x64.zip" }
  $selectedArtifactChecks = @()
  foreach ($requiredFile in $requiredReleaseFiles) {
    if (-not $verifiedArtifacts.ContainsKey($requiredFile)) {
      throw "No matching verified artifact named $requiredFile is available from windows-build-info.json. Acceptance was stopped before running an unverified package."
    }
    $selectedPath = if ($requiredFile -eq "TideTrace-Setup-x64.exe") {
      [System.IO.Path]::GetFullPath($Installer)
    } else {
      [System.IO.Path]::GetFullPath($PortableZip)
    }
    if ([System.IO.Path]::GetFileName($selectedPath) -ne $requiredFile) {
      throw "The selected $selectedPath does not have the pinned release filename $requiredFile."
    }
    $manifestArtifact = $verifiedArtifacts[$requiredFile]
    Assert-Artifact $selectedPath $manifestArtifact.sha256 $manifestArtifact.bytes
    $selectedArtifactChecks += [pscustomobject]@{
      file = $requiredFile
      path = $selectedPath
      bytes = $manifestArtifact.bytes
      sha256 = $manifestArtifact.sha256
    }
  }
  if ($requiredReleaseFiles.Count -gt 0) {
    Add-Step "selected_artifacts_traceable" "passed" `
      "Every exact package path selected for execution matches its size and SHA-256 entry in windows-build-info.json." `
      $selectedArtifactChecks
  }

  if (-not $SkipInstaller) {
    if (Test-Path -LiteralPath $installRoot) {
      throw "An existing TideTrace installation was found at $installRoot. Run installer acceptance on a clean Windows VM."
    }

    if ($PreviousInstaller) {
      if ($PreviousSha256 -notmatch '^[0-9a-fA-F]{64}$') {
        throw "When -PreviousInstaller is supplied, -PreviousSha256 is required so the upgrade baseline is traceable."
      }
      Assert-Artifact ([System.IO.Path]::GetFullPath($PreviousInstaller)) $PreviousSha256
      $previous = Invoke-SilentInstaller ([System.IO.Path]::GetFullPath($PreviousInstaller)) "previous-install.log"
      $previousExe = Join-Path $installRoot "TideTrace.exe"
      if (-not (Test-Path -LiteralPath $previousExe)) { throw "Previous installer did not install TideTrace.exe." }
      Add-Step "previous_version_install" "passed" "Previous package installed successfully." $previous
    }

    New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
    Write-Utf8File $markerPath $markerValue

    $installResult = Invoke-SilentInstaller ([System.IO.Path]::GetFullPath($Installer)) "install.log"
    $installedExe = Join-Path $installRoot "TideTrace.exe"
    if (-not (Test-Path -LiteralPath $installedExe -PathType Leaf)) {
      throw "Installer completed without creating $installedExe."
    }
    Add-Step "installer" "passed" "Silent installer completed and created the desktop executable." $installResult

    $shortcutRoots = @(
      [Environment]::GetFolderPath("CommonDesktopDirectory"),
      [Environment]::GetFolderPath("Desktop"),
      [Environment]::GetFolderPath("CommonPrograms"),
      [Environment]::GetFolderPath("Programs")
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
    $shortcuts = @()
    foreach ($shortcutRoot in $shortcutRoots) {
      $shortcuts += @(Get-ChildItem -LiteralPath $shortcutRoot -Filter "TideTrace.lnk" -Recurse -ErrorAction SilentlyContinue)
    }
    Add-Step "shortcuts" ($(if ($shortcuts.Count -ge 2) { "passed" } else { "failed" })) `
      "Found $($shortcuts.Count) TideTrace shortcuts." `
      ([pscustomobject]@{ count = $shortcuts.Count })

    $desktopResult = Start-AppAcceptance $installedExe "installed"
    Add-Step "desktop_launch_and_worker" "passed" `
      "Installed desktop reached a connected packaged Worker, passed single-instance/window-state checks, and closed cleanly." $desktopResult
    Copy-SafeDiagnosticLog "installed"
    if (-not (Test-Path -LiteralPath $markerPath) -or (Get-Content -LiteralPath $markerPath -Raw).Trim() -ne $markerValue) {
      throw "User data marker changed during installed application startup."
    }

    if ($ImagePath) {
      $resolvedImage = [System.IO.Path]::GetFullPath($ImagePath)
      $realOutput = Join-Path $EvidenceDir "real-inference.json"
      $pythonExe = Join-Path $installRoot "runtime\python\python.exe"
      $acceptanceScript = Join-Path $installRoot "runtime\worker\acceptance.py"
      $modelPath = Join-Path $installRoot "runtime\models\dinov2-small.onnx"
      & $pythonExe $acceptanceScript --model $modelPath --images $resolvedImage --output $realOutput
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $realOutput)) {
        throw "Real-image ONNX acceptance failed with exit code $LASTEXITCODE."
      }
      $inference = Get-Content -LiteralPath $realOutput -Raw | ConvertFrom-Json
      if (
        -not $inference.passed -or
        -not $inference.noCallerSuppliedVectors -or
        [string]$inference.evidenceKind -ne "real_image_onnxruntime_inference" -or
        @($inference.images).Count -eq 0 -or
        [string]$inference.model.sha256 -ne [string]$build.modelSha256
      ) {
        throw "Real-image inference report is incomplete or does not match the build's pinned model SHA-256."
      }
      Add-Step "real_model_inference" "passed" "Pinned ONNX model processed the supplied real image bytes." ([pscustomobject]@{
        report = $realOutput
        modelSha256 = [string]$inference.model.sha256
        imageCount = @($inference.images).Count
        firstImageSha256 = [string]$inference.images[0].sha256
        firstInferenceMs = $inference.images[0].inferenceMs
      })
    } else {
      Add-Step "real_model_inference" "not_tested" "Supply -ImagePath with a real photograph to execute the pinned model on image bytes."
    }

    if (-not $PreviousInstaller) {
      $repairResult = Invoke-SilentInstaller ([System.IO.Path]::GetFullPath($Installer)) "repair-reinstall.log"
      Add-Step "repair_reinstall" "passed" "Reinstalling the package completed as the same-version upgrade check." $repairResult
    }
    if (-not (Test-Path -LiteralPath $markerPath) -or (Get-Content -LiteralPath $markerPath -Raw).Trim() -ne $markerValue) {
      throw "User data marker changed during install/upgrade."
    }
    Add-Step "upgrade_preserves_user_data" "passed" "The unique marker under LOCALAPPDATA survived installer replacement."

    $uninstaller = Join-Path $installRoot "unins000.exe"
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
      throw "Inno Setup uninstaller was not found at $uninstaller."
    }
    $uninstallLog = Join-Path $EvidenceDir "uninstall.log"
    $uninstall = Start-Process -FilePath $uninstaller `
      -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=`"$uninstallLog`"" -PassThru -Wait
    if ($uninstall.ExitCode -ne 0) { throw "Uninstaller failed with exit code $($uninstall.ExitCode)." }
    $uninstallDeadline = (Get-Date).AddSeconds(60)
    while ((Test-Path -LiteralPath $installedExe) -and (Get-Date) -lt $uninstallDeadline) {
      Start-Sleep -Milliseconds 250
    }
    if (Test-Path -LiteralPath $installedExe) { throw "Installed executable remained after uninstall." }
    if (-not (Test-Path -LiteralPath $markerPath) -or (Get-Content -LiteralPath $markerPath -Raw).Trim() -ne $markerValue) {
      throw "Uninstaller did not preserve the user data marker."
    }
    Add-Step "uninstall_preserves_user_data" "passed" "Uninstaller removed the program while retaining LOCALAPPDATA user data."
    Remove-Item -LiteralPath $markerPath -Force
    $script:acceptanceMarkerPath = ""
  }

  if (-not $SkipPortable) {
    $portablePath = [System.IO.Path]::GetFullPath($PortableZip)
    if (-not (Test-Path -LiteralPath $portablePath -PathType Leaf)) {
      throw "Portable ZIP not found: $portablePath"
    }
    $portableTemp = Join-Path $env:TEMP "TideTrace-Acceptance-$([guid]::NewGuid().ToString('N'))"
    $script:cleanupPaths += $portableTemp
    New-Item -ItemType Directory -Force -Path $portableTemp | Out-Null
    Expand-Archive -LiteralPath $portablePath -DestinationPath $portableTemp -Force
    $portableExe = Join-Path $portableTemp "TideTrace.exe"
    if (-not (Test-Path -LiteralPath $portableExe -PathType Leaf)) {
      throw "Portable ZIP did not contain TideTrace.exe at its root."
    }
    Add-Step "portable_extract" "passed" "Portable ZIP extracted and contains TideTrace.exe."
    $portableResult = Start-AppAcceptance $portableExe "portable"
    Add-Step "portable_launch_and_worker" "passed" `
      "Portable desktop reached a connected packaged Worker, passed single-instance/window-state checks, and closed cleanly." $portableResult
    Copy-SafeDiagnosticLog "portable"
  }
} catch {
  $fatalError = $_.Exception.Message
  Add-Step "fatal_error" "failed" $fatalError
  Stop-OwnedProcesses
} finally {
  if ($script:acceptanceMarkerPath -and (Test-Path -LiteralPath $script:acceptanceMarkerPath -PathType Leaf)) {
    Remove-Item -LiteralPath $script:acceptanceMarkerPath -Force -ErrorAction SilentlyContinue
  }
  foreach ($path in $script:cleanupPaths) {
    if ($path -and (Test-Path -LiteralPath $path)) {
      Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

$failedCount = @($script:steps | Where-Object { $_.status -eq "failed" }).Count
$untestedCount = @($script:steps | Where-Object { $_.status -eq "not_tested" }).Count
$overallStatus = if ($failedCount -gt 0) { "failed" } elseif ($untestedCount -gt 0) { "incomplete" } else { "passed" }
$osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
$reportVersion = if ($build) { [string]$build.version } else { "unknown" }
$hostOsCaption = if ($osInfo) { [string]$osInfo.Caption } else { "unknown" }
$hostOsBuild = if ($osInfo) { [string]$osInfo.BuildNumber } else { "unknown" }
$expectedScaleReport = if ($ExpectedScalePercent -gt 0) { $ExpectedScalePercent } else { $null }
$signedReport = if ($build) { [bool]$build.authenticodeSigned } else { $null }
$toolSha256 = Get-FileSha256 $PSCommandPath
$primaryResolution = "unknown"
try {
  Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
  $primaryBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $primaryResolution = "$($primaryBounds.Width)x$($primaryBounds.Height)"
} catch {
  # Resolution is diagnostic metadata and must not hide acceptance results.
}
$report = [ordered]@{
  schemaVersion = "tidetrace-windows-acceptance-v1"
  product = "TideTrace"
  version = $reportVersion
  status = $overallStatus
  finishedAt = (Get-Date).ToUniversalTime().ToString("o")
  acceptanceToolSha256 = $toolSha256
  host = [ordered]@{
    os = [System.Environment]::OSVersion.VersionString
    osCaption = $hostOsCaption
    osBuildNumber = $hostOsBuild
    architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    userNameHasNonAscii = $env:USERNAME -match "[^\x00-\x7F]"
    userNameLength = $env:USERNAME.Length
    userProfileContainsSpace = $env:USERPROFILE.Contains(" ")
    programFilesContainsSpace = $programFiles64.Contains(" ")
    primaryResolution = $primaryResolution
    observedScalePercent = $systemScalePercent
  }
  expectedScalePercent = $expectedScaleReport
  signed = $signedReport
  fatalError = $fatalError
  steps = $script:steps
  limitation = "This report covers the named local artifacts and host only. A passed single-host run still does not replace both Windows 10 and 11 hosts, the 1366x768/1920x1080/2K matrix, visual DPI review, a 90-item physical blind test, Authenticode validation, or real phone/iPad testing."
}
$reportPath = Join-Path $EvidenceDir "windows-acceptance-report.json"
$reportJson = $report | ConvertTo-Json -Depth 12
Write-Utf8File $reportPath ($reportJson + "`n")
Write-Host "Windows acceptance report: $reportPath"
Write-Host "Overall status: $overallStatus"

if ($failedCount -gt 0) { exit 1 }
if ($untestedCount -gt 0) { exit 2 }
exit 0
