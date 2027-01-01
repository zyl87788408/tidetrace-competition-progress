param(
  [switch]$NoAutoStart
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$localData = Join-Path $repoRoot "local-data"
$logDir = Join-Path $localData "logs"
New-Item -ItemType Directory -Force -Path $localData, $logDir | Out-Null
$script:serverProcess = $null
$script:workerProcess = $null
$script:selectedPort = 8787

function New-LaunchKey {
  # Windows PowerShell 5.1 targets .NET Framework, which does not expose the
  # newer static RandomNumberGenerator.GetBytes(int) overload.
  $bytes = New-Object byte[] 48
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes).Replace("+", "-").Replace("/", "_").TrimEnd("=")
}

$script:launchKey = New-LaunchKey

$form = New-Object System.Windows.Forms.Form
$form.Text = "TideTrace｜拾证 — Windows 本地视觉版"
$form.Size = New-Object System.Drawing.Size(920, 720)
$form.MinimumSize = New-Object System.Drawing.Size(780, 620)
$form.StartPosition = "CenterScreen"
$form.BackColor = [System.Drawing.Color]::FromArgb(242, 246, 244)

$title = New-Object System.Windows.Forms.Label
$title.Text = "TideTrace｜拾证"
$title.Font = New-Object System.Drawing.Font("Segoe UI", 22, [System.Drawing.FontStyle]::Bold)
$title.ForeColor = [System.Drawing.Color]::FromArgb(7, 28, 44)
$title.Location = New-Object System.Drawing.Point(24, 18)
$title.Size = New-Object System.Drawing.Size(520, 44)
$form.Controls.Add($title)

$subtitle = New-Object System.Windows.Forms.Label
$subtitle.Text = "本地网站、离线采集、DINOv2 ONNX Worker 与真实推理验收"
$subtitle.ForeColor = [System.Drawing.Color]::FromArgb(96, 119, 128)
$subtitle.Location = New-Object System.Drawing.Point(27, 62)
$subtitle.Size = New-Object System.Drawing.Size(620, 24)
$form.Controls.Add($subtitle)

$statusBadge = New-Object System.Windows.Forms.Label
$statusBadge.Text = "尚未启动"
$statusBadge.TextAlign = "MiddleCenter"
$statusBadge.Font = New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)
$statusBadge.BackColor = [System.Drawing.Color]::FromArgb(223, 244, 241)
$statusBadge.ForeColor = [System.Drawing.Color]::FromArgb(13, 141, 150)
$statusBadge.Location = New-Object System.Drawing.Point(690, 24)
$statusBadge.Size = New-Object System.Drawing.Size(196, 34)
$form.Controls.Add($statusBadge)

$checksBox = New-Object System.Windows.Forms.TextBox
$checksBox.Multiline = $true
$checksBox.ReadOnly = $true
$checksBox.ScrollBars = "Vertical"
$checksBox.Font = New-Object System.Drawing.Font("Consolas", 10)
$checksBox.Location = New-Object System.Drawing.Point(27, 100)
$checksBox.Size = New-Object System.Drawing.Size(858, 112)
$checksBox.BackColor = [System.Drawing.Color]::White
$form.Controls.Add($checksBox)

$buttonPanel = New-Object System.Windows.Forms.FlowLayoutPanel
$buttonPanel.Location = New-Object System.Drawing.Point(27, 226)
$buttonPanel.Size = New-Object System.Drawing.Size(858, 54)
$buttonPanel.WrapContents = $false
$form.Controls.Add($buttonPanel)

function New-Button([string]$Text, [int]$Width) {
  $button = New-Object System.Windows.Forms.Button
  $button.Text = $Text
  $button.Width = $Width
  $button.Height = 38
  $button.Margin = New-Object System.Windows.Forms.Padding(0, 0, 9, 0)
  $button.FlatStyle = "Flat"
  $button.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(212, 223, 220)
  $button.BackColor = [System.Drawing.Color]::White
  $button.Cursor = [System.Windows.Forms.Cursors]::Hand
  $buttonPanel.Controls.Add($button)
  return $button
}

$startButton = New-Button "一键启动" 118
$startButton.BackColor = [System.Drawing.Color]::FromArgb(13, 141, 150)
$startButton.ForeColor = [System.Drawing.Color]::White
$importButton = New-Button "导入本地模型" 130
$acceptButton = New-Button "真实图片验收" 130
$browserButton = New-Button "打开网站" 104
$folderButton = New-Button "数据与日志" 112
$stopButton = New-Button "停止本地服务" 130

$logLabel = New-Object System.Windows.Forms.Label
$logLabel.Text = "状态与错误诊断（不显示令牌或密码）"
$logLabel.ForeColor = [System.Drawing.Color]::FromArgb(96, 119, 128)
$logLabel.Location = New-Object System.Drawing.Point(27, 288)
$logLabel.Size = New-Object System.Drawing.Size(500, 22)
$form.Controls.Add($logLabel)

$logBox = New-Object System.Windows.Forms.TextBox
$logBox.Multiline = $true
$logBox.ReadOnly = $true
$logBox.ScrollBars = "Vertical"
$logBox.Font = New-Object System.Drawing.Font("Consolas", 9)
$logBox.Location = New-Object System.Drawing.Point(27, 314)
$logBox.Size = New-Object System.Drawing.Size(858, 320)
$logBox.BackColor = [System.Drawing.Color]::FromArgb(7, 28, 44)
$logBox.ForeColor = [System.Drawing.Color]::FromArgb(216, 232, 235)
$form.Controls.Add($logBox)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000

function Add-GuiLog([string]$Message) {
  $stamp = Get-Date -Format "HH:mm:ss"
  $logBox.AppendText("[$stamp] $Message`r`n")
}

function Set-Badge([string]$Text, [string]$Tone = "neutral") {
  $statusBadge.Text = $Text
  switch ($Tone) {
    "ok" { $statusBadge.BackColor = [System.Drawing.Color]::FromArgb(223, 241, 233); $statusBadge.ForeColor = [System.Drawing.Color]::FromArgb(25, 112, 91) }
    "error" { $statusBadge.BackColor = [System.Drawing.Color]::FromArgb(249, 229, 227); $statusBadge.ForeColor = [System.Drawing.Color]::FromArgb(168, 59, 59) }
    default { $statusBadge.BackColor = [System.Drawing.Color]::FromArgb(223, 244, 241); $statusBadge.ForeColor = [System.Drawing.Color]::FromArgb(13, 141, 150) }
  }
  $form.Refresh()
}

function Quote-Arg([string]$Value) {
  return '"' + $Value.Replace('"', '\"') + '"'
}

function Invoke-LoggedProcess([string]$FilePath, [string]$Arguments, [string]$LogName) {
  $out = Join-Path $logDir "$LogName.stdout.log"
  $err = Join-Path $logDir "$LogName.stderr.log"
  $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -WorkingDirectory $repoRoot -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -Wait
  if ($process.ExitCode -ne 0) {
    $tail = ""
    foreach ($path in @($err, $out)) {
      if (Test-Path $path) {
        $lines = Get-Content $path -Tail 12 -ErrorAction SilentlyContinue
        if ($lines) { $tail += ($lines -join "`n") + "`n" }
      }
    }
    throw "$LogName failed (exit $($process.ExitCode)).`n$tail"
  }
}

function Get-FreePort {
  for ($port = 8787; $port -le 8797; $port += 1) {
    $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    if (-not $listener) { return $port }
  }
  throw "端口 8787–8797 均被占用。请关闭占用端口的程序后重试。"
}

function Get-Health {
  try {
    return Invoke-RestMethod -Uri "http://127.0.0.1:$script:selectedPort/api/health" -TimeoutSec 2
  } catch {
    return $null
  }
}

function Test-Prerequisites {
  $node = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $node) { throw "未找到 Node.js 22.5+。请从 nodejs.org 安装 LTS 版本后重试。" }
  $nodeVersion = (& $node.Source --version).Trim()
  if ($nodeVersion -notmatch '^v(\d+)\.(\d+)\.') { throw "无法识别 Node.js 版本：$nodeVersion" }
  $nodeMajor = [int]$Matches[1]
  $nodeMinor = [int]$Matches[2]
  if ($nodeMajor -lt 22 -or ($nodeMajor -eq 22 -and $nodeMinor -lt 5)) {
    throw "需要 Node.js 22.5 或更高版本，当前为 $nodeVersion。"
  }

  $python = Get-Command python.exe -ErrorAction SilentlyContinue
  if (-not $python) { $python = Get-Command py.exe -ErrorAction SilentlyContinue }
  if (-not $python) { throw "未找到 Python 3.10–3.12。请从 python.org 安装并勾选 Add python.exe to PATH。" }
  $pythonVersion = ((& $python.Source --version 2>&1) | Out-String).Trim()
  if ($pythonVersion -notmatch 'Python\s+(\d+)\.(\d+)\.') {
    throw "无法识别 Python 版本：$pythonVersion"
  }
  $pythonMajor = [int]$Matches[1]
  $pythonMinor = [int]$Matches[2]
  if ($pythonMajor -ne 3 -or $pythonMinor -lt 10 -or $pythonMinor -gt 12) {
    throw "需要 Python 3.10–3.12，当前为 $pythonVersion。"
  }

  $drive = New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($repoRoot))
  $freeMb = [math]::Round($drive.AvailableFreeSpace / 1MB)
  if ($freeMb -lt 650) { throw "磁盘可用空间仅 ${freeMb} MiB；首次准备依赖和模型至少需要约 650 MiB。" }
  $checksBox.Text = "环境检查`r`nNode.js: $nodeVersion`r`nPython: $pythonVersion ($($python.Source))`r`n仓库所在磁盘可用: $freeMb MiB`r`n模型目录: $PSScriptRoot\models"
  return $node.Source
}

function Write-LocalWorkerConfig {
  $privateConfig = Join-Path $localData "worker-config.json"
  $workerConfig = Join-Path $PSScriptRoot "worker-config.json"
  if (-not (Test-Path $privateConfig)) { throw "本地 worker-config.json 未生成。" }
  $config = Get-Content $privateConfig -Raw | ConvertFrom-Json
  $config.serverUrl = "http://127.0.0.1:$script:selectedPort"
  $json = $config | ConvertTo-Json -Depth 8
  [System.IO.File]::WriteAllText($workerConfig, $json + "`r`n", (New-Object System.Text.UTF8Encoding -ArgumentList $false))
}

function Start-TideTrace {
  if ($script:serverProcess -and -not $script:serverProcess.HasExited) {
    $existingHealth = Get-Health
    if ($existingHealth -and [int]$existingHealth.workerConnections -gt 0) {
      Add-GuiLog "本地网站与视觉 Worker 已在运行，不重复启动。"
      Open-LocalSite
      return
    }
  }
  $startButton.Enabled = $false
  Set-Badge "正在检查" "neutral"
  try {
    $nodePath = Test-Prerequisites
    $script:selectedPort = Get-FreePort
    $script:launchKey = New-LaunchKey
    Add-GuiLog "初始化独立本地数据目录（不修改任何既有项目）。"
    Invoke-LoggedProcess $nodePath ((Quote-Arg (Join-Path $repoRoot "scripts\setup.mjs")) + " --data-dir " + (Quote-Arg $localData) + " --project-name `"TideTrace Windows 本地档案`"") "setup"
    Write-LocalWorkerConfig

    Add-GuiLog "启动本地 TideTrace 网站。"
    $env:TIDETRACE_DATA_DIR = $localData
    $env:PORT = "$script:selectedPort"
    $env:HOST = "127.0.0.1"
    $env:TIDETRACE_LOCAL_LAUNCH_KEY = $script:launchKey
    try {
      $script:serverProcess = Start-Process -FilePath $nodePath -ArgumentList (Quote-Arg (Join-Path $repoRoot "src\server.mjs")) -WorkingDirectory $repoRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir "server.stdout.log") -RedirectStandardError (Join-Path $logDir "server.stderr.log") -PassThru
    } finally {
      Remove-Item Env:TIDETRACE_DATA_DIR -ErrorAction SilentlyContinue
      Remove-Item Env:PORT -ErrorAction SilentlyContinue
      Remove-Item Env:HOST -ErrorAction SilentlyContinue
      Remove-Item Env:TIDETRACE_LOCAL_LAUNCH_KEY -ErrorAction SilentlyContinue
    }
    $ready = $false
    for ($attempt = 0; $attempt -lt 20; $attempt += 1) {
      Start-Sleep -Milliseconds 500
      if (Get-Health) { $ready = $true; break }
    }
    if (-not $ready) { throw "本地网站未在 10 秒内响应，请查看 server.stderr.log。" }

    Set-Badge "准备模型与依赖"
    Add-GuiLog "首次运行会创建隔离 Python 环境、安装推理依赖并下载/校验 88.5 MB 模型。"
    $prepareArgs = "-NoProfile -ExecutionPolicy Bypass -File " + (Quote-Arg (Join-Path $PSScriptRoot "start.ps1")) + " -Check"
    Invoke-LoggedProcess "powershell.exe" $prepareArgs "worker-prepare"

    Add-GuiLog "启动本地视觉 Worker。"
    $workerPython = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
    if (-not (Test-Path $workerPython)) { throw "视觉 Worker 的隔离 Python 环境未生成。" }
    $workerArgs = (Quote-Arg (Join-Path $PSScriptRoot "worker.py")) + " --config " + (Quote-Arg (Join-Path $PSScriptRoot "worker-config.json"))
    $script:workerProcess = Start-Process -FilePath $workerPython -ArgumentList $workerArgs -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir "worker.stdout.log") -RedirectStandardError (Join-Path $logDir "worker.stderr.log") -PassThru
    for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
      Start-Sleep -Milliseconds 500
      $health = Get-Health
      if ($health -and [int]$health.workerConnections -gt 0) { break }
    }
    $health = Get-Health
    if (-not $health) { throw "本地网站状态检查失败。" }
    if ([int]$health.workerConnections -lt 1) {
      Add-GuiLog "网站已启动，但 Worker 尚未连接。可查看日志；SSE 会在短暂延迟后自动重连。"
      Set-Badge "网站就绪 / Worker等待" "neutral"
    } else {
      Add-GuiLog "本地网站与视觉 Worker 已连接。"
      Set-Badge "本地运行中" "ok"
    }
    Open-LocalSite
  } catch {
    Stop-TideTrace
    Set-Badge "启动失败" "error"
    Add-GuiLog "错误：$($_.Exception.Message)"
    [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, "TideTrace 启动诊断", "OK", "Warning") | Out-Null
  } finally {
    $startButton.Enabled = $true
  }
}

function Open-LocalSite {
  if (-not (Get-Health)) {
    [System.Windows.Forms.MessageBox]::Show("本地网站尚未运行。", "TideTrace", "OK", "Information") | Out-Null
    return
  }
  $uri = "http://127.0.0.1:$script:selectedPort/api/local/launch?key=$([uri]::EscapeDataString($script:launchKey))"
  Start-Process $uri
}

function Stop-TideTrace {
  foreach ($process in @($script:workerProcess, $script:serverProcess)) {
    if ($null -ne $process -and -not $process.HasExited) {
      try { Stop-Process -Id $process.Id -Force -ErrorAction Stop } catch {}
    }
  }
  $script:workerProcess = $null
  $script:serverProcess = $null
  Set-Badge "已停止" "neutral"
  Add-GuiLog "本地网站与 Worker 已停止；数据仍保存在 local-data。"
}

$startButton.Add_Click({ Start-TideTrace })
$browserButton.Add_Click({ Open-LocalSite })
$stopButton.Add_Click({ Stop-TideTrace })
$folderButton.Add_Click({ Start-Process explorer.exe $localData })
$importButton.Add_Click({
  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Filter = "ONNX model (*.onnx)|*.onnx"
  $dialog.Title = "选择已下载的 dinov2-small.onnx"
  if ($dialog.ShowDialog() -eq "OK") {
    try {
      Set-Badge "导入并校验模型"
      $argsLine = "-NoProfile -ExecutionPolicy Bypass -File " + (Quote-Arg (Join-Path $PSScriptRoot "prepare_model.ps1")) + " -ImportPath " + (Quote-Arg $dialog.FileName)
      Invoke-LoggedProcess "powershell.exe" $argsLine "model-import"
      Add-GuiLog "本地模型导入成功，大小和 SHA-256 已通过固定清单校验。"
      Set-Badge "模型有效" "ok"
    } catch {
      Set-Badge "导入失败" "error"
      Add-GuiLog "模型导入错误：$($_.Exception.Message)"
    }
  }
})
$acceptButton.Add_Click({
  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Multiselect = $true
  $dialog.Filter = "Real images (*.jpg;*.jpeg;*.png;*.webp;*.bmp;*.tif;*.tiff)|*.jpg;*.jpeg;*.png;*.webp;*.bmp;*.tif;*.tiff"
  $dialog.Title = "选择真实拍摄图片（不接受调用方提供的向量）"
  if ($dialog.ShowDialog() -eq "OK") {
    try {
      $python = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
      if (-not (Test-Path $python)) { throw "推理环境尚未准备好。请先点击“一键启动”。" }
      $output = Join-Path $localData ("real-inference-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json")
      $quotedImages = ($dialog.FileNames | ForEach-Object { Quote-Arg $_ }) -join " "
      $argsLine = (Quote-Arg (Join-Path $PSScriptRoot "acceptance.py")) + " --images $quotedImages --output " + (Quote-Arg $output)
      Invoke-LoggedProcess $python $argsLine "real-inference-acceptance"
      Add-GuiLog "真实图片推理证据已生成：$output"
      Set-Badge "真实推理通过" "ok"
    } catch {
      Set-Badge "真实验收失败" "error"
      Add-GuiLog "真实验收错误：$($_.Exception.Message)"
    }
  }
})

$timer.Add_Tick({
  $health = Get-Health
  if ($health) {
    if ([int]$health.workerConnections -gt 0) {
      $statusBadge.Text = "本地运行中"
      $statusBadge.BackColor = [System.Drawing.Color]::FromArgb(223, 241, 233)
      $statusBadge.ForeColor = [System.Drawing.Color]::FromArgb(25, 112, 91)
    } else {
      $statusBadge.Text = "网站就绪 / Worker等待"
      $statusBadge.BackColor = [System.Drawing.Color]::FromArgb(251, 239, 217)
      $statusBadge.ForeColor = [System.Drawing.Color]::FromArgb(169, 100, 18)
    }
  } elseif ($script:serverProcess -and -not $script:serverProcess.HasExited) {
    Set-Badge "服务启动中"
  }
})

$form.Add_FormClosing({
  $timer.Stop()
  Stop-TideTrace
})
$form.Add_Shown({
  $timer.Start()
  if (-not $NoAutoStart) { Start-TideTrace }
})

[System.Windows.Forms.Application]::Run($form)
