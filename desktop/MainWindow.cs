using System.Diagnostics;
using System.Net;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FreeApiRouter.Desktop;

/// <summary>Hosts the router's settings UI. Closing the window only hides it to the tray.</summary>
internal sealed class MainWindow : Form
{
    private readonly TrayApp _app;
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill };
    private bool _webReady;
    private bool _webFailed;
    private Action? _pending;
    private int _uiPort;
    private string? _lastUrl;

    public MainWindow(TrayApp app, Icon icon)
    {
        _app = app;
        Text = "Free API Router";
        Icon = icon;
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1120, 800);
        MinimumSize = new Size(640, 480);
        BackColor = Color.FromArgb(246, 247, 251);
        Controls.Add(_web);
        Load += async (_, _) => await InitializeWebAsync();
    }

    /// <summary>Set before the real exit; otherwise the close button hides the window.</summary>
    [System.ComponentModel.DesignerSerializationVisibility(System.ComponentModel.DesignerSerializationVisibility.Hidden)]
    public bool AllowClose { get; set; }

    private async Task InitializeWebAsync()
    {
        try
        {
            var userData = Path.Combine(Path.GetDirectoryName(RouterSettings.ConfigPath())!, "webview2");
            var environment = await CoreWebView2Environment.CreateAsync(null, userData);
            await _web.EnsureCoreWebView2Async(environment);
        }
        catch (Exception exception)
        {
            _webFailed = true;
            MessageBox.Show(
                this,
                $"WebView2 런타임을 시작하지 못했습니다. 설정 화면은 기본 브라우저로 엽니다.\n\n{exception.Message}",
                "Free API Router",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
            if (_lastUrl is not null) OpenExternal(_lastUrl);
            return;
        }

        var core = _web.CoreWebView2;
#if DEBUG
        core.Settings.AreDevToolsEnabled = true;
#else
        core.Settings.AreDevToolsEnabled = false;
#endif
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = true;
        core.WebMessageReceived += OnWebMessage;
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            OpenExternal(e.Uri);
        };
        core.NavigationStarting += (_, e) =>
        {
            if (IsInternal(e.Uri)) return;
            e.Cancel = true;
            OpenExternal(e.Uri);
        };
        _webReady = true;
        var pending = _pending;
        _pending = null;
        pending?.Invoke();
    }

    private bool IsInternal(string uri)
    {
        if (uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase)) return true;
        return Uri.TryCreate(uri, UriKind.Absolute, out var parsed) && parsed.Scheme == Uri.UriSchemeHttp &&
               parsed.Host == "127.0.0.1" && parsed.Port == _uiPort;
    }

    private static void OpenExternal(string uri)
    {
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var parsed) || (parsed.Scheme != Uri.UriSchemeHttps && parsed.Scheme != Uri.UriSchemeHttp)) return;
        try
        {
            Process.Start(new ProcessStartInfo(parsed.AbsoluteUri) { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
        }
    }

    private void Run(Action action)
    {
        if (_webReady) action();
        else _pending = action;
    }

    public void ShowUrl(string url, int port)
    {
        _uiPort = port;
        _lastUrl = url;
        if (_webFailed)
        {
            if (Visible) OpenExternal(url);
            return;
        }
        Run(() => _web.CoreWebView2.Navigate(url));
    }

    /// <summary>Opens the settings UI in the default browser (used when WebView2 is unavailable).</summary>
    public void OpenInBrowserIfNeeded()
    {
        if (_webFailed && _lastUrl is not null) OpenExternal(_lastUrl);
    }

    public void ShowLoading(string message) => ShowPage(message, null, showActions: false);

    public void ShowError(string title, string details) => ShowPage(title, details, showActions: true);

    private void ShowPage(string title, string? details, bool showActions)
    {
        if (_webFailed) return;
        var html = $$"""
            <!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
            :root { color-scheme: light dark; font-family: "Segoe UI", "Malgun Gothic", sans-serif; }
            body { margin: 0; display: grid; place-items: center; min-height: 100vh; background: Canvas; color: CanvasText; }
            .box { max-width: 760px; padding: 28px; }
            h1 { font-size: 18px; margin: 0 0 12px; }
            pre { background: rgba(127,127,127,.12); padding: 12px; border-radius: 8px; white-space: pre-wrap; word-break: break-all; font-size: 12px; max-height: 50vh; overflow: auto; }
            button { font: inherit; padding: 7px 14px; border-radius: 7px; border: 1px solid #8884; background: #4f46e5; color: #fff; cursor: pointer; margin-right: 8px; }
            button.ghost { background: transparent; color: inherit; }
            .spin { width: 22px; height: 22px; border: 3px solid #8885; border-top-color: #4f46e5; border-radius: 50%; animation: s 0.9s linear infinite; margin-bottom: 14px; }
            @keyframes s { to { transform: rotate(360deg); } }
            </style></head><body><div class="box">
            {{(showActions ? "" : "<div class=\"spin\"></div>")}}
            <h1>{{WebUtility.HtmlEncode(title)}}</h1>
            {{(details is null ? "" : $"<pre>{WebUtility.HtmlEncode(details)}</pre>")}}
            {{(showActions ? "<button onclick=\"chrome.webview.postMessage({type:'restart-router'})\">다시 시도</button><button class=\"ghost\" onclick=\"chrome.webview.postMessage({type:'open-config-folder'})\">설정 폴더 열기</button>" : "")}}
            </div></body></html>
            """;
        Run(() => _web.CoreWebView2.NavigateToString(html));
    }

    private void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string? type = null;
        try
        {
            using var document = JsonDocument.Parse(e.WebMessageAsJson);
            if (document.RootElement.ValueKind == JsonValueKind.Object && document.RootElement.TryGetProperty("type", out var value))
            {
                type = value.GetString();
            }
        }
        catch (JsonException)
        {
            return;
        }
        switch (type)
        {
            case "restart-router":
                _app.RestartRouter();
                break;
            case "open-config-folder":
                TrayApp.OpenConfigFolder();
                break;
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // The close button arrives as UserClosing; a bare WM_CLOSE from another program arrives as None. Both only hide.
        if (!AllowClose && e.CloseReason is CloseReason.UserClosing or CloseReason.None)
        {
            e.Cancel = true;
            Hide();
            _app.OnWindowHidden();
            return;
        }
        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        base.OnFormClosed(e);
        if (AllowClose) return;
        // Logoff or Task Manager really closed the window: take the router and the tray icon down with it.
        AllowClose = true;
        _app.Exit();
    }
}
