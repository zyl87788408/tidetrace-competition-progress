using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace TideTrace.Desktop;

internal static class Program
{
    private const string InstanceMutexName = @"Local\TideTrace.Desktop.Instance";
    private const string ActivationEventName = @"Local\TideTrace.Desktop.Activate";

    [STAThread]
    private static void Main()
    {
        using var mutex = new Mutex(true, InstanceMutexName, out var createdNew);
        using var activation = new EventWaitHandle(false, EventResetMode.AutoReset, ActivationEventName);
        if (!createdNew)
        {
            activation.Set();
            return;
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MainForm(activation));
        GC.KeepAlive(mutex);
    }
}

internal sealed record WindowState(int Left, int Top, int Width, int Height, bool Maximized);

internal static class AppPaths
{
    public static string InstallRoot => AppContext.BaseDirectory;
    public static string RuntimeRoot => Path.Combine(InstallRoot, "runtime");
    public static string AppRoot => Path.Combine(RuntimeRoot, "app");
    public static string NodePath => Path.Combine(RuntimeRoot, "node", "node.exe");
    public static string PythonRoot => Path.Combine(RuntimeRoot, "python");
    public static string PythonPath => Path.Combine(PythonRoot, "python.exe");
    public static string WorkerScript => Path.Combine(RuntimeRoot, "worker", "worker.py");
    public static string ModelPath => Path.Combine(RuntimeRoot, "models", "dinov2-small.onnx");
    public static string WebViewInstaller => Path.Combine(
        RuntimeRoot, "MicrosoftEdgeWebView2RuntimeInstallerX64.exe");
    public static string VCRedistInstaller => Path.Combine(RuntimeRoot, "VC_redist.x64.exe");

    public static string UserRoot => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TideTrace");
    public static string DataRoot => Path.Combine(UserRoot, "data");
    public static string LogRoot => Path.Combine(UserRoot, "logs");
    public static string WebViewProfile => Path.Combine(UserRoot, "webview2");
    public static string WindowStatePath => Path.Combine(UserRoot, "window-state.json");
    public static string LogPath => Path.Combine(LogRoot, "desktop.log");

    public static void EnsureUserDirectories()
    {
        Directory.CreateDirectory(UserRoot);
        Directory.CreateDirectory(DataRoot);
        Directory.CreateDirectory(LogRoot);
        Directory.CreateDirectory(WebViewProfile);
    }
}

internal static class AppLog
{
    private static readonly object Gate = new();

    public static void Write(string message)
    {
        try
        {
            lock (Gate)
            {
                Directory.CreateDirectory(AppPaths.LogRoot);
                File.AppendAllText(
                    AppPaths.LogPath,
                    $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss zzz} {message}{Environment.NewLine}",
                    new UTF8Encoding(false));
            }
        }
        catch
        {
            // Diagnostics must never prevent the application from closing.
        }
    }
}

internal sealed class MainForm : Form
{
    private const string ExpectedModelSha256 =
        "6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18";
    private const long ExpectedModelBytes = 88_513_997;

    private readonly EventWaitHandle _activation;
    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill };
    private readonly Panel _errorPanel = new() { Dock = DockStyle.Fill, Visible = false };
    private readonly Label _errorTitle = new();
    private readonly TextBox _errorDetails = new();
    private readonly Label _status = new();
    private readonly RegisteredWaitHandle? _activationWait;
    private readonly Queue<DateTime> _restarts = new();
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(2) };

    private Process? _server;
    private Process? _worker;
    private int _port;
    private string _launchKey = "";
    private bool _closing;
    private bool _allowClose;
    private bool _browserReady;
    private bool _launchHistoryCleared;
    private bool _recovering;
    private bool _bootstrapping;

    public MainForm(EventWaitHandle activation)
    {
        _activation = activation;
        Text = $"TideTrace｜拾证 {Assembly.GetExecutingAssembly().GetName().Version?.ToString(3) ?? "0.3.0"}";
        // Work in logical pixels: a 1366x768 display at 150% scaling exposes
        // only about 911x512 logical pixels, so a larger minimum would make
        // the window impossible to fit on the target screen.
        MinimumSize = new Size(680, 420);
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.FromArgb(248, 247, 244);
        ForeColor = Color.FromArgb(40, 39, 36);
        Font = new Font("Microsoft YaHei UI", 9F);
        RestoreWindowState();

        var statusHost = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 38,
            BackColor = Color.FromArgb(255, 254, 252),
            Padding = new Padding(14, 8, 14, 8)
        };
        _status.Dock = DockStyle.Fill;
        _status.AutoEllipsis = true;
        _status.Text = "正在检查运行环境…";
        _status.ForeColor = Color.FromArgb(120, 118, 111);
        statusHost.Controls.Add(_status);

        BuildErrorPanel();
        Controls.Add(_webView);
        Controls.Add(_errorPanel);
        Controls.Add(statusHost);

        Shown += async (_, _) => await BootstrapAsync();
        FormClosing += OnFormClosing;
        _activationWait = ThreadPool.RegisterWaitForSingleObject(
            _activation,
            (_, _) =>
            {
                if (IsHandleCreated) BeginInvoke(BringToFrontAndActivate);
            },
            null,
            Timeout.Infinite,
            false);
    }

    private void BuildErrorPanel()
    {
        _errorPanel.BackColor = Color.FromArgb(248, 247, 244);
        _errorPanel.Padding = new Padding(44, 42, 44, 34);

        _errorTitle.Text = "TideTrace 暂时无法启动";
        _errorTitle.Font = new Font("Microsoft YaHei UI", 18F, FontStyle.Bold);
        _errorTitle.ForeColor = Color.FromArgb(40, 39, 36);
        _errorTitle.AutoSize = true;
        _errorTitle.Location = new Point(44, 42);

        var guidance = new Label
        {
            Text = "请先查看下方原因。修复后可重试；调查数据始终保存在本机用户目录，不会因重试或升级丢失。",
            AutoSize = false,
            Location = new Point(46, 88),
            Size = new Size(620, 44),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            ForeColor = Color.FromArgb(120, 118, 111)
        };

        _errorDetails.Multiline = true;
        _errorDetails.ReadOnly = true;
        _errorDetails.ScrollBars = ScrollBars.Vertical;
        _errorDetails.Location = new Point(46, 142);
        _errorDetails.Size = new Size(620, 270);
        _errorDetails.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
        _errorDetails.BackColor = Color.FromArgb(255, 254, 252);
        _errorDetails.BorderStyle = BorderStyle.FixedSingle;

        var retry = new Button { Text = "重新检查并启动", Location = new Point(46, 432), Size = new Size(150, 38) };
        var folder = new Button { Text = "打开数据目录", Location = new Point(204, 432), Size = new Size(120, 38) };
        var logs = new Button { Text = "查看诊断日志", Location = new Point(332, 432), Size = new Size(130, 38) };
        var exit = new Button { Text = "退出", Location = new Point(470, 432), Size = new Size(80, 38) };
        foreach (var button in new[] { retry, folder, logs, exit })
        {
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderColor = Color.FromArgb(232, 229, 222);
            button.BackColor = Color.FromArgb(255, 254, 252);
        }

        retry.Click += async (_, _) => await BootstrapAsync();
        folder.Click += (_, _) => OpenInExplorer(AppPaths.DataRoot);
        logs.Click += (_, _) => OpenInExplorer(AppPaths.LogRoot);
        exit.Click += (_, _) => Close();

        _errorPanel.Controls.AddRange(new Control[] { _errorTitle, guidance, _errorDetails, retry, folder, logs, exit });
    }

    private void RestoreWindowState()
    {
        Rectangle candidate;
        try
        {
            var saved = File.Exists(AppPaths.WindowStatePath)
                ? JsonSerializer.Deserialize<WindowState>(File.ReadAllText(AppPaths.WindowStatePath))
                : null;
            candidate = saved is null
                ? new Rectangle(80, 60, 1440, 900)
                : new Rectangle(saved.Left, saved.Top, saved.Width, saved.Height);
            Bounds = FitWindowToWorkingArea(candidate);
            if (saved?.Maximized == true) WindowState = FormWindowState.Maximized;
        }
        catch
        {
            Bounds = new Rectangle(80, 60, 1366, 768);
        }
    }

    private Rectangle FitWindowToWorkingArea(Rectangle candidate)
    {
        var screen = Screen.AllScreens.FirstOrDefault(item => item.WorkingArea.IntersectsWith(candidate))
            ?? Screen.PrimaryScreen
            ?? Screen.FromRectangle(candidate);
        var area = screen.WorkingArea;
        const int margin = 16;
        var maxWidth = Math.Max(640, area.Width - margin * 2);
        var maxHeight = Math.Max(400, area.Height - margin * 2);
        var minWidth = Math.Min(MinimumSize.Width, maxWidth);
        var minHeight = Math.Min(MinimumSize.Height, maxHeight);
        var width = Math.Clamp(candidate.Width, minWidth, maxWidth);
        var height = Math.Clamp(candidate.Height, minHeight, maxHeight);
        var left = Math.Clamp(candidate.Left, area.Left + margin, area.Right - width - margin);
        var top = Math.Clamp(candidate.Top, area.Top + margin, area.Bottom - height - margin);
        return new Rectangle(left, top, width, height);
    }

    private void SaveWindowState()
    {
        try
        {
            var bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            var value = new WindowState(
                bounds.Left, bounds.Top, bounds.Width, bounds.Height,
                WindowState == FormWindowState.Maximized);
            AppPaths.EnsureUserDirectories();
            File.WriteAllText(AppPaths.WindowStatePath, JsonSerializer.Serialize(value));
        }
        catch (Exception error)
        {
            AppLog.Write($"window_state_save_failed type={error.GetType().Name}");
        }
    }

    private async Task BootstrapAsync()
    {
        if (_bootstrapping || _closing) return;
        _bootstrapping = true;
        _errorPanel.Visible = false;
        _webView.Visible = true;
        SetStatus("正在校验内置运行环境与视觉模型…");
        try
        {
            AppPaths.EnsureUserDirectories();
            ValidatePackagedRuntime();
            await ValidateModelAsync();
            await EnsureVCRuntimeAsync();
            await EnsureWebView2RuntimeAsync();

            SetStatus("正在初始化本机调查数据…");
            await RunSetupAsync();
            _port = FindFreePort();
            _launchKey = NewLaunchKey();
            WriteWorkerConfiguration();
            StartServer();
            await WaitForServerAsync();
            StartWorker();
            SetStatus("正在载入本地视觉模型…");
            await WaitForWorkerAsync();
            await InitializeBrowserAsync();
            _launchHistoryCleared = false;
            _webView.CoreWebView2.Navigate(LaunchUri().AbsoluteUri);
            SetStatus("本地运行中 · 数据仅保存在这台电脑");
        }
        catch (Exception error)
        {
            AppLog.Write($"bootstrap_failed type={error.GetType().Name} message={error.Message}");
            StopRuntime();
            ShowFailure(error);
        }
        finally
        {
            _bootstrapping = false;
        }
    }

    private static void ValidatePackagedRuntime()
    {
        foreach (var file in new[]
        {
            AppPaths.NodePath,
            AppPaths.PythonPath,
            AppPaths.WorkerScript,
            AppPaths.VCRedistInstaller,
            Path.Combine(AppPaths.AppRoot, "src", "server.mjs"),
            Path.Combine(AppPaths.AppRoot, "scripts", "setup.mjs")
        })
        {
            if (!File.Exists(file)) throw new FileNotFoundException("安装包缺少必要文件，请重新安装 TideTrace。", file);
        }
    }

    private static async Task ValidateModelAsync()
    {
        if (!File.Exists(AppPaths.ModelPath))
            throw new FileNotFoundException("未找到随应用安装的 DINOv2-small 模型，请重新安装或修复 TideTrace。", AppPaths.ModelPath);
        var info = new FileInfo(AppPaths.ModelPath);
        if (info.Length != ExpectedModelBytes)
            throw new InvalidDataException($"视觉模型大小不正确：应为 {ExpectedModelBytes} 字节，实际为 {info.Length} 字节。");
        await using var stream = new FileStream(
            AppPaths.ModelPath, FileMode.Open, FileAccess.Read, FileShare.Read, 1024 * 1024, FileOptions.Asynchronous);
        var actual = Convert.ToHexString(await SHA256.HashDataAsync(stream)).ToLowerInvariant();
        if (!CryptographicOperations.FixedTimeEquals(
                Encoding.ASCII.GetBytes(actual), Encoding.ASCII.GetBytes(ExpectedModelSha256)))
            throw new InvalidDataException("视觉模型 SHA-256 与受信任清单不一致，已停止加载以避免使用损坏文件。");
    }

    private static async Task EnsureWebView2RuntimeAsync()
    {
        try
        {
            if (!string.IsNullOrWhiteSpace(CoreWebView2Environment.GetAvailableBrowserVersionString())) return;
        }
        catch (WebView2RuntimeNotFoundException)
        {
            // Attempt the installer bundled for fully offline setup.
        }

        if (File.Exists(AppPaths.WebViewInstaller))
        {
            AppLog.Write("webview2_runtime_missing installing_bundled_offline_runtime");
            var installation = StartProcess(new ProcessStartInfo
            {
                FileName = AppPaths.WebViewInstaller,
                UseShellExecute = false,
                CreateNoWindow = true
            }, Array.Empty<string>(), Path.GetDirectoryName(AppPaths.WebViewInstaller)!, "webview2-installer", false, false);
            await installation.WaitForExitAsync();
            installation.Dispose();
            try
            {
                if (!string.IsNullOrWhiteSpace(CoreWebView2Environment.GetAvailableBrowserVersionString())) return;
            }
            catch (WebView2RuntimeNotFoundException)
            {
                // Fall through to the user-facing error below.
            }
        }
        throw new InvalidOperationException(
            "系统缺少 Microsoft Edge WebView2 Runtime。请联网打开 Microsoft WebView2 官方下载页，或重新运行包含离线运行时的 TideTrace 安装包。");
    }

    private static async Task EnsureVCRuntimeAsync()
    {
        var required = new[]
        {
            Path.Combine(Environment.SystemDirectory, "msvcp140.dll"),
            Path.Combine(Environment.SystemDirectory, "msvcp140_1.dll"),
            Path.Combine(Environment.SystemDirectory, "vcruntime140.dll"),
            Path.Combine(Environment.SystemDirectory, "vcruntime140_1.dll")
        };
        if (required.All(File.Exists)) return;

        AppLog.Write("vc_runtime_missing installing_bundled_redistributable");
        try
        {
            using var installation = Process.Start(new ProcessStartInfo
            {
                FileName = AppPaths.VCRedistInstaller,
                Arguments = "/install /quiet /norestart",
                UseShellExecute = true,
                Verb = "runas"
            }) ?? throw new InvalidOperationException("无法启动 Microsoft Visual C++ 运行组件安装器。");
            await installation.WaitForExitAsync();
            if (required.All(File.Exists)) return;
            throw new InvalidOperationException(
                $"Microsoft Visual C++ 运行组件安装未完成（退出码 {installation.ExitCode}）。");
        }
        catch (Exception error)
        {
            AppLog.Write($"vc_runtime_install_failed type={error.GetType().Name}");
            throw new InvalidOperationException(
                "本机缺少运行视觉模型所需的 Microsoft Visual C++ 2015-2022 x64 Runtime。" +
                "请允许随包安装器请求的管理员授权；如已取消，请重新打开 TideTrace 并选择“是”。",
                error);
        }
    }

    private async Task RunSetupAsync()
    {
        var setup = new ProcessStartInfo
        {
            FileName = AppPaths.NodePath,
            WorkingDirectory = AppPaths.AppRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        foreach (var argument in new[]
        {
            Path.Combine("scripts", "setup.mjs"),
            "--data-dir", AppPaths.DataRoot,
            "--project-name", "TideTrace 本地环境调查"
        }) setup.ArgumentList.Add(argument);
        using var process = new Process { StartInfo = setup };
        process.Start();
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        var standardOutput = await stdout;
        var standardError = await stderr;
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"首次初始化失败（退出码 {process.ExitCode}）。{Tail(standardError, standardOutput)}");
    }

    private static string Tail(params string[] values)
    {
        var text = string.Join(Environment.NewLine, values.Where(value => !string.IsNullOrWhiteSpace(value)));
        return text.Length <= 700 ? text : text[^700..];
    }

    private void WriteWorkerConfiguration()
    {
        var path = Path.Combine(AppPaths.DataRoot, "worker-config.json");
        if (!File.Exists(path)) throw new FileNotFoundException("初始化后未生成本机视觉 Worker 配置。", path);
        var root = JsonNode.Parse(File.ReadAllText(path))?.AsObject()
            ?? throw new InvalidDataException("本机视觉 Worker 配置格式无效。");
        root["serverUrl"] = $"http://127.0.0.1:{_port}";
        root["modelPath"] = AppPaths.ModelPath;
        root["model"] = "dinov2-small-onnx";
        File.WriteAllText(path, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + Environment.NewLine,
            new UTF8Encoding(false));
    }

    private void StartServer()
    {
        if (_server is { HasExited: false }) return;
        var environment = new Dictionary<string, string>
        {
            ["TIDETRACE_DATA_DIR"] = AppPaths.DataRoot,
            ["HOST"] = "127.0.0.1",
            ["PORT"] = _port.ToString(),
            ["TIDETRACE_MODEL"] = "dinov2-small-onnx",
            ["TIDETRACE_LOCAL_LAUNCH_KEY"] = _launchKey
        };
        _server = StartProcess(new ProcessStartInfo
        {
            FileName = AppPaths.NodePath,
            WorkingDirectory = AppPaths.AppRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }, new[] { Path.Combine("src", "server.mjs") }, AppPaths.AppRoot, "server", true, true, environment);
        _server.Exited += (_, _) => OnUnexpectedExit("server");
    }

    private void StartWorker()
    {
        if (_worker is { HasExited: false }) return;
        _worker = StartProcess(new ProcessStartInfo
        {
            FileName = AppPaths.PythonPath,
            WorkingDirectory = Path.GetDirectoryName(AppPaths.WorkerScript)!,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }, new[]
        {
            AppPaths.WorkerScript,
            "--config", Path.Combine(AppPaths.DataRoot, "worker-config.json")
        }, Path.GetDirectoryName(AppPaths.WorkerScript)!, "worker", true, true);
        _worker.Exited += (_, _) => OnUnexpectedExit("worker");
    }

    private static Process StartProcess(
        ProcessStartInfo startInfo,
        IEnumerable<string> arguments,
        string workingDirectory,
        string label,
        bool enableRaisingEvents,
        bool captureOutput,
        IReadOnlyDictionary<string, string>? environment = null)
    {
        startInfo.WorkingDirectory = workingDirectory;
        startInfo.CreateNoWindow = true;
        startInfo.UseShellExecute = false;
        foreach (var argument in arguments) startInfo.ArgumentList.Add(argument);
        if (environment is not null)
            foreach (var pair in environment) startInfo.Environment[pair.Key] = pair.Value;
        var process = new Process { StartInfo = startInfo, EnableRaisingEvents = enableRaisingEvents };
        if (captureOutput)
        {
            process.OutputDataReceived += (_, data) =>
            {
                if (!string.IsNullOrWhiteSpace(data.Data)) AppLog.Write($"[{label}] {data.Data}");
            };
            process.ErrorDataReceived += (_, data) =>
            {
                if (!string.IsNullOrWhiteSpace(data.Data)) AppLog.Write($"[{label}:err] {data.Data}");
            };
        }
        if (!process.Start()) throw new InvalidOperationException($"无法启动 {label}。");
        if (captureOutput)
        {
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
        }
        AppLog.Write($"process_started label={label} pid={process.Id}");
        return process;
    }

    private async Task WaitForServerAsync()
    {
        var health = new Uri($"http://127.0.0.1:{_port}/api/health");
        for (var attempt = 0; attempt < 75; attempt += 1)
        {
            if (_closing) return;
            try
            {
                using var response = await _http.GetAsync(health);
                if (response.IsSuccessStatusCode) return;
            }
            catch (HttpRequestException)
            {
                // Bounded startup readiness check.
            }
            catch (TaskCanceledException)
            {
                // Bounded startup readiness check.
            }
            await Task.Delay(200);
        }
        throw new TimeoutException("本地网站未在 15 秒内就绪，请查看诊断日志。");
    }

    private async Task WaitForWorkerAsync()
    {
        var health = new Uri($"http://127.0.0.1:{_port}/api/health");
        // First launch on a slow disk may still be scanned by antivirus while
        // Python imports ONNX Runtime and loads the 84 MiB model. A 20-second
        // cutoff produced false startup failures on clean machines.
        for (var attempt = 0; attempt < 240; attempt += 1)
        {
            if (_closing) return;
            try
            {
                using var response = await _http.GetAsync(health);
                if (response.IsSuccessStatusCode)
                {
                    using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
                    if (document.RootElement.TryGetProperty("workerConnections", out var count) && count.GetInt32() > 0)
                        return;
                }
            }
            catch (Exception error) when (error is HttpRequestException or TaskCanceledException or JsonException)
            {
                // Worker model loading can take several seconds on first run.
            }
            await Task.Delay(500);
        }
        throw new TimeoutException("视觉 Worker 未在 120 秒内连接。请打开诊断日志确认模型和 CPU 推理环境。");
    }

    private async Task InitializeBrowserAsync()
    {
        if (_browserReady) return;
        var environment = await CoreWebView2Environment.CreateAsync(null, AppPaths.WebViewProfile);
        await _webView.EnsureCoreWebView2Async(environment);
        _webView.CoreWebView2.Settings.AreDevToolsEnabled = false;
        _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
        _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
        _webView.CoreWebView2.NavigationStarting += (_, args) =>
        {
            if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out var target)
                || target.Scheme != Uri.UriSchemeHttp
                || !target.IsLoopback
                || target.Port != _port)
            {
                args.Cancel = true;
                AppLog.Write("navigation_blocked non_loopback_or_unexpected_port");
            }
        };
        _webView.CoreWebView2.NewWindowRequested += (_, args) => args.Handled = true;
        _webView.CoreWebView2.NavigationCompleted += async (_, args) =>
        {
            if (!args.IsSuccess)
            {
                SetStatus("页面加载失败，请查看诊断日志");
                return;
            }
            if (!_launchHistoryCleared)
            {
                _launchHistoryCleared = true;
                try
                {
                    await _webView.CoreWebView2.Profile.ClearBrowsingDataAsync(
                        CoreWebView2BrowsingDataKinds.BrowsingHistory);
                }
                catch (Exception error)
                {
                    AppLog.Write($"launch_history_clear_failed type={error.GetType().Name}");
                }
            }
        };
        _browserReady = true;
    }

    private Uri LaunchUri() => new(
        $"http://127.0.0.1:{_port}/api/local/launch?key={Uri.EscapeDataString(_launchKey)}");

    private static string NewLaunchKey()
    {
        var bytes = RandomNumberGenerator.GetBytes(48);
        return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    private static int FindFreePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try
        {
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        }
        finally
        {
            listener.Stop();
        }
    }

    private void OnUnexpectedExit(string label)
    {
        if (_closing) return;
        AppLog.Write($"unexpected_exit label={label}");
        if (IsHandleCreated)
            BeginInvoke(new Action(async () => await RecoverRuntimeAsync(label)));
    }

    private async Task RecoverRuntimeAsync(string failedLabel)
    {
        if (_closing || _recovering || _bootstrapping) return;
        _recovering = true;
        try
        {
            var cutoff = DateTime.UtcNow.AddMinutes(-10);
            while (_restarts.Count > 0 && _restarts.Peek() < cutoff) _restarts.Dequeue();
            if (_restarts.Count >= 3)
            {
                StopRuntime();
                ShowFailure(new InvalidOperationException(
                    $"后台服务在 10 分钟内连续异常退出（{failedLabel}）。TideTrace 已停止自动重试以保护调查数据，请查看诊断日志。"));
                return;
            }
            _restarts.Enqueue(DateTime.UtcNow);
            SetStatus("后台服务异常退出，正在自动恢复…");
            StopRuntime(keepLaunchState: true);
            await Task.Delay(750);
            if (_closing) return;
            StartServer();
            await WaitForServerAsync();
            StartWorker();
            await WaitForWorkerAsync();
            if (_browserReady)
            {
                _webView.CoreWebView2.Navigate($"http://127.0.0.1:{_port}/");
            }
            SetStatus("本地运行中 · 已自动恢复后台服务");
        }
        catch (Exception error)
        {
            AppLog.Write($"recovery_failed type={error.GetType().Name} message={error.Message}");
            StopRuntime(keepLaunchState: true);
            ShowFailure(error);
        }
        finally
        {
            _recovering = false;
        }
    }

    private void StopRuntime(bool keepLaunchState = false)
    {
        StopProcess(_worker, "worker");
        _worker = null;

        var server = _server;
        _server = null;
        var gracefulShutdown = false;
        if (server is not null && !server.HasExited && _port > 0 && !string.IsNullOrEmpty(_launchKey))
        {
            try
            {
                using var request = new HttpRequestMessage(
                    HttpMethod.Post,
                    new Uri($"http://127.0.0.1:{_port}/api/local/shutdown"));
                request.Headers.TryAddWithoutValidation("X-TideTrace-Launch-Key", _launchKey);
                using var response = _http.Send(request, HttpCompletionOption.ResponseHeadersRead);
                gracefulShutdown = (int)response.StatusCode == 202 && server.WaitForExit(5000);
            }
            catch (Exception error)
            {
                AppLog.Write($"server_graceful_shutdown_failed type={error.GetType().Name}");
            }
        }
        if (gracefulShutdown) AppLog.Write("server_shutdown_graceful");
        StopProcess(server, "server");
        if (!keepLaunchState)
        {
            _port = 0;
            _launchKey = "";
        }
    }

    private static void StopProcess(Process? process, string label)
    {
        if (process is null) return;
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                process.WaitForExit(2000);
            }
        }
        catch (Exception error)
        {
            AppLog.Write($"process_stop_failed label={label} type={error.GetType().Name}");
        }
        finally
        {
            process.Dispose();
        }
    }

    private void ShowFailure(Exception error)
    {
        _webView.Visible = false;
        _errorPanel.Visible = true;
        _errorTitle.Text = "TideTrace 暂时无法启动";
        _errorDetails.Text =
            $"{error.Message}{Environment.NewLine}{Environment.NewLine}" +
            $"调查数据目录：{AppPaths.DataRoot}{Environment.NewLine}" +
            $"诊断日志：{AppPaths.LogPath}";
        SetStatus("启动未完成 · 请查看错误信息");
        AppLog.Write($"failure_shown type={error.GetType().Name}");
    }

    private void SetStatus(string message)
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            BeginInvoke(() => _status.Text = message);
            return;
        }
        _status.Text = message;
    }

    private static void OpenInExplorer(string directory)
    {
        Directory.CreateDirectory(directory);
        Process.Start(new ProcessStartInfo
        {
            FileName = "explorer.exe",
            ArgumentList = { directory },
            UseShellExecute = true
        });
    }

    private void BringToFrontAndActivate()
    {
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Show();
        Activate();
        BringToFront();
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs eventArgs)
    {
        if (!_allowClose)
        {
            eventArgs.Cancel = true;
            if (_closing) return;
            _closing = true;
            SaveWindowState();
            _activationWait?.Unregister(null);
            if (_browserReady)
            {
                try { _webView.Dispose(); } catch { }
            }
            StopRuntime();
            _http.Dispose();
            _allowClose = true;
            BeginInvoke(Close);
        }
    }
}
