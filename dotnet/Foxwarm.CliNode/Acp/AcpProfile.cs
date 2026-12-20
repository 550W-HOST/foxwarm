using System.Net.WebSockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json.Nodes;
using static Foxwarm.AcpWire;

namespace Foxwarm.CliNode;

internal sealed class AcpProfile(string name)
{
    private string FileName
    {
        get
        {
            var root = Environment.GetEnvironmentVariable(OperatingSystem.IsWindows() ? "LOCALAPPDATA" : "XDG_DATA_HOME");
            if (string.IsNullOrEmpty(root))
                root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create);
            if (!Path.IsPathFullyQualified(root) || name.Length is 0 or > 80
                || name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_')))
                throw new InvalidDataException("Invalid ACP profile name or user data directory.");
            return Path.Combine(root, "Foxwarm", "acp", "profile-" + name + ".json");
        }
    }

    private static Uri Endpoint(string address)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var url)
            || url.Scheme != "https" && !(url.Scheme == "http" && url.IsLoopback)
            || url.UserInfo.Length != 0 || url.Query.Length != 0 || url.Fragment.Length != 0)
            throw new InvalidDataException("Use the installation's HTTPS base URL, including its deployment prefix. HTTP is allowed on loopback.");
        return new UriBuilder(url) { Scheme = url.Scheme == "https" ? "wss" : "ws", Path = url.AbsolutePath.TrimEnd('/') + Route }.Uri;
    }

    private static async Task<ClientWebSocket> OpenAsync(Uri endpoint, string credential, CancellationToken token)
    {
        var socket = new ClientWebSocket();
        try
        {
            socket.Options.AddSubProtocol(Protocol);
            socket.Options.SetRequestHeader("Authorization", "Bearer " + credential);
            socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
            socket.Options.KeepAliveTimeout = TimeSpan.FromSeconds(10);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(20));
            using var http = new HttpMessageInvoker(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false });
            await socket.ConnectAsync(endpoint, http, timeout.Token);
            if (socket.SubProtocol != Protocol)
                throw new InvalidDataException("Unexpected ACP bridge protocol.");
            return socket;
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    internal async Task<ClientWebSocket> ConnectAsync(CancellationToken token)
    {
        var path = FileName;
        if (!OperatingSystem.IsWindows() && ((int)File.GetUnixFileMode(path) & 63) != 0)
            throw new InvalidDataException("ACP credentials must be private to this user.");
        var profile = JsonNode.Parse(await File.ReadAllBytesAsync(path, token))!.AsObject();
        return await OpenAsync(Endpoint(Required(profile, "url")), Required(profile, "credential"), token);
    }

    internal void Disconnect() => File.WriteAllText(FileName + ".disconnect", Guid.NewGuid().ToString("N"));

    internal async Task WatchAsync(CancellationToken token)
    {
        var path = FileName + ".disconnect";
        var stamp = File.GetLastWriteTimeUtc(path);
        while (File.GetLastWriteTimeUtc(path) == stamp)
            await Task.Delay(1000, token);
    }

    internal async Task LoginAsync(string address, CancellationToken token)
    {
        var path = FileName;
        var endpoint = Endpoint(address);
        Console.Error.WriteLine("The selected Agent and descendant Sessions can use this account's files and shell while connected. Stopping a shared turn also stops work added in WebUI.");
        Console.Error.Write("ACP access token: ");
        var secret = new StringBuilder();
        if (Console.IsInputRedirected)
            secret.Append(await Console.In.ReadLineAsync(token));
        else
            while (true)
            {
                var key = Console.ReadKey(true);
                if (key.Key == ConsoleKey.Enter)
                    break;
                if (key.Key == ConsoleKey.Backspace && secret.Length > 0)
                    secret.Length--;
                else if (!char.IsControl(key.KeyChar))
                    secret.Append(key.KeyChar);
            }
        Console.Error.WriteLine();
        if (secret.Length is 0 or > 4096)
            throw new InvalidDataException("Invalid ACP access token.");
        var credential = secret.ToString();
        using var connection = await OpenAsync(endpoint, credential, token);
        var folder = Path.GetDirectoryName(path)!;
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(folder);
        else
            Directory.CreateDirectory(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var temp = path + "." + Guid.NewGuid().ToString("N");
        try
        {
            var bytes = Encoding.UTF8.GetBytes(new JsonObject { ["url"] = address, ["credential"] = credential }.ToJsonText());
            await using (var stream = CreatePrivate(temp))
                await stream.WriteAsync(bytes, token);
            File.Move(temp, path, true);
        }
        finally
        {
            File.Delete(temp);
        }
        Disconnect();
        Console.Error.WriteLine("Saved ACP profile: " + name);
    }

    private static FileStream CreatePrivate(string path)
    {
        if (!OperatingSystem.IsWindows())
            return new FileStream(path, new FileStreamOptions
            {
                Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
            });
        using var user = WindowsIdentity.GetCurrent();
        var acl = new FileSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(user.User!, FileSystemRights.FullControl, AccessControlType.Allow));
        return new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.FullControl, FileShare.None, 4096, FileOptions.None, acl);
    }
}
