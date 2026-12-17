using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MorseClrAgent;

// Official Microsoft .NET 6-9 StartupHook entry point (loaded via DOTNET_STARTUP_HOOKS).
// Opens a loopback-only JSON-lines control socket (Unix domain socket or loopback TCP)
// so Morse can reflect assemblies/types/methods and install revertible method hooks
// inside modern CoreCLR applications (Avalonia, WPF, WinForms, MAUI, Godot/.NET).
internal class StartupHook
{
    private static readonly PatchEngine Engine = new();

    public static void Initialize()
    {
        var pipePath = Environment.GetEnvironmentVariable("MORSE_CLR_PIPE");
        var portStr = Environment.GetEnvironmentVariable("MORSE_CLR_PORT");
        if (string.IsNullOrWhiteSpace(pipePath) && string.IsNullOrWhiteSpace(portStr)) return;

        var thread = new Thread(() => RunServer(pipePath, portStr))
        {
            IsBackground = true,
            Name = "MorseClrAgentServer",
        };
        thread.Start();
    }

    private static void RunServer(string? pipePath, string? portStr)
    {
        try
        {
            if (!string.IsNullOrWhiteSpace(pipePath))
            {
                if (File.Exists(pipePath)) File.Delete(pipePath);
                var listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                listener.Bind(new UnixDomainSocketEndPoint(pipePath));
                listener.Listen(8);
                while (true)
                {
                    var client = listener.Accept();
                    Task.Run(() => HandleClient(new NetworkStream(client, ownsSocket: true)));
                }
            }
            if (int.TryParse(portStr, out var port) && port > 0)
            {
                var tcp = new TcpListener(IPAddress.Loopback, port);
                tcp.Start();
                while (true)
                {
                    var client = tcp.AcceptTcpClient();
                    Task.Run(() => HandleClient(client.GetStream()));
                }
            }
        }
        catch { /* never crash host .NET application */ }
    }

    private static void HandleClient(Stream stream)
    {
        using var reader = new StreamReader(stream, Encoding.UTF8);
        using var writer = new StreamWriter(stream, Encoding.UTF8) { AutoFlush = true };
        string? line;
        while ((line = reader.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            string reply;
            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                var id = root.TryGetProperty("id", out var idEl) ? idEl.GetString() : null;
                var op = root.TryGetProperty("op", out var opEl) ? opEl.GetString() ?? "" : "";
                var result = Engine.Dispatch(op, root);
                reply = JsonSerializer.Serialize(new { id, ok = true, result });
            }
            catch (Exception ex)
            {
                reply = JsonSerializer.Serialize(new { ok = false, error = ex.Message });
            }
            writer.WriteLine(reply);
        }
    }
}
