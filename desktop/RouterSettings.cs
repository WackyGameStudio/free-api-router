using System.Text.Json;

namespace FreeApiRouter.Desktop;

internal sealed record RouterEndpoint(int Port, string Token, string ConfigPath);

/// <summary>Reads the router's config.json the same way src/config.ts locates it.</summary>
internal static class RouterSettings
{
    public const int DefaultPort = 48735;

    public static string ConfigPath()
    {
        var explicitPath = Environment.GetEnvironmentVariable("FAR_CONFIG");
        if (!string.IsNullOrWhiteSpace(explicitPath)) return explicitPath;
        var dataDirectory = Environment.GetEnvironmentVariable("FAR_DATA_DIR");
        if (string.IsNullOrWhiteSpace(dataDirectory))
        {
            var localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (string.IsNullOrWhiteSpace(localAppData)) localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            dataDirectory = Path.Combine(localAppData, "free-api-router");
        }
        return Path.Combine(dataDirectory, "config.json");
    }

    public static RouterEndpoint? TryRead(out string? error)
    {
        error = null;
        var path = ConfigPath();
        if (!File.Exists(path)) return null;
        try
        {
            using var document = JsonDocument.Parse(File.ReadAllText(path));
            var root = document.RootElement;
            var port = DefaultPort;
            if (root.TryGetProperty("port", out var portValue) && portValue.TryGetInt32(out var parsedPort)) port = parsedPort;
            if (int.TryParse(Environment.GetEnvironmentVariable("FAR_PORT"), out var envPort)) port = envPort;

            var token = Environment.GetEnvironmentVariable("FAR_AUTH_TOKEN");
            if (string.IsNullOrEmpty(token) && root.TryGetProperty("authToken", out var tokenValue) && tokenValue.ValueKind == JsonValueKind.String)
            {
                token = tokenValue.GetString();
            }
            return string.IsNullOrEmpty(token) ? null : new RouterEndpoint(port, token, path);
        }
        catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException)
        {
            error = $"{path}: {exception.Message}";
            return null;
        }
    }
}
