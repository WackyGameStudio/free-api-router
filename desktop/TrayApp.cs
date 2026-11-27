using System.Diagnostics;
using Microsoft.Win32;

namespace FreeApiRouter.Desktop;

/// <summary>Owns the tray icon, the router process and the settings window.</summary>
internal sealed class TrayApp : ApplicationContext
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "FreeApiRouter";

    private readonly Icon _windowIcon;
    private readonly Icon _trayIcon;
    private readonly MainWindow _window;
    private readonly NotifyIcon _tray;
    private readonly ToolStripMenuItem _statusItem;
    private readonly SynchronizationContext _ui;
    private readonly EventWaitHandle _showEvent;
    private readonly RegisteredWaitHandle _showWait;
    private readonly RouterProcess? _router;
    private readonly List<DateTime> _crashes = new();
    private RouterEndpoint? _endpoint;
    private bool _attached;
    private bool _starting;
    private bool _exiting;
    private bool _hiddenNoticeShown;

    public TrayApp(bool startMinimized)
    {
        _windowIcon = LoadIcon(null);
        _trayIcon = LoadIcon(SystemInformation.SmallIconSize);
        _window = new MainWindow(this, _windowIcon);
        _ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

        var open = new ToolStripMenuItem("열기", null, (_, _) => ShowWindow());
        open.Font = new Font(open.Font, FontStyle.Bold);
        _statusItem = new ToolStripMenuItem("시작 중…") { Enabled = false };
        var autostart = new ToolStripMenuItem("Windows 시작 시 실행") { CheckOnClick = true, Checked = IsAutostartEnabled() };
        autostart.CheckedChanged += (_, _) => SetAutostart(autostart.Checked);
        var menu = new ContextMenuStrip();
        menu.Items.AddRange(new ToolStripItem[]
        {
            open,
            _statusItem,
            new ToolStripSeparator(),
            new ToolStripMenuItem("라우터 재시작", null, (_, _) => RestartRouter()),
            new ToolStripMenuItem("설정 폴더 열기", null, (_, _) => OpenConfigFolder()),
            autostart,
            new ToolStripSeparator(),
            new ToolStripMenuItem("종료", null, (_, _) => Exit()),
        });
        _tray = new NotifyIcon { Icon = _trayIcon, Text = "Free API Router", Visible = true, ContextMenuStrip = menu };
        _tray.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) ShowWindow();
        };

        _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.ShowEventName);
        _showWait = ThreadPool.RegisterWaitForSingleObject(_showEvent, (_, _) => _ui.Post(_ => ShowWindow(), null), null, Timeout.Infinite, false);

        var node = RouterProcess.FindNode();
        var routerDirectory = RouterProcess.FindRouterDirectory();
        string? problem = null;
        if (routerDirectory is null) problem = "라우터 파일(router\\src\\index.ts)을 찾지 못했습니다. exe 옆의 router 폴더를 함께 두세요.";
        else if (node is null) problem = "Node.js를 찾지 못했습니다. Node.js 22.18 이상(권장 24)을 설치하거나 exe 옆 node\\node.exe에 두세요.";
        else
        {
            var (supported, version) = RouterProcess.CheckNodeVersion(node);
            if (!supported) problem = $"Node.js {version}은 TypeScript를 직접 실행하지 못합니다. 22.18 이상(권장 24)이 필요합니다.\n{node}";
        }
        if (problem is null)
        {
            _router = new RouterProcess(node!, routerDirectory!);
            _router.Exited += code => _ui.Post(_ => OnRouterExited(code), null);
        }

        if (!startMinimized) ShowWindow();
        if (problem is not null)
        {
            SetStatus("시작 불가");
            _window.ShowError("라우터를 시작할 수 없습니다", problem);
            ShowWindow();
            return;
        }
        _ = StartRouterAsync();
    }

    private static Icon LoadIcon(Size? size)
    {
        using var stream = typeof(TrayApp).Assembly.GetManifestResourceStream("FreeApiRouter.app.ico");
        if (stream is null) return SystemIcons.Application;
        return size is { } wanted ? new Icon(stream, wanted) : new Icon(stream);
    }

    private void SetStatus(string text)
    {
        _statusItem.Text = text;
        var tip = $"Free API Router · {text}";
        _tray.Text = tip.Length > 127 ? tip[..127] : tip;
    }

    public void ShowWindow()
    {
        if (_exiting || _window.IsDisposed) return;
        _window.Show();
        if (_window.WindowState == FormWindowState.Minimized) _window.WindowState = FormWindowState.Normal;
        _window.Activate();
        _window.OpenInBrowserIfNeeded();
    }

    public void OnWindowHidden()
    {
        if (_hiddenNoticeShown) return;
        _hiddenNoticeShown = true;
        _tray.ShowBalloonTip(4000, "Free API Router", "트레이에서 계속 실행 중입니다. 아이콘을 눌러 다시 열고, 우클릭 → 종료로 끝냅니다.", ToolTipIcon.Info);
    }

    private async Task StartRouterAsync()
    {
        if (_starting || _exiting) return;
        _starting = true;
        try
        {
            SetStatus("시작 중…");
            _window.ShowLoading("라우터를 시작하는 중…");
            var current = RouterSettings.TryRead(out var readError);
            if (current is not null && await RouterProcess.IsHealthyAsync(current.Port))
            {
                _attached = true;
                _endpoint = current;
                OnReady();
                return;
            }
            _attached = false;
            if (_router is null) return;
            _router.Start();
            var deadline = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < deadline && _router.IsRunning)
            {
                await Task.Delay(300);
                current = RouterSettings.TryRead(out readError);
                if (current is not null && await RouterProcess.IsHealthyAsync(current.Port))
                {
                    _endpoint = current;
                    OnReady();
                    return;
                }
            }
            var tail = _router.Tail();
            await _router.StopAsync(null);
            SetStatus("시작 실패");
            _window.ShowError("라우터를 시작하지 못했습니다", string.Join(Environment.NewLine, new[] { readError, tail }.Where(text => !string.IsNullOrWhiteSpace(text))));
            _tray.ShowBalloonTip(4000, "Free API Router", "라우터를 시작하지 못했습니다. 창에서 원인을 확인하세요.", ToolTipIcon.Error);
        }
        finally
        {
            _starting = false;
        }
    }

    private void OnReady()
    {
        var endpoint = _endpoint!;
        SetStatus(_attached ? $"실행 중 · 포트 {endpoint.Port} (외부 프로세스)" : $"실행 중 · 포트 {endpoint.Port}");
        _window.ShowUrl($"http://127.0.0.1:{endpoint.Port}/ui/#token={Uri.EscapeDataString(endpoint.Token)}", endpoint.Port);
    }

    private void OnRouterExited(int code)
    {
        if (_exiting || _starting) return;
        var now = DateTime.UtcNow;
        _crashes.Add(now);
        _crashes.RemoveAll(time => now - time > TimeSpan.FromMinutes(1));
        if (_crashes.Count <= 3)
        {
            SetStatus("다시 시작하는 중…");
            _tray.ShowBalloonTip(3000, "Free API Router", $"라우터가 종료되어(코드 {code}) 다시 시작합니다.", ToolTipIcon.Warning);
            _ = StartRouterAsync();
            return;
        }
        SetStatus("중지됨");
        _window.ShowError("라우터가 반복해서 종료됩니다", _router?.Tail() ?? "");
        _tray.ShowBalloonTip(4000, "Free API Router", "라우터가 반복해서 종료됩니다. 창에서 원인을 확인하세요.", ToolTipIcon.Error);
    }

    public async void RestartRouter()
    {
        if (_starting || _exiting) return;
        if (_attached && _endpoint is not null)
        {
            var answer = MessageBox.Show(
                "앱 밖(터미널 등)에서 실행한 라우터에 연결돼 있습니다. 그 라우터를 종료하고 앱에서 다시 시작할까요?",
                "Free API Router",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question);
            if (answer != DialogResult.Yes) return;
            await RouterProcess.RequestShutdownAsync(_endpoint);
            for (var i = 0; i < 20 && await RouterProcess.IsHealthyAsync(_endpoint.Port); i++) await Task.Delay(250);
        }
        else if (_router is not null)
        {
            SetStatus("재시작 중…");
            await _router.StopAsync(_endpoint);
        }
        _crashes.Clear();
        await StartRouterAsync();
    }

    public static void OpenConfigFolder()
    {
        var path = RouterSettings.ConfigPath();
        var arguments = File.Exists(path) ? $"/select,\"{path}\"" : $"\"{Path.GetDirectoryName(path)}\"";
        Process.Start(new ProcessStartInfo("explorer.exe", arguments) { UseShellExecute = true });
    }

    private static string AutostartCommand() => $"\"{Environment.ProcessPath}\" --minimized";

    private static bool IsAutostartEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey);
        return key?.GetValue(RunValue) is string value && string.Equals(value, AutostartCommand(), StringComparison.OrdinalIgnoreCase);
    }

    private static void SetAutostart(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey);
        if (enabled) key.SetValue(RunValue, AutostartCommand());
        else key.DeleteValue(RunValue, throwOnMissingValue: false);
    }

    public async void Exit()
    {
        if (_exiting) return;
        _exiting = true;
        _tray.Visible = false;
        if (_router is not null && !_attached) await _router.StopAsync(_endpoint);
        if (!_window.AllowClose)
        {
            _window.AllowClose = true;
            _window.Close();
        }
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _showWait.Unregister(null);
            _showEvent.Dispose();
            _tray.Dispose();
            _router?.Dispose();
            _window.Dispose();
            _trayIcon.Dispose();
            _windowIcon.Dispose();
        }
        base.Dispose(disposing);
    }
}
