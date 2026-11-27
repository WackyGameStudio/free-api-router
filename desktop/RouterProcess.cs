using System.Diagnostics;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace FreeApiRouter.Desktop;

/// <summary>Starts and stops <c>node src/index.ts serve</c> and keeps the last lines it printed.</summary>
internal sealed class RouterProcess : IDisposable
{
    private const int TailLines = 60;
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(3) };

    private readonly JobObject _job = new();
    private readonly LinkedList<string> _tail = new();
    private readonly object _tailLock = new();
    private Process? _process;
    private volatile bool _stopping;

    public RouterProcess(string nodePath, string routerDirectory)
    {
        NodePath = nodePath;
        RouterDirectory = routerDirectory;
    }

    public string NodePath { get; }
    public string RouterDirectory { get; }

    /// <summary>Raised on a thread-pool thread when the router exits without <see cref="StopAsync"/>.</summary>
    public event Action<int>? Exited;

    public bool IsRunning
    {
        get
        {
            try
            {
                return _process is { HasExited: false };
            }
            catch (InvalidOperationException)
            {
                return false;
            }
        }
    }

    public void Start()
    {
        if (IsRunning) return;
        lock (_tailLock) _tail.Clear();
        _stopping = false;
        var info = new ProcessStartInfo(NodePath)
        {
            WorkingDirectory = RouterDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        info.ArgumentList.Add(Path.Combine("src", "index.ts"));
        info.ArgumentList.Add("serve");
        info.Environment["NO_COLOR"] = "1";

        var process = new Process { StartInfo = info, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, e) => Remember(e.Data);
        process.ErrorDataReceived += (_, e) => Remember(e.Data);
        process.Exited += (_, _) =>
        {
            int code;
            try
            {
                code = process.ExitCode;
            }
            catch (InvalidOperationException)
            {
                code = -1;
            }
            if (!_stopping) Exited?.Invoke(code);
        };
        process.Start();
        _job.Assign(process);
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        _process = process;
    }

    /// <summary>Asks the router to flush its state and exit, then kills it if it does not.</summary>
    public async Task StopAsync(RouterEndpoint? endpoint)
    {
        var process = _process;
        if (process is null || !IsRunning) return;
        _stopping = true;
        if (endpoint is not null) await RequestShutdownAsync(endpoint).ConfigureAwait(false);
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(4));
            await process.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            try
            {
                process.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
            }
        }
    }

    public static async Task<bool> RequestShutdownAsync(RouterEndpoint endpoint)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{endpoint.Port}/v1/admin/shutdown");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", endpoint.Token);
            using var response = await Http.SendAsync(request).ConfigureAwait(false);
            return response.IsSuccessStatusCode;
        }
        catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException)
        {
            return false;
        }
    }

    /// <summary>True when a free-api-router answers /healthz on this port.</summary>
    public static async Task<bool> IsHealthyAsync(int port)
    {
        try
        {
            using var response = await Http.GetAsync($"http://127.0.0.1:{port}/healthz").ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return false;
            using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync().ConfigureAwait(false));
            return document.RootElement.TryGetProperty("service", out var service) && service.GetString() == "free-api-router";
        }
        catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
        {
            return false;
        }
    }

    public string Tail()
    {
        lock (_tailLock) return string.Join(Environment.NewLine, _tail);
    }

    private void Remember(string? line)
    {
        if (line is null) return;
        lock (_tailLock)
        {
            _tail.AddLast(line);
            while (_tail.Count > TailLines) _tail.RemoveFirst();
        }
    }

    /// <summary>Bundled <c>router\</c> next to the exe, else the source tree when running from desktop\bin.</summary>
    public static string? FindRouterDirectory()
    {
        var baseDirectory = AppContext.BaseDirectory;
        var bundled = Path.Combine(baseDirectory, "router");
        if (File.Exists(Path.Combine(bundled, "src", "index.ts"))) return bundled;
        for (var directory = new DirectoryInfo(baseDirectory); directory is not null; directory = directory.Parent)
        {
            var package = Path.Combine(directory.FullName, "package.json");
            if (File.Exists(Path.Combine(directory.FullName, "src", "index.ts")) && File.Exists(package) &&
                File.ReadAllText(package).Contains("\"free-api-router\"", StringComparison.Ordinal))
            {
                return directory.FullName;
            }
        }
        return null;
    }

    /// <summary>A node.exe shipped next to the app wins; otherwise PATH, then the default installer location.</summary>
    public static string? FindNode()
    {
        var baseDirectory = AppContext.BaseDirectory;
        var candidates = new List<string> { Path.Combine(baseDirectory, "node", "node.exe"), Path.Combine(baseDirectory, "node.exe") };
        foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            candidates.Add(Path.Combine(entry.Trim('"'), "node.exe"));
        }
        candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"));
        return candidates.FirstOrDefault(File.Exists);
    }

    /// <summary>Node must run .ts files natively: 22.18+ or 23.6+.</summary>
    public static (bool Supported, string Version) CheckNodeVersion(string nodePath)
    {
        try
        {
            using var process = Process.Start(new ProcessStartInfo(nodePath, "--version")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
            });
            if (process is null) return (false, "unknown");
            var output = process.StandardOutput.ReadToEnd().Trim();
            process.WaitForExit(5_000);
            var parts = output.TrimStart('v').Split('.');
            if (parts.Length < 2 || !int.TryParse(parts[0], out var major) || !int.TryParse(parts[1], out var minor)) return (false, output);
            var supported = major > 23 || (major == 23 && minor >= 6) || (major == 22 && minor >= 18);
            return (supported, output);
        }
        catch (Exception exception) when (exception is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            return (false, exception.Message);
        }
    }

    public void Dispose()
    {
        _stopping = true;
        _process?.Dispose();
        _job.Dispose();
    }
}
