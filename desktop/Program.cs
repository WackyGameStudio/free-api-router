namespace FreeApiRouter.Desktop;

internal static class Program
{
    private const string MutexName = @"Local\FreeApiRouter.Desktop";
    internal const string ShowEventName = @"Local\FreeApiRouter.Desktop.Show";

    [STAThread]
    private static void Main(string[] args)
    {
        using var mutex = new Mutex(initiallyOwned: true, MutexName, out var createdNew);
        if (!createdNew)
        {
            // Second launch: bring the running window forward instead of starting another router.
            try
            {
                using var show = EventWaitHandle.OpenExisting(ShowEventName);
                show.Set();
            }
            catch (WaitHandleCannotBeOpenedException)
            {
            }
            return;
        }

        ApplicationConfiguration.Initialize();
        var startMinimized = args.Any(arg => string.Equals(arg, "--minimized", StringComparison.OrdinalIgnoreCase));
        using var app = new TrayApp(startMinimized);
        Application.Run(app);
    }
}
